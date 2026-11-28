import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
	ListObjectsV2Command,
	GetObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { zValidator } from "@hono/zod-validator";
import { Readability } from "@mozilla/readability";
import { neon } from "@neon/ai-sdk-provider";
import { attachDatabasePool } from "@neon/functions";
import { embedMany, streamText } from "ai";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { parseHTML } from "linkedom";
import { Pool } from "pg";
import TurndownService from "turndown";
import { Agent, fetch as pinnedFetch, type Response as FetchResponse } from "undici";
import { z } from "zod";

// Models and retrieval settings. Change them here.
const CHAT_MODEL = "gpt-5-mini";
const EMBEDDING_MODEL = "qwen3-embedding-0-6b";
const EMBEDDING_DIMENSIONS = 1024;
// Qwen3 Embedding expects a task instruction on queries and none on documents.
const QUERY_INSTRUCTION =
	"Instruct: Given a support question, retrieve documentation passages that answer it\nQuery: ";

// Scores are cosine similarity. Below this, no excerpt is close enough to answer
// from, and the question is escalated. Calibrate it on your own docs.
const MIN_SCORE = 0.5;
const CONTEXT_CHUNKS = 4;
const CHUNK_CHARS = 1_000;
const EMBED_BATCH = 32;

const MAX_PAGES_PER_INDEX = 25;
const MAX_SITEMAP_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const DOCS_BUCKET = "support-docs";

const MAX_QUESTION_CHARS = 1_000;
const MAX_BODY_BYTES = 128 * 1024;
const MIN_TOKEN_LENGTH = 32;

// Spending limits. Anyone who can sign up can ask, so each user gets a daily budget,
// each answer has a token cap, and Slack escalations per user are capped.
const QUESTIONS_PER_USER_PER_DAY = 30;
const ESCALATIONS_PER_USER_PER_DAY = 5;
const MAX_ANSWER_TOKENS = 1_000;

// Fetching rules for /index: public addresses only, standard ports, redirects checked per hop.
const MAX_REDIRECTS = 5;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const) {
	BLOCKED.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
	["::", 96], // unspecified, loopback, and IPv4-compatible (::a.b.c.d)
	["64:ff9b::", 96], // NAT64, which can reach IPv4 addresses
	["64:ff9b:1::", 48], // local-use NAT64
	["100::", 64], // discard
	["2001::", 32], // Teredo
	["2001:db8::", 32], // documentation
	["2002::", 16], // 6to4, which can carry any IPv4 address
	["fc00::", 7], // unique local
	["fe80::", 10], // link-local
	["ff00::", 8], // multicast
] as const) {
	BLOCKED.addSubnet(address, prefix, "ipv6");
}

function isBlockedAddress(address: string, family: number): boolean {
	// IPv4-mapped IPv6 addresses (::ffff:10.0.0.1) are checked as the IPv4 address they carry.
	const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
	if (mapped) return BLOCKED.check(mapped[1]!, "ipv4");
	if (/^::ffff:/i.test(address)) return true;
	return BLOCKED.check(address, family === 6 ? "ipv6" : "ipv4");
}

class BlockedAddressError extends Error {}

// Checks the address again when the connection opens, so a DNS answer that changes after
// the first check (DNS rebinding) still can't reach a private address.
const publicOnly = new Agent({
	connect: {
		lookup(hostname, options, callback) {
			lookup(hostname, { all: true, verbatim: true })
				.then((entries) => {
					if (entries.length === 0 || entries.some((e) => isBlockedAddress(e.address, e.family))) {
						callback(new BlockedAddressError("not a public address"), "", 4);
						return;
					}
					if ((options as { all?: boolean }).all) {
						(callback as unknown as (err: null, list: typeof entries) => void)(null, entries);
					} else {
						callback(null, entries[0]!.address, entries[0]!.family);
					}
				})
				.catch((error: NodeJS.ErrnoException) => callback(error, "", 4));
		},
	},
});

