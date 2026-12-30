import { timingSafeEqual } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { neon } from "@neon/ai-sdk-provider";
import { attachDatabasePool } from "@neon/functions";
import { parseTrigger } from "@neon/functions/hono";
import { embedMany } from "ai";
import { type Context, type MiddlewareHandler, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { Pool } from "pg";
import { z } from "zod";

// The function embeds documents(id bigint primary key, content text, updated_at timestamptz).
// Change the SQL in this block if your table or columns differ. Your app must set updated_at on
// every insert and update; the README has a trigger that does it.
const HAS_TEXT = "d.content ~ '[^[:space:]]'";

// A row is pending when it has no embedding row or changed since its embedding. A row the model
// rejected is retried on later runs, never twice in one run: on each run until it has failed
// MAX_ATTEMPTS times, then once a day. `attempts` holds MAX_ATTEMPTS and `since` the run's start.
const pendingWhere = (attempts: string, since: string) => `
	${HAS_TEXT}
	and (e.document_id is null
		or d.updated_at > e.source_updated_at
		or (e.embedding is null and e.failed_at < ${since}
			and (e.failed_attempts < ${attempts} or e.failed_at < ${since} - interval '1 day')))
`;

const PENDING_SQL = `
	select d.id::text as id, left(d.content, $2) as content, md5(left(d.content, $2)) as hash,
		d.updated_at::text as updated_at, e.content_hash as stored_hash,
		(e.embedding is not null) as has_embedding
	from documents d
	left join document_embeddings e on e.document_id = d.id
	where ${pendingWhere("$3", "$4::timestamptz")}
	order by d.updated_at, d.id
	limit $1
`;

// Inserts only while the document still exists, and never overwrites a newer embedding.
const UPSERT_SQL = `
	insert into document_embeddings
		(document_id, embedding, content_hash, source_updated_at, embedded_at, failed_attempts, failed_at, last_error)
	select d.id, $2::vector, $3, $4::timestamptz, now(), 0, null, null from documents d where d.id = $1
	on conflict (document_id) do update set
		embedding = excluded.embedding,
		content_hash = excluded.content_hash,
		source_updated_at = excluded.source_updated_at,
		embedded_at = excluded.embedded_at,
		failed_attempts = 0,
		failed_at = null,
		last_error = null
	where document_embeddings.source_updated_at <= excluded.source_updated_at
`;

// The model rejected this row. It has no embedding until a later run embeds it.
const FAIL_SQL = `
	insert into document_embeddings
		(document_id, embedding, content_hash, source_updated_at, embedded_at, failed_attempts, failed_at, last_error)
	select d.id, null, $2, $3::timestamptz, now(), 1, now(), $4 from documents d where d.id = $1
	on conflict (document_id) do update set
		embedding = null,
		failed_attempts = case when document_embeddings.content_hash = excluded.content_hash
			then document_embeddings.failed_attempts + 1 else 1 end,
		content_hash = excluded.content_hash,
		source_updated_at = excluded.source_updated_at,
		embedded_at = excluded.embedded_at,
		failed_at = excluded.failed_at,
		last_error = excluded.last_error
	where document_embeddings.source_updated_at <= excluded.source_updated_at
`;

// The row changed but the text the model sees didn't, so record the new updated_at only.
const TOUCH_SQL = `
	update document_embeddings set source_updated_at = $2::timestamptz
	where document_id = $1 and source_updated_at < $2::timestamptz
`;

// A document whose content was cleared keeps no embedding. Deleted documents lose theirs
// through the foreign key.
const CLEAR_SQL = `
	delete from document_embeddings e using documents d
	where e.document_id = d.id and not coalesce(${HAS_TEXT}, false)
`;

const STATUS_SQL = `
	select
		(select count(*) from documents)::int as documents,
		(select count(*) from document_embeddings where embedding is not null)::int as embedded,
		(select count(*) from documents d
			left join document_embeddings e on e.document_id = d.id
			where ${pendingWhere("$1", "now()")})::int as pending,
		(select count(*) from document_embeddings where embedding is null and failed_attempts >= $1)::int as failed
`;

// stale is true when the document changed after its embedding was made.
const SEARCH_SQL = `
	select d.id::text as id, left(d.content, $3) as snippet, 1 - (e.embedding <=> $1::vector) as score,
		d.updated_at > e.source_updated_at as stale
	from document_embeddings e
	join documents d on d.id = e.document_id
	where e.embedding is not null
	order by e.embedding <=> $1::vector
	limit $2
`;

const EMBEDDING_MODEL = "qwen3-embedding-0-6b";
const EMBEDDING_DIMENSIONS = 1024;
// Qwen3 Embedding expects a task instruction on queries and none on documents.
const QUERY_INSTRUCTION =
	"Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery: ";

const SCHEMA_SQL = [
	"create extension if not exists vector",
	`create table if not exists document_embeddings (
		document_id bigint primary key references documents (id) on delete cascade,
		embedding vector(${EMBEDDING_DIMENSIONS}),
		content_hash text not null,
		source_updated_at timestamptz not null,
		embedded_at timestamptz not null,
		failed_attempts integer not null default 0,
		failed_at timestamptz,
		last_error text
	)`,
	`create index if not exists document_embeddings_embedding_idx
		on document_embeddings using hnsw (embedding vector_cosine_ops)`,
];

const BATCH_SIZE = 32;
const MAX_ROWS_PER_RUN = 1_000;
const RUN_BUDGET_MS = 60_000;
const MAX_EMBED_CHARS = 8_000;
const MAX_ATTEMPTS = 3;
const EMBED_TIMEOUT_MS = 30_000;
const SNIPPET_CHARS = 300;
const MAX_QUERY_CHARS = 2_000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const MAX_BODY_BYTES = 16 * 1024;
const MIN_TOKEN_LENGTH = 32;

const SEARCH_BODY_ERROR = 'Send {"query": "...", "limit": 5}';
const SCHEMA_ERROR =
	"The function reads documents(id, content, updated_at). Create that table, or change the SQL at the top of index.ts, then try again";

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

async function createSchema(): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query("select pg_advisory_xact_lock(hashtext('refresh-embeddings:schema'))");
		for (const statement of SCHEMA_SQL) await client.query(statement);
		await client.query("commit");
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

let schemaReady: Promise<void> | undefined;

function ensureSchema(): Promise<void> {
	schemaReady ??= createSchema().catch((error) => {
		schemaReady = undefined;
		throw error;
	});
	return schemaReady;
}

async function embed(values: string[]): Promise<string[]> {
	const { embeddings } = await embedMany({
		model: neon.embeddingModel(EMBEDDING_MODEL),
		values,
		dimensions: EMBEDDING_DIMENSIONS,
		abortSignal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
	});
	if (embeddings.length !== values.length) throw new Error("AI Gateway returned the wrong number of embeddings");
	return embeddings.map((vector) => {
		if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
			throw new Error("AI Gateway returned an invalid embedding");
		}
		return `[${vector.join(",")}]`;
	});
}

