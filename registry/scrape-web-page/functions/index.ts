import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { zValidator } from "@hono/zod-validator";
import { Readability } from "@mozilla/readability";
import { attachDatabasePool } from "@neon/functions";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { parseHTML } from "linkedom";
import { Pool, type PoolClient } from "pg";
import TurndownService from "turndown";
import { Agent, fetch as pinnedFetch, type Response as FetchResponse } from "undici";
import { z } from "zod";

const MAX_BODY_BYTES = 128 * 1024;
const MAX_URL_CHARS = 2_048;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MIN_ARTICLE_CHARS = 200;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = "Mozilla/5.0 (compatible; NeonFunctionScrape/1.0)";
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const DAILY_SCRAPES_PER_USER = 100;
const MAX_SAVED_PAGES_PER_USER = 500;

// Addresses a public fetch must never reach: loopback, private networks, link-local
// (including cloud metadata at 169.254.169.254), and other reserved ranges.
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
	const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
	if (mapped) return BLOCKED.check(mapped[1]!, "ipv4");
	if (/^::ffff:/i.test(address)) return true;
	return BLOCKED.check(address, family === 6 ? "ipv6" : "ipv4");
}

class BlockedAddressError extends Error {}

const publicOnly = new Agent({
	connect: {
		lookup(hostname, options, callback) {
			lookup(hostname, { all: true, verbatim: true })
				.then((entries) => {
					if (entries.length === 0 || entries.some((e) => isBlockedAddress(e.address, e.family))) {
						callback(new BlockedAddressError("url must point at a public address"), "", 4);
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

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let schema: Promise<void> | undefined;
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

async function withLock<T>(key: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
	const db = await pool.connect();
	try {
		await db.query("BEGIN");
		await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
		const result = await work(db);
		await db.query("COMMIT");
		return result;
	} catch (error) {
		await db.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		db.release();
	}
}

function ensureSchema(): Promise<void> {
	schema ??= withLock("scrape_schema", async (db) => {
		await db.query(
			`CREATE TABLE IF NOT EXISTS scraped_pages (
				id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
				user_id text NOT NULL,
				url text NOT NULL,
				final_url text NOT NULL,
				title text NOT NULL,
				image text,
				markdown text NOT NULL,
				saved_at timestamptz NOT NULL DEFAULT now()
			)`,
		);
		await db.query(
			"CREATE INDEX IF NOT EXISTS scraped_pages_user_idx ON scraped_pages (user_id, saved_at DESC)",
		);
		await db.query(
			`CREATE TABLE IF NOT EXISTS scrape_usage (
				user_id text NOT NULL,
				day date NOT NULL,
				requests integer NOT NULL,
				PRIMARY KEY (user_id, day)
			)`,
		);
	}).catch((error) => {
		schema = undefined;
		throw error;
	});
	return schema;
}

async function useDailyLimit(userId: string): Promise<boolean> {
	await ensureSchema();
	const { rows } = await pool.query<{ requests: number }>(
		`INSERT INTO scrape_usage (user_id, day, requests) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
		 ON CONFLICT (user_id, day) DO UPDATE SET requests = scrape_usage.requests + 1
		 RETURNING requests`,
		[userId],
	);
	return rows[0]!.requests <= DAILY_SCRAPES_PER_USER;
}

function secondsUntilUtcMidnight(): number {
	const now = new Date();
	return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
}

type SavedPage = { url: string; finalUrl: string; title: string; image: string | null; markdown: string };

function savePage(userId: string, page: SavedPage): Promise<string | null> {
	return withLock(`scrape_user:${userId}`, async (db) => {
		const { rows: counted } = await db.query<{ total: number }>(
			"SELECT count(*)::int AS total FROM scraped_pages WHERE user_id = $1",
			[userId],
		);
		if (counted[0]!.total >= MAX_SAVED_PAGES_PER_USER) return null;
		const { rows } = await db.query<{ id: string }>(
			`INSERT INTO scraped_pages (user_id, url, final_url, title, image, markdown)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
			[userId, page.url, page.finalUrl, page.title, page.image, page.markdown],
		);
		return rows[0]!.id;
	});
}

const BODY_ERROR = "Send a JSON object body with url";

type Env = { Variables: { userId: string } };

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

const requireCaller = createMiddleware<Env>(async (c, next) => {
	const caller = await verifyCaller(c.req.header("authorization"));
	if (!caller?.sub) return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	c.set("userId", caller.sub);
	await next();
});

async function assertPublicUrl(url: URL): Promise<string | null> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return "url must use http or https";
	}
	if (url.username || url.password) return "url must not contain credentials";
	if (!ALLOWED_PORTS.has(url.port)) return "url must use port 80 or 443";

	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) {
		return "url must point at a public address";
	}

	const family = isIP(host);
	let addresses: { address: string; family: number }[];
	if (family !== 0) {
		addresses = [{ address: host, family }];
	} else {
		try {
			addresses = await lookup(host, { all: true, verbatim: true });
		} catch {
			return "url host could not be resolved";
		}
	}

	if (addresses.length === 0 || addresses.some(({ address, family }) => isBlockedAddress(address, family))) {
		return "url must point at a public address";
	}
	return null;
}

class ScrapeError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

async function fetchPage(start: URL): Promise<{ response: FetchResponse; finalUrl: URL }> {
	let current = start;
	const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const problem = await assertPublicUrl(current);
		if (problem) throw new ScrapeError(problem, 400);

		let response: FetchResponse;
		try {
			response = await pinnedFetch(current, {
				dispatcher: publicOnly,
				redirect: "manual",
				signal,
				headers: {
					"user-agent": USER_AGENT,
					accept: "text/html,application/xhtml+xml",
				},
			});
		} catch (error) {
			if ((error as { cause?: unknown }).cause instanceof BlockedAddressError) {
				throw new ScrapeError("url must point at a public address", 400);
			}
			if (error instanceof TypeError) throw new ScrapeError("The page could not be reached", 502);
			throw error;
		}

		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location) throw new ScrapeError("The page redirected without a location", 502);
			const next = URL.parse(location, current);
			if (!next) throw new ScrapeError("The page redirected to an invalid URL", 502);
			current = next;
			continue;
		}

		return { response, finalUrl: current };
	}
	throw new ScrapeError("The page redirected too many times", 502);
}

function decode(bytes: Buffer, contentType: string): string {
	const charset = contentType.match(/charset=["']?([\w.:-]+)/i)?.[1];
	try {
		return new TextDecoder(charset ?? "utf-8").decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

async function readHtml(response: FetchResponse, contentType: string): Promise<string> {
	if (!response.body) return "";

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		let chunk: ReadableStreamReadResult<Uint8Array>;
		try {
			chunk = await reader.read();
		} catch (error) {
			if (error instanceof TypeError) throw new ScrapeError("The page could not be reached", 502);
			throw error;
		}
		if (chunk.done) break;
		total += chunk.value.byteLength;
		if (total > MAX_PAGE_BYTES) {
			await reader.cancel();
			throw new ScrapeError("The page is larger than 2 MB", 502);
		}
		chunks.push(chunk.value);
	}
	return decode(Buffer.concat(chunks), contentType);
}

function safeUrl(value: string, base: URL, protocols: readonly string[]): string | null {
	const absolute = URL.parse(value, base);
	return absolute && protocols.includes(absolute.protocol) ? absolute.href : null;
}

function absolutize(html: string, base: URL): string {
	const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
	document.querySelectorAll("a[href]").forEach((element) => {
		const href = safeUrl(element.getAttribute("href")!, base, ["http:", "https:", "mailto:"]);
		if (href) element.setAttribute("href", href);
		else element.removeAttribute("href");
	});
	document.querySelectorAll("img[src]").forEach((element) => {
		const src = safeUrl(element.getAttribute("src")!, base, ["http:", "https:"]);
		if (src) element.setAttribute("src", src);
		else element.remove();
	});
	return document.body.innerHTML;
}

const turndown = new TurndownService({
	headingStyle: "atx",
	codeBlockStyle: "fenced",
	bulletListMarker: "-",
});

type Extracted = {
	finalUrl: string;
	title: string;
	byline: string | null;
	excerpt: string | null;
	image: string | null;
	markdown: string;
};

async function extractArticle(url: URL): Promise<Extracted> {
	const { response, finalUrl } = await fetchPage(url);
	if (!response.ok) {
		await response.body?.cancel();
		throw new ScrapeError(`The page responded with ${response.status}`, 502);
	}

	const contentType = response.headers.get("content-type") ?? "";
	if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
		await response.body?.cancel();
		throw new ScrapeError("The URL is not an HTML page", 422);
	}

	const html = await readHtml(response, contentType);
	const { document } = parseHTML(html);

	const ogImage = document
		.querySelector('meta[property="og:image"], meta[name="og:image"]')
		?.getAttribute("content");
	const image = ogImage ? safeUrl(ogImage, finalUrl, ["http:", "https:"]) : null;

	const article = new Readability(document as unknown as Document).parse();
	if (!article?.content || (article.length ?? 0) < MIN_ARTICLE_CHARS) {
		throw new ScrapeError("No readable article found on the page", 422);
	}

	return {
		finalUrl: finalUrl.href,
		title: article.title?.trim() || document.title || finalUrl.hostname,
		byline: article.byline ?? null,
		excerpt: article.excerpt ?? null,
		image,
		markdown: turndown.turndown(absolutize(article.content, finalUrl)).trim(),
	};
}

const scrapeBody = z.object({
	url: z
		.string({ error: "url must be a non-empty string" })
		.refine((value) => value.trim().length > 0, "url must be a non-empty string")
		.refine((value) => value.length <= MAX_URL_CHARS, `url must be at most ${MAX_URL_CHARS} characters`)
		.refine((value) => URL.canParse(value.trim()), "url is not a valid URL"),
	save: z.boolean({ error: "save must be true or false" }).optional(),
});

const app = new Hono<Env>({
	getPath: (request) => {
		const path = new URL(request.url).pathname.replace(/\/{2,}/g, "/");
		return path.length > 1 ? path.replace(/\/+$/, "") : path;
	},
});

app.get("/", (c) =>
	c.json({
		name: "Get the main content of a web page as Markdown",
		routes: ["POST /scrape { url, save? }", "GET /pages (lists your saved pages)"],
	}),
);

app.post(
	"/scrape",
	requireCaller,
	bodyLimit({
		maxSize: MAX_BODY_BYTES,
		onError: (c) => c.json({ error: `Body must be at most ${MAX_BODY_BYTES / 1024} KB` }, 413),
	}),
	zValidator("json", scrapeBody, (result, c) => {
		if (!result.success) {
			const issue = result.error.issues[0];
			return c.json({ error: issue && issue.path.length > 0 ? issue.message : BODY_ERROR }, 400);
		}
	}),
	async (c) => {
		const userId = c.get("userId");
		const { url: rawUrl, save } = c.req.valid("json");
		const target = new URL(rawUrl.trim());

		if (!(await useDailyLimit(userId))) {
			return c.json({ error: `Daily limit of ${DAILY_SCRAPES_PER_USER} scrapes reached. Try again tomorrow.` }, 429, {
				"retry-after": String(secondsUntilUtcMidnight()),
			});
		}

		const page = await extractArticle(target);

		let savedId: string | undefined;
		if (save === true) {
			const id = await savePage(userId, { url: target.href, ...page });
			if (!id) return c.json({ error: `Saved page limit of ${MAX_SAVED_PAGES_PER_USER} reached.` }, 409);
			savedId = id;
		}

		return c.json({
			url: target.href,
			...page,
			...(savedId ? { savedId } : {}),
		});
	},
);

app.get("/pages", requireCaller, async (c) => {
	await ensureSchema();
	const { rows } = await pool.query(
		`SELECT id, url, final_url, title, image, saved_at
		 FROM scraped_pages WHERE user_id = $1
		 ORDER BY saved_at DESC LIMIT 20`,
		[c.get("userId")],
	);
	return c.json({ pages: rows });
});

app.all("/scrape", (c) => c.body(null, 405, { Allow: "POST" }));
app.all("/pages", (c) => c.body(null, 405, { Allow: "GET" }));

app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: BODY_ERROR }, 400);
	if (error instanceof ScrapeError) {
		return c.json({ error: error.message }, error.status as ContentfulStatusCode);
	}
	if (error instanceof DOMException && error.name === "TimeoutError") {
		return c.json({ error: "The page took longer than 10 seconds to load" }, 502);
	}
	console.error("[scrape-web-page] request failed:", error);
	return c.json({ error: "Scrape failed" }, 503);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