// Returns a reason the URL can't be fetched, or null when it's an http(s) URL on a public address.
async function publicUrlProblem(url: URL): Promise<string | null> {
	if (url.protocol !== "http:" && url.protocol !== "https:") return "is not an http or https URL";
	if (url.username || url.password) return "contains credentials";
	if (!ALLOWED_PORTS.has(url.port)) return "uses a port other than 80 or 443";
	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return "is not a public address";
	const family = isIP(host);
	let addresses: { address: string; family: number }[];
	if (family !== 0) {
		addresses = [{ address: host, family }];
	} else {
		try {
			addresses = await lookup(host, { all: true, verbatim: true });
		} catch {
			return "has a host that doesn't resolve";
		}
	}
	if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address, a.family))) {
		return "is not a public address";
	}
	return null;
}

class FetchRefused extends Error {}

// Fetches a public URL, following redirects by hand so every hop passes publicUrlProblem.
async function fetchPublic(start: string, headers: Record<string, string> = {}): Promise<FetchResponse> {
	let current = new URL(start);
	const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const problem = await publicUrlProblem(current);
		if (problem) throw new FetchRefused(problem);
		let response: FetchResponse;
		try {
			response = await pinnedFetch(current, { dispatcher: publicOnly, redirect: "manual", signal, headers });
		} catch (error) {
			if ((error as { cause?: unknown }).cause instanceof BlockedAddressError) {
				throw new FetchRefused("is not a public address");
			}
			throw error;
		}
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location) throw new FetchRefused("redirected without a location");
			current = new URL(location, current);
			continue;
		}
		return response;
	}
	throw new FetchRefused("redirected too many times");
}

// Slack reads <, >, and & as formatting (<!channel> pings everyone), so escape them.
function slackEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const SYSTEM_PROMPT =
	"You answer questions from customers of this product using only the numbered documentation excerpts in the user's message. " +
	"Cite the excerpts you rely on with their numbers, such as [1] or [2][3]. " +
	"If the excerpts do not answer the question, reply with one sentence that says the documentation does not cover it. " +
	"Keep answers short and practical, and do not invent steps, limits, or prices.";

const ASK_BODY_ERROR = "Send a JSON object body with question";
const INDEX_BODY_ERROR = "Send a JSON object body";
const GATEWAY_OFF_ERROR =
	"AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`.";