type PendingRow = {
	id: string;
	content: string;
	hash: string;
	updated_at: string;
	stored_hash: string | null;
	has_embedding: boolean | null;
};

type Outcome = { row: PendingRow; vector: string } | { row: PendingRow; error: string };

function errorText(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

// Embeds a batch in one call. When that call fails, each row gets its own call, so one row the
// model rejects can't hold back the rest.
async function embedRows(rows: PendingRow[]): Promise<Outcome[]> {
	try {
		const vectors = await embed(rows.map((row) => row.content));
		return rows.map((row, index) => ({ row, vector: vectors[index] }));
	} catch (batchError) {
		const outcomes: Outcome[] = [];
		for (const row of rows) {
			try {
				const [vector] = await embed([row.content]);
				outcomes.push({ row, vector });
			} catch (error) {
				outcomes.push({ row, error: errorText(error) });
			}
		}
		console.error("[refresh-embeddings] batch failed, embedding rows one at a time:", errorText(batchError));
		return outcomes;
	}
}

async function writeBatch(outcomes: Outcome[], unchanged: PendingRow[]): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("begin");
		for (const outcome of outcomes) {
			const { row } = outcome;
			if ("vector" in outcome) {
				await client.query(UPSERT_SQL, [row.id, outcome.vector, row.hash, row.updated_at]);
			} else {
				await client.query(FAIL_SQL, [row.id, row.hash, row.updated_at, outcome.error]);
			}
		}
		for (const row of unchanged) await client.query(TOUCH_SQL, [row.id, row.updated_at]);
		await client.query("commit");
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

type RefreshResult =
	| { ok: true; skipped: string }
	| { ok: true; embedded: number; unchanged: number; failed: number; cleared: number; more: boolean };

// A transaction-scoped advisory lock on its own connection keeps two runs from embedding the same
// rows. Each batch commits on another connection, so every batch is a checkpoint: a run that
// stops partway loses only the batch in progress.
async function refresh(): Promise<RefreshResult> {
	await ensureSchema();

	const lock = await pool.connect();
	try {
		await lock.query("begin");
		const { rows } = await lock.query(
			"select pg_try_advisory_xact_lock(hashtext('refresh-embeddings:run')) as locked, now()::text as started_at",
		);
		if (!rows[0].locked) return { ok: true, skipped: "Another refresh is running" };
		const startedAt: string = rows[0].started_at;

		const started = Date.now();
		const cleared = (await pool.query(CLEAR_SQL)).rowCount ?? 0;
		const pendingRows = async (limit: number) =>
			(await pool.query<PendingRow>(PENDING_SQL, [limit, MAX_EMBED_CHARS, MAX_ATTEMPTS, startedAt])).rows;
		let embedded = 0;
		let unchanged = 0;
		let failed = 0;
		let processed = 0;
		let more = true;

		while (processed < MAX_ROWS_PER_RUN && Date.now() - started < RUN_BUDGET_MS) {
			const pending = await pendingRows(Math.min(BATCH_SIZE, MAX_ROWS_PER_RUN - processed));
			if (pending.length === 0) {
				more = false;
				break;
			}

			// Same text as the stored embedding: only updated_at moved, so skip the model call.
			const same = pending.filter((row) => row.has_embedding && row.hash === row.stored_hash);
			const changed = pending.filter((row) => !(row.has_embedding && row.hash === row.stored_hash));
			const outcomes = changed.length > 0 ? await embedRows(changed) : [];
			await writeBatch(outcomes, same);

			const failures = outcomes.filter((outcome) => "error" in outcome).length;
			embedded += outcomes.length - failures;
			failed += failures;
			unchanged += same.length;
			processed += pending.length;

			// Every row failed on its own call, so AI Gateway itself is most likely failing. The
			// failures are recorded, so the rows wait for the next run instead of being retried now.
			if (outcomes.length > 0 && failures === outcomes.length) {
				const first = outcomes.find((outcome) => "error" in outcome);
				throw new Error(`AI Gateway rejected every row in the batch: ${first && "error" in first ? first.error : ""}`);
			}
		}
		if (more) more = (await pendingRows(1)).length > 0;

		return { ok: true, embedded, unchanged, failed, cleared, more };
	} finally {
		await lock.query("commit").catch(() => undefined);
		lock.release();
	}
}

function checkToken(c: Context): Response | null {
	const expected = process.env.EMBEDDINGS_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json(
			{
				error: `Set EMBEDDINGS_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, for example from openssl rand -hex 32, then redeploy`,
			},
			503,
		);
	}

	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length === secret.length && timingSafeEqual(provided, secret)) return null;

	return c.json({ error: "Send Authorization: Bearer <EMBEDDINGS_FUNCTION_TOKEN>" }, 401, {
		"www-authenticate": "Bearer",
	});
}

