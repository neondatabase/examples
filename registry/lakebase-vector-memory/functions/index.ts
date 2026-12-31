import { randomUUID } from "node:crypto";
import { attachDatabasePool } from "@neon/functions";
import OpenAI from "openai";
import { Pool } from "pg";

const EMBEDDING_MODEL = "qwen3-embedding-0-6b";
const EMBEDDING_DIMENSIONS = 1024;

// Qwen3 Embedding expects a task instruction on queries and none on documents:
// its own config stores this prompt for `query` and an empty one for `document`.
const QUERY_INSTRUCTION =
	"Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery: ";

const CHUNK_CHARS = 1_000;
const MAX_CONTENT_CHARS = 20_000;
const MAX_QUERY_CHARS = 2_000;
const MAX_ID_CHARS = 200;
const MAX_BODY_BYTES = 128 * 1024;

const DEFAULT_NAMESPACE = "default";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

const INDEX_NAME = "vector_memory_chunks_embedding_idx";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);

let schema: Promise<void> | undefined;

function ensureSchema(): Promise<void> {
	schema ??= (async () => {
		await pool.query("CREATE EXTENSION IF NOT EXISTS lakebase_vector CASCADE");
		await pool.query(
			`CREATE TABLE IF NOT EXISTS vector_memory_chunks (
				namespace text NOT NULL DEFAULT 'default',
				memory_id text NOT NULL,
				chunk_index integer NOT NULL,
				content text NOT NULL,
				embedding vector(${EMBEDDING_DIMENSIONS}) NOT NULL,
				created_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (namespace, memory_id, chunk_index)
			)`,
		);
		await pool.query(
			`CREATE INDEX IF NOT EXISTS ${INDEX_NAME}
			 ON vector_memory_chunks USING lakebase_ann (embedding vector_cosine_ops)`,
		);
	})().catch((error) => {
		schema = undefined;
		throw error;
	});

	return schema;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonError(message: string, status: number): Response {
	return Response.json({ error: message }, { status });
}

async function readJson(
	request: Request,
): Promise<Record<string, unknown> | null> {
	const length = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;

	const text = await request.text();
	if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return null;

	try {
		const body: unknown = JSON.parse(text);
		return isRecord(body) ? body : null;
	} catch {
		return null;
	}
}

function parseLabel(value: unknown): string | null {
	if (typeof value !== "string") return null;

	const label = value.trim();
	if (label.length === 0 || label.length > MAX_ID_CHARS) return null;
	if (/[\u0000-\u001f\u007f]/.test(label)) return null;
	return label;
}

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

function createGateway(): OpenAI | null {
	const apiKey = process.env.NEON_AI_GATEWAY_TOKEN;
	const baseURL = process.env.NEON_AI_GATEWAY_BASE_URL;
	if (!apiKey || !baseURL) return null;

	return new OpenAI({ apiKey, baseURL: `${baseURL}/v1` });
}

async function embed(
	client: OpenAI,
	inputs: string[],
	kind: "document" | "query" = "document",
): Promise<number[][]> {
	const response = await client.embeddings.create({
		model: EMBEDDING_MODEL,
		input:
			kind === "query"
				? inputs.map((input) => `${QUERY_INSTRUCTION}${input}`)
				: inputs,
		encoding_format: "float",
	});

	const vectors = new Map<number, number[]>();
	for (const item of response.data) {
		const vector = item.embedding;
		if (
			!Array.isArray(vector) ||
			vector.length !== EMBEDDING_DIMENSIONS ||
			!vector.every(Number.isFinite)
		) {
			throw new Error("AI Gateway returned an invalid embedding");
		}
		vectors.set(item.index, vector);
	}

	return inputs.map((_, index) => {
		const vector = vectors.get(index);
		if (!vector) {
			throw new Error("AI Gateway returned an incomplete embedding batch");
		}
		return vector;
	});
}

async function saveMemory(
	namespace: string,
	id: string,
	chunks: string[],
	vectors: number[][],
): Promise<void> {
	const client = await pool.connect();
	let destroyClient = false;
	try {
		await client.query("BEGIN");

		for (let index = 0; index < chunks.length; index++) {
			await client.query(
				`INSERT INTO vector_memory_chunks (namespace, memory_id, chunk_index, content, embedding)
				 VALUES ($1, $2, $3, $4, $5::vector)
				 ON CONFLICT (namespace, memory_id, chunk_index) DO UPDATE SET
				   content = EXCLUDED.content,
				   embedding = EXCLUDED.embedding,
				   created_at = now()`,
				[namespace, id, index, chunks[index], JSON.stringify(vectors[index])],
			);
		}

		// Drop chunks left over when an upsert sends less text than before.
		await client.query(
			`DELETE FROM vector_memory_chunks
			 WHERE namespace = $1 AND memory_id = $2 AND chunk_index >= $3`,
			[namespace, id, chunks.length],
		);

		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {
			destroyClient = true;
		});
		throw error;
	} finally {
		client.release(destroyClient);
	}
}