const pool = new Pool({
	// pg warns about sslmode=require on every connection; verify-full is what it does anyway.
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let schema: Promise<void> | undefined;
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let s3: S3Client | undefined;

const encoder = new TextEncoder();
const turndown = new TurndownService({
	headingStyle: "atx",
	codeBlockStyle: "fenced",
	bulletListMarker: "-",
});

function ensureSchema(): Promise<void> {
	schema ??= (async () => {
		await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
		await pool.query(
			`CREATE TABLE IF NOT EXISTS support_chunks (
				source_url text NOT NULL,
				chunk_index integer NOT NULL,
				title text NOT NULL,
				content text NOT NULL,
				embedding vector(${EMBEDDING_DIMENSIONS}) NOT NULL,
				indexed_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (source_url, chunk_index)
			)`,
		);
		await pool.query(
			`CREATE INDEX IF NOT EXISTS support_chunks_embedding_idx
			 ON support_chunks USING hnsw (embedding vector_cosine_ops)`,
		);
		await pool.query(
			`CREATE TABLE IF NOT EXISTS support_conversations (
				id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
				user_id text NOT NULL,
				question text NOT NULL,
				answer text,
				sources jsonb NOT NULL DEFAULT '[]',
				best_score real,
				escalated boolean NOT NULL DEFAULT false,
				created_at timestamptz NOT NULL DEFAULT now()
			)`,
		);
	})().catch((error) => {
		schema = undefined;
		throw error;
	});
	return schema;
}

function gatewayEnabled(): boolean {
	return Boolean(process.env.NEON_AI_GATEWAY_TOKEN && process.env.NEON_AI_GATEWAY_BASE_URL);
}

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

// Verifies the Managed Better Auth JWT. Returns null when the caller is not signed in.
async function verifyCaller(authorization: string | undefined): Promise<JWTPayload | null> {
	const header = authorization ?? "";
	if (!header.toLowerCase().startsWith("bearer ")) return null;

	const authUrl = process.env.NEON_AUTH_BASE_URL;
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	if (!authUrl || !jwksUrl) return null;

	const issuer = new URL(authUrl).origin;
	jwks ??= createRemoteJWKSet(new URL(jwksUrl));
	try {
		const { payload } = await jwtVerify(header.slice("bearer ".length), jwks, {
			issuer,
			audience: issuer,
			algorithms: ["EdDSA"],
		});
		return payload.sub ? payload : null;
	} catch {
		return null;
	}
}

type Env = { Variables: { caller: JWTPayload } };

// Requires a signed-in caller and stores the token's payload for the handler.
const requireCaller = createMiddleware<Env>(async (c, next) => {
	const caller = await verifyCaller(c.req.header("authorization"));
	if (!caller) return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	c.set("caller", caller);
	await next();
});

// Checks the shared index token in constant time.
const requireIndexToken = createMiddleware(async (c, next) => {
	const expected = process.env.SUPPORT_INDEX_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		// Say why in the logs, not to an unauthenticated caller.
		console.error(
			`[answer-support-questions] Set SUPPORT_INDEX_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, then redeploy`,
		);
		return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	}

	const authorization = c.req.header("authorization") ?? "";
	const given = authorization.toLowerCase().startsWith("bearer ")
		? authorization.slice("bearer ".length)
		: "";
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	if (a.length !== b.length || !timingSafeEqual(a, b)) {
		return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	}
	await next();
});

// Split on blank lines, pack paragraphs up to CHUNK_CHARS, and break long
// paragraphs at a word boundary so no chunk exceeds the limit.
function chunkText(text: string): string[] {
	const paragraphs = text
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
	const chunks: string[] = [];
	let current = "";

	function push(chunk: string) {
		if (chunk) chunks.push(chunk);
	}

	for (const paragraph of paragraphs) {
		if (paragraph.length > CHUNK_CHARS) {
			push(current);
			current = "";

			let rest = paragraph;
			while (rest.length > CHUNK_CHARS) {
				let cut = rest.lastIndexOf(" ", CHUNK_CHARS);
				if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS;
				push(rest.slice(0, cut).trim());
				rest = rest.slice(cut).trim();
			}
			current = rest;
			continue;
		}

		const next = current ? `${current}\n\n${paragraph}` : paragraph;
		if (next.length > CHUNK_CHARS) {
			push(current);
			current = paragraph;
		} else {
			current = next;
		}
	}

	push(current);
	return chunks;
}

// Embeds text through AI Gateway. Queries get the instruction prefix; documents don't.
async function embed(values: string[], kind: "document" | "query"): Promise<number[][]> {
	const { embeddings } = await embedMany({
		model: neon.embeddingModel(EMBEDDING_MODEL),
		values: kind === "query" ? values.map((value) => `${QUERY_INSTRUCTION}${value}`) : values,
		dimensions: EMBEDDING_DIMENSIONS,
	});
	for (const vector of embeddings) {
		if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
			throw new Error("AI Gateway returned an invalid embedding");
		}
	}
	return embeddings;
}

// Reads a page's text. HTML is reduced to its article, and Markdown or plain text is used as written.
async function readSource(
	url: string,
): Promise<{ title: string; text: string } | { skip: string }> {
	let response: FetchResponse;
	try {
		response = await fetchPublic(url, { "user-agent": "NeonFunctionSupportIndexer/1.0" });
	} catch (error) {
		if (error instanceof FetchRefused) return { skip: error.message };
		throw error;
	}
	if (!response.ok) {
		await response.body?.cancel();
		return { skip: `responded with ${response.status}` };
	}

	const contentType = response.headers.get("content-type") ?? "";
	const raw = await readLimited(response, MAX_PAGE_BYTES);
	if (raw === null) return { skip: "is larger than 2 MB" };

	if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
		return extractHtml(raw, url);
	}
	if (/text\/(markdown|plain)/i.test(contentType) || url.endsWith(".md")) {
		const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? url;
		return { title, text: raw };
	}
	return { skip: "is not HTML, Markdown, or plain text" };
}