const requireToken: MiddlewareHandler = async (c, next) => {
	const denied = checkToken(c);
	if (denied) return denied;
	await next();
};

const limitBody = bodyLimit({
	maxSize: MAX_BODY_BYTES,
	onError: (c) => c.json({ error: `Send a body of at most ${MAX_BODY_BYTES / 1024} KB` }, 413),
});

const SearchBody = z.object(
	{
		query: z
			.string({ error: "Send query as a string" })
			.trim()
			.min(1, "Send a non-empty query")
			.max(MAX_QUERY_CHARS, `Send a query of at most ${MAX_QUERY_CHARS} characters`),
		limit: z
			.number({ error: `Send limit as a whole number from 1 to ${MAX_LIMIT}` })
			.int(`Send limit as a whole number from 1 to ${MAX_LIMIT}`)
			.min(1, `Send limit as a whole number from 1 to ${MAX_LIMIT}`)
			.max(MAX_LIMIT, `Send limit as a whole number from 1 to ${MAX_LIMIT}`)
			.optional(),
	},
	{ error: SEARCH_BODY_ERROR },
);

const app = new Hono({
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Refresh embeddings on a schedule",
		tables: { source: "documents", embeddings: "document_embeddings" },
		model: EMBEDDING_MODEL,
		routes: [
			"POST /refresh  embed new and changed documents (schedule trigger, or Bearer token)",
			"GET /status    count documents, embeddings, and pending rows (Bearer token)",
			"POST /search   return the documents closest to a query (Bearer token)",
		],
	}),
);
app.all("/", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

// Neon strips X-Neon-* headers from public requests, so only a trigger delivery carries this header.
app.post("/refresh", limitBody, async (c) => {
	if (c.req.header("x-neon-trigger-invocation-id") !== undefined) {
		await parseTrigger(c);
		return c.json(await refresh());
	}

	const denied = checkToken(c);
	if (denied) return denied;
	return c.json(await refresh());
});
app.all("/refresh", (c) => c.json({ error: "Use POST" }, 405, { allow: "POST" }));

app.get("/status", requireToken, async (c) => {
	await ensureSchema();
	const { rows } = await pool.query(STATUS_SQL, [MAX_ATTEMPTS]);
	return c.json(rows[0]);
});
app.all("/status", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.post(
	"/search",
	requireToken,
	limitBody,
	zValidator("json", SearchBody, (result, c) => {
		if (!result.success) {
			const issue = result.error.issues[0];
			const message = !issue || issue.path.length === 0 ? SEARCH_BODY_ERROR : issue.message;
			return c.json({ error: message }, 400);
		}
	}),
	async (c) => {
		const { query, limit = DEFAULT_LIMIT } = c.req.valid("json");
		await ensureSchema();
		const [vector] = await embed([`${QUERY_INSTRUCTION}${query}`]);
		const { rows } = await pool.query(SEARCH_SQL, [vector, limit, SNIPPET_CHARS]);
		return c.json({
			query,
			results: rows.map((row) => ({
				id: row.id,
				snippet: row.snippet,
				score: Number(row.score),
				stale: row.stale,
			})),
		});
	},
);
app.all("/search", (c) => c.json({ error: "Use POST" }, 405, { allow: "POST" }));

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((error, c) => {
	if (error instanceof HTTPException) {
		const message = error.status === 400 && c.req.path === "/search" ? SEARCH_BODY_ERROR : error.message;
		return c.json({ error: message }, error.status);
	}
	const code = (error as { code?: string }).code;
	if (code === "42P01" || code === "42703") return c.json({ error: SCHEMA_ERROR }, 503);
	console.error("[refresh-embeddings] failed:", error);
	const message = c.req.path === "/search" ? "Search is unavailable" : "Refresh failed. The logs have the cause";
	return c.json({ error: message }, 503);
});

export default app;