type IndexInfo = {
	name: string;
	method: "lakebase_ann";
	version: string;
	lists: number[];
	defaultProbes: number[];
	defaultEpsilon: number | null;
};

async function readIndexInfo(): Promise<IndexInfo> {
	const { rows } = await pool.query<{ info: string }>(
		"SELECT lakebase_ann_index_info($1::regclass) AS info",
		[INDEX_NAME],
	);
	const parsed: unknown = JSON.parse(rows[0]!.info);
	if (!isRecord(parsed)) {
		throw new Error("Unexpected lakebase_ann_index_info response");
	}
	const epsilon =
		typeof parsed.default_epsilon === "number"
			? Math.round(parsed.default_epsilon * 1_000) / 1_000
			: null;
	return {
		name: INDEX_NAME,
		method: "lakebase_ann",
		version: typeof parsed.version === "string" ? parsed.version : "",
		lists: Array.isArray(parsed.lists)
			? parsed.lists.filter((n): n is number => typeof n === "number")
			: [],
		defaultProbes: Array.isArray(parsed.default_probes)
			? parsed.default_probes.filter((n): n is number => typeof n === "number")
			: [],
		defaultEpsilon: epsilon,
	};
}

type MatchRow = {
	namespace: string;
	memory_id: string;
	chunk_index: number;
	content: string;
	score: number;
};