async function readLimited(
	response: FetchResponse,
	limit: number,
): Promise<string | null> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

function extractHtml(
	html: string,
	url: string,
): { title: string; text: string } | { skip: string } {
	const base = new URL(url);
	const { document } = parseHTML(html);
	const title = document.querySelector("title")?.textContent?.trim() ?? url;
	const article = new Readability(document as unknown as Document).parse();
	if (!article?.content || (article.length ?? 0) < 200) {
		return { skip: "has no readable article" };
	}

	const { document: fragment } = parseHTML(
		`<!doctype html><html><body>${article.content}</body></html>`,
	);
	fragment.querySelectorAll("a[href]").forEach((element) => {
		element.setAttribute(
			"href",
			new URL(element.getAttribute("href")!, base).href,
		);
	});
	// Inline placeholder images carry no text, so drop them.
	fragment
		.querySelectorAll('img[src^="data:"]')
		.forEach((element) => element.remove());
	fragment.querySelectorAll("img[src]").forEach((element) => {
		element.setAttribute(
			"src",
			new URL(element.getAttribute("src")!, base).href,
		);
	});

	return {
		title: article.title?.trim() || title,
		text: turndown.turndown(fragment.body.innerHTML).trim(),
	};
}

// Lists the page URLs in a sitemap. Nested sitemap indexes are not followed.
async function sitemapUrls(sitemap: string, limit: number): Promise<string[]> {
	let response: FetchResponse;
	try {
		response = await fetchPublic(sitemap);
	} catch (error) {
		if (error instanceof FetchRefused) throw new Error(`sitemap ${error.message}`);
		throw error;
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`sitemap responded with ${response.status}`);
	}
	const xml = await readLimited(response, MAX_SITEMAP_BYTES);
	if (xml === null) throw new Error("sitemap is larger than 2 MB");

	const urls: string[] = [];
	for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
		const url = match[1]!.replace(/&amp;/g, "&");
		if (!/^https?:\/\//.test(url) || url.endsWith(".xml")) continue;
		urls.push(url);
		if (urls.length >= limit) break;
	}
	if (urls.length === 0) {
		throw new Error(
			"it lists no page URLs. Nested sitemap indexes are not followed",
		);
	}
	return urls;
}

async function bucketKeys(prefix: string, limit: number): Promise<string[]> {
	const { Contents } = await getS3().send(
		new ListObjectsV2Command({
			Bucket: DOCS_BUCKET,
			Prefix: prefix,
			MaxKeys: 1000,
		}),
	);
	return (Contents ?? [])
		.map((object) => object.Key ?? "")
		.filter((key) => /\.(md|txt)$/i.test(key))
		.slice(0, limit);
}

// Returns null when the object is larger than a page may be.
async function bucketText(key: string): Promise<string | null> {
	const object = await getS3().send(
		new GetObjectCommand({ Bucket: DOCS_BUCKET, Key: key }),
	);
	if ((object.ContentLength ?? 0) > MAX_PAGE_BYTES) {
		(object.Body as { destroy?: () => void } | undefined)?.destroy?.();
		return null;
	}
	return (await object.Body?.transformToString()) ?? "";
}

// Replaces every chunk stored for one source, so re-indexing a page never leaves stale text.
async function storeSource(
	source: string,
	title: string,
	text: string,
): Promise<number> {
	const chunks = chunkText(text);
	const vectors: number[][] = [];
	for (let start = 0; start < chunks.length; start += EMBED_BATCH) {
		vectors.push(...(await embed(chunks.slice(start, start + EMBED_BATCH), "document")));
	}

	const db = await pool.connect();
	try {
		await db.query("BEGIN");
		await db.query("DELETE FROM support_chunks WHERE source_url = $1", [
			source,
		]);
		for (let index = 0; index < chunks.length; index++) {
			await db.query(
				`INSERT INTO support_chunks (source_url, chunk_index, title, content, embedding)
				 VALUES ($1, $2, $3, $4, $5::vector)`,
				[source, index, title, chunks[index], JSON.stringify(vectors[index])],
			);
		}
		await db.query("COMMIT");
	} catch (error) {
		await db.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		db.release();
	}
	return chunks.length;
}

const indexBody = z.object({
	bucket: z.boolean({ error: "bucket must be true or false" }).optional(),
	prefix: z.string({ error: "prefix must be a string" }).optional(),
	sitemap: z.string({ error: "sitemap must be a string" }).optional(),
	limit: z
		.number({ error: "limit must be a number" })
		.int("limit must be a whole number")
		.min(1, "limit must be at least 1")
		.optional(),
	urls: z
		.array(z.string({ error: "urls must be an array of strings" }), {
			error: "urls must be an array of strings",
		})
		.optional(),
});

const askBody = z.object({
	question: z
		.string({ error: "question must be a string" })
		.trim()
		.min(1, "question must not be empty")
		.max(MAX_QUESTION_CHARS, `question must be at most ${MAX_QUESTION_CHARS} characters`),
});

// Validates a JSON body. A problem with the body as a whole (not an object) gets the
// general message; a problem with one field gets that field's message.
function jsonBody<T extends z.ZodType>(schema: T, generalMessage: string) {
	return zValidator("json", schema, (result, c) => {
		if (!result.success) {
			const issue = result.error.issues[0];
			return c.json({ error: issue && issue.path.length > 0 ? issue.message : generalMessage }, 400);
		}
	});
}

// Rejects bodies over MAX_BODY_BYTES, including chunked ones, before they're parsed.
function limitBody(generalMessage: string) {
	return bodyLimit({
		maxSize: MAX_BODY_BYTES,
		onError: (c) => c.json({ error: generalMessage }, 400),
	});
}

async function runIndex(c: Context, body: z.infer<typeof indexBody>): Promise<Response> {
	const limit = Math.min(body.limit ?? MAX_PAGES_PER_INDEX, MAX_PAGES_PER_INDEX);
	const sources: string[] = [];

	if (body.bucket === true) {
		for (const key of await bucketKeys(body.prefix ?? "", limit)) sources.push(`bucket:${key}`);
	} else if (body.sitemap !== undefined) {
		try {
			sources.push(...(await sitemapUrls(new URL(body.sitemap).href, limit)));
		} catch (error) {
			return c.json({ error: `Could not read the sitemap: ${(error as Error).message}` }, 422);
		}
	} else if (body.urls !== undefined) {
		for (const url of body.urls.slice(0, limit)) {
			try {
				sources.push(new URL(url).href);
			} catch {
				return c.json({ error: `${url} is not a valid URL` }, 400);
			}
		}
	} else {
		return c.json(
			{
				error:
					"Send one of: { urls: string[] }, { sitemap: string, limit? }, or { bucket: true, prefix? }",
			},
			400,
		);
	}

	const indexed: { source: string; chunks: number }[] = [];
	const skipped: { source: string; reason: string }[] = [];
	await ensureSchema();

	for (const source of sources) {
		try {
			let page: { title: string; text: string } | { skip: string };
			if (source.startsWith("bucket:")) {
				const text = await bucketText(source.slice("bucket:".length));
				if (text === null) {
					page = { skip: "is larger than 2 MB" };
				} else {
					const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? source;
					page = text.trim() ? { title, text } : { skip: "is empty" };
				}
			} else {
				page = await readSource(source);
			}

			if ("skip" in page) {
				skipped.push({ source, reason: page.skip });
				continue;
			}
			const chunks = await storeSource(source, page.title, page.text);
			indexed.push({ source, chunks });
		} catch (error) {
			console.error("[answer-support-questions] index failed:", source, error);
			skipped.push({ source, reason: "failed to index" });
		}
	}

	return c.json({ indexed, skipped });
}