async function search(
	vector: number[],
	limit: number,
	options: { namespace?: string; minScore?: number },
): Promise<MatchRow[]> {
	const conditions: string[] = [];
	const params: unknown[] = [JSON.stringify(vector)];

	if (options.namespace !== undefined) {
		params.push(options.namespace);
		conditions.push(`namespace = $${params.length}`);
	}

	if (options.minScore !== undefined) {
		// `<<=>> sphere(v, r)` pushes a strict cosine-distance radius check
		// (`distance < r`, so `1 - distance > minScore`) into the lakebase_ann index.
		params.push(1 - options.minScore);
		conditions.push(`embedding <<=>> sphere($1::vector, $${params.length}::real)`);
	}

	params.push(limit);
	const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
	const sql = `SELECT namespace, memory_id, chunk_index, content,
	                    1 - (embedding <=> $1::vector) AS score
	             FROM vector_memory_chunks
	             ${where}
	             ORDER BY embedding <=> $1::vector
	             LIMIT $${params.length}`;

	if (options.namespace === undefined) {
		const { rows } = await pool.query<MatchRow>(sql, params);
		return rows;
	}

	// Keep SET LOCAL and the query in one transaction on pooled connections so
	// lakebase_ann evaluates the selective namespace filter before reranking.
	const client = await pool.connect();
	let destroyClient = false;
	try {
		await client.query("BEGIN");
		await client.query("SET LOCAL lakebase_ann.prefilter = on");
		const { rows } = await client.query<MatchRow>(sql, params);
		await client.query("COMMIT");
		return rows;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {
			destroyClient = true;
		});
		throw error;
	} finally {
		client.release(destroyClient);
	}
}

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		try {
			await ensureSchema();

			if (url.pathname === "/") {
				if (request.method !== "GET") {
					return new Response(null, { status: 405, headers: { Allow: "GET" } });
				}

				const index = await readIndexInfo();
				return Response.json({
					name: "Semantic memory with lakebase_vector",
					model: EMBEDDING_MODEL,
					dimensions: EMBEDDING_DIMENSIONS,
					index,
					routes: [
						"POST /memory { id?, namespace?, content }",
						"POST /recall { query, limit?, namespace?, minScore? }",
						"DELETE /memory?id=...&namespace=...",
					],
				});
			}

			if (url.pathname === "/memory" && request.method === "POST") {
				const body = await readJson(request);
				if (!body) {
					return jsonError("Send a JSON body with content", 400);
				}

				const id = body.id === undefined ? randomUUID() : parseLabel(body.id);
				if (!id) {
					return jsonError(
						`id must be 1-${MAX_ID_CHARS} characters when provided`,
						400,
					);
				}

				const namespace =
					body.namespace === undefined
						? DEFAULT_NAMESPACE
						: parseLabel(body.namespace);
				if (!namespace) {
					return jsonError(
						`namespace must be 1-${MAX_ID_CHARS} characters when provided`,
						400,
					);
				}

				if (typeof body.content !== "string") {
					return jsonError("content must be a string", 400);
				}
				const content = body.content.trim();
				if (content.length === 0) {
					return jsonError("content must not be empty", 400);
				}
				// Postgres text columns reject NUL bytes. Reject them here so the caller
				// gets a 400 instead of a 503 after the embedding call.
				if (content.includes("\u0000")) {
					return jsonError("content must not contain NUL characters", 400);
				}
				if (content.length > MAX_CONTENT_CHARS) {
					return jsonError(
						`content must be at most ${MAX_CONTENT_CHARS} characters`,
						400,
					);
				}

				const client = createGateway();
				if (!client) {
					return jsonError(
						"AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`.",
						503,
					);
				}

				const chunks = chunkText(content);
				let vectors: number[][];
				try {
					vectors = await embed(client, chunks);
				} catch (error) {
					console.error("[lakebase-vector-memory] embedding failed:", error);
					return jsonError("Embedding request failed", 502);
				}

				await saveMemory(namespace, id, chunks, vectors);

				return Response.json({
					id,
					namespace,
					chunks: chunks.length,
					model: EMBEDDING_MODEL,
				});
			}

			if (url.pathname === "/memory" && request.method === "DELETE") {
				const id = parseLabel(url.searchParams.get("id"));
				if (!id) {
					return jsonError(`Send ?id=<1-${MAX_ID_CHARS} characters>`, 400);
				}

				const rawNamespace = url.searchParams.get("namespace");
				const namespace =
					rawNamespace === null ? DEFAULT_NAMESPACE : parseLabel(rawNamespace);
				if (!namespace) {
					return jsonError(
						`namespace must be 1-${MAX_ID_CHARS} characters when provided`,
						400,
					);
				}

				const result = await pool.query(
					"DELETE FROM vector_memory_chunks WHERE namespace = $1 AND memory_id = $2",
					[namespace, id],
				);
				if (result.rowCount === 0) {
					return jsonError("Memory not found", 404);
				}

				return Response.json({
					id,
					namespace,
					chunksDeleted: result.rowCount,
				});
			}

			if (url.pathname === "/recall") {
				if (request.method !== "POST") {
					return new Response(null, {
						status: 405,
						headers: { Allow: "POST" },
					});
				}

				const body = await readJson(request);
				if (!body) {
					return jsonError("Send a JSON body with query", 400);
				}

				if (typeof body.query !== "string") {
					return jsonError("query must be a string", 400);
				}
				const query = body.query.trim();
				if (query.length === 0) {
					return jsonError("query must not be empty", 400);
				}
				if (query.length > MAX_QUERY_CHARS) {
					return jsonError(
						`query must be at most ${MAX_QUERY_CHARS} characters`,
						400,
					);
				}

				const limit = body.limit === undefined ? DEFAULT_LIMIT : body.limit;
				if (
					typeof limit !== "number" ||
					!Number.isInteger(limit) ||
					limit < 1 ||
					limit > MAX_LIMIT
				) {
					return jsonError(
						`limit must be an integer from 1 to ${MAX_LIMIT}`,
						400,
					);
				}

				let namespace: string | undefined;
				if (body.namespace !== undefined) {
					const parsed = parseLabel(body.namespace);
					if (!parsed) {
						return jsonError(
							`namespace must be 1-${MAX_ID_CHARS} characters when provided`,
							400,
						);
					}
					namespace = parsed;
				}

				let minScore: number | undefined;
				if (body.minScore !== undefined) {
					if (
						typeof body.minScore !== "number" ||
						!Number.isFinite(body.minScore) ||
						body.minScore < 0 ||
						body.minScore >= 1
					) {
						return jsonError(
							"minScore must be a number from 0 to less than 1",
							400,
						);
					}
					minScore = body.minScore;
				}

				const client = createGateway();
				if (!client) {
					return jsonError(
						"AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`.",
						503,
					);
				}

				let vector: number[];
				try {
					vector = (await embed(client, [query], "query"))[0]!;
				} catch (error) {
					console.error("[lakebase-vector-memory] embedding failed:", error);
					return jsonError("Embedding request failed", 502);
				}

				const matches = await search(vector, limit, { namespace, minScore });
				return Response.json({
					query,
					model: EMBEDDING_MODEL,
					matches: matches.map((match) => ({
						id: match.memory_id,
						namespace: match.namespace,
						chunk: match.chunk_index,
						content: match.content,
						score: Math.round(match.score * 10_000) / 10_000,
					})),
				});
			}

			if (url.pathname === "/memory") {
				return new Response(null, {
					status: 405,
					headers: { Allow: "POST, DELETE" },
				});
			}

			return jsonError("Not found", 404);
		} catch (error) {
			console.error("[lakebase-vector-memory] failed:", error);
			return jsonError("Memory store unavailable", 503);
		}
	},
};