type Match = {
	source_url: string;
	title: string;
	content: string;
	score: number;
};

async function search(vector: number[]): Promise<Match[]> {
	const { rows } = await pool.query<Match>(
		`SELECT source_url, title, content, 1 - (embedding <=> $1::vector) AS score
		 FROM support_chunks
		 ORDER BY embedding <=> $1::vector
		 LIMIT $2`,
		[JSON.stringify(vector), CONTEXT_CHUNKS],
	);
	return rows.map((row) => ({ ...row, score: Number(row.score) }));
}

function sse(event: string, data: unknown): Uint8Array {
	return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Posts an unanswered question to the support Slack channel. Failures are logged, not fatal.
async function escalateToSlack(text: string): Promise<void> {
	const webhook = process.env.SUPPORT_ESCALATION_SLACK_WEBHOOK_URL;
	if (!webhook) return;

	try {
		const response = await fetch(webhook, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text }),
			signal: AbortSignal.timeout(5_000),
		});
		await response.body?.cancel();
		if (!response.ok) {
			console.error(
				"[answer-support-questions] Slack responded with",
				response.status,
			);
		}
	} catch (error) {
		console.error(
			"[answer-support-questions] Slack notification failed:",
			error,
		);
	}
}

async function ask(c: Context<Env>, caller: JWTPayload, question: string): Promise<Response> {
	let usage: { asked: number; escalated: number };
	try {
		await ensureSchema();
		const { rows: counts } = await pool.query<{ asked: number; escalated: number }>(
			`SELECT count(*)::int AS asked, count(*) FILTER (WHERE escalated)::int AS escalated
			 FROM support_conversations WHERE user_id = $1 AND created_at >= date_trunc('day', now())`,
			[caller.sub],
		);
		usage = counts[0] ?? { asked: 0, escalated: 0 };
	} catch (error) {
		console.error("[answer-support-questions] usage check failed:", error);
		return c.json({ error: "Lookup failed" }, 502);
	}
	if (usage.asked >= QUESTIONS_PER_USER_PER_DAY) {
		return c.json({ error: `Daily limit of ${QUESTIONS_PER_USER_PER_DAY} questions reached. Try again tomorrow.` }, 429);
	}

	let matches: Match[];
	try {
		await ensureSchema();
		const [vector] = await embed([question], "query");
		matches = await search(vector!);
	} catch (error) {
		console.error("[answer-support-questions] lookup failed:", error);
		return c.json({ error: "Lookup failed" }, 502);
	}

	const relevant = matches.filter((match) => match.score >= MIN_SCORE);
	const bestScore = matches[0]?.score ?? 0;

	// Several chunks can come from one page. Cite each page once, numbered by its best chunk.
	const sourceNumbers = new Map<string, number>();
	const sources: { n: number; title: string; url: string; score: number }[] = [];
	for (const match of relevant) {
		if (sourceNumbers.has(match.source_url)) continue;
		const n = sources.length + 1;
		sourceNumbers.set(match.source_url, n);
		sources.push({
			n,
			title: match.title,
			url: match.source_url,
			score: Math.round(match.score * 10_000) / 10_000,
		});
	}

	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO support_conversations (user_id, question, sources, best_score, escalated)
		 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
		[caller.sub, question, JSON.stringify(sources), bestScore, relevant.length === 0],
	);
	const conversationId = rows[0]!.id;

	const headers = {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		"x-accel-buffering": "no",
	};

	if (relevant.length === 0) {
		const message =
			"The documentation doesn't cover this, so we've passed your question to our support team.";
		// Cap Slack posts per user, so one account can't flood the support channel.
		if (usage.escalated < ESCALATIONS_PER_USER_PER_DAY) {
			await escalateToSlack(
				`Support question from user ${caller.sub} (conversation ${conversationId}):\n${slackEscape(question)}`,
			);
		}
		await pool.query("UPDATE support_conversations SET answer = $2 WHERE id = $1", [conversationId, message]);

		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(sse("escalated", { conversationId, message }));
				controller.enqueue(sse("done", { conversationId }));
				controller.close();
			},
		});
		return new Response(body, { headers });
	}

	const context = relevant
		.map(
			(match) =>
				`[${sourceNumbers.get(match.source_url)}] ${match.title} (${match.source_url})\n${match.content}`,
		)
		.join("\n\n");

	// AI SDK streams report gateway errors inside the stream, so the status is already 200
	// when a failure happens. The error is logged, and the stream ends with done.
	const abort = new AbortController();
	const result = streamText({
		model: neon(CHAT_MODEL),
		system: SYSTEM_PROMPT,
		prompt: `Documentation excerpts:\n\n${context}\n\nQuestion: ${question}`,
		maxOutputTokens: MAX_ANSWER_TOKENS,
		abortSignal: abort.signal,
		onError: ({ error }) => console.error("[answer-support-questions] chat failed:", error),
	});

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			let answer = "";
			controller.enqueue(sse("sources", { conversationId, sources }));
			try {
				for await (const delta of result.textStream) {
					if (delta) {
						answer += delta;
						controller.enqueue(sse("delta", { text: delta }));
					}
				}
			} catch (error) {
				console.error("[answer-support-questions] stream failed:", error);
			} finally {
				await pool
					.query("UPDATE support_conversations SET answer = $2 WHERE id = $1", [conversationId, answer])
					.catch((error) => console.error("[answer-support-questions] log failed:", error));
				controller.enqueue(sse("done", { conversationId }));
				controller.close();
			}
		},
		cancel() {
			abort.abort();
		},
	});

	return new Response(stream, { headers });
}

const ROUTES = [
	"POST /ask { question } (Managed Better Auth JWT, streams server-sent events)",
	"POST /index { urls } or { sitemap, limit? } or { bucket: true, prefix? } (SUPPORT_INDEX_TOKEN)",
];

const app = new Hono<Env>({
	// Collapse "//" so a base URL copied with its trailing slash still matches, and ignore a trailing slash.
	getPath: (request) => {
		const path = new URL(request.url).pathname.replace(/\/{2,}/g, "/");
		return path.length > 1 ? path.replace(/\/+$/, "") : path;
	},
});

app.get("/", (c) =>
	c.json({
		name: "Support chatbot that answers from your docs",
		model: CHAT_MODEL,
		minScore: MIN_SCORE,
		routes: ROUTES,
	}),
);

app.post(
	"/index",
	requireIndexToken,
	limitBody(INDEX_BODY_ERROR),
	jsonBody(indexBody, INDEX_BODY_ERROR),
	async (c) => {
		if (!gatewayEnabled()) return c.json({ error: GATEWAY_OFF_ERROR }, 503);
		return runIndex(c, c.req.valid("json"));
	},
);

app.post(
	"/ask",
	requireCaller,
	limitBody(ASK_BODY_ERROR),
	jsonBody(askBody, ASK_BODY_ERROR),
	async (c) => {
		if (!gatewayEnabled()) return c.json({ error: GATEWAY_OFF_ERROR }, 503);
		return ask(c, c.get("caller"), c.req.valid("json").question);
	},
);

app.all("/index", (c) => c.body(null, 405, { Allow: "POST" }));
app.all("/ask", (c) => c.body(null, 405, { Allow: "POST" }));

// Malformed JSON gets the route's body message. Other errors get the generic 503.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) {
		return c.json({ error: c.req.path === "/index" ? INDEX_BODY_ERROR : ASK_BODY_ERROR }, 400);
	}
	console.error("[answer-support-questions] request failed:", error);
	return c.json({ error: "Support service unavailable" }, 503);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
