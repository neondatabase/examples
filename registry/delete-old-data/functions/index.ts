import { randomUUID, timingSafeEqual } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { attachDatabasePool } from "@neon/functions";
import { parseTrigger } from "@neon/functions/hono";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Pool, type PoolClient } from "pg";

// The tables to purge. Each needs a timestamptz column that records when the row was created or
// last used. Rows with a value older than the retention period are deleted.
const TARGETS: { table: string; timeColumn: string }[] = [
	{ table: "sessions", timeColumn: "created_at" },
];

const ARCHIVE_BUCKET = "archives";
const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;
// Each batch is one transaction. A run stops after MAX_BATCHES_PER_RUN batches, and the next
// scheduled run continues from where this one stopped.
const BATCH_SIZE = 1000;
const MAX_BATCHES_PER_RUN = 100;
const MIN_TOKEN_LENGTH = 32;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

// parseTrigger throws with these messages. The response bodies keep the codes they have always had.
const TRIGGER_ERROR_CODES: Record<string, string> = {
	"Missing x-neon-trigger-invocation-id header": "missing_header",
	"Invalid trigger payload": "invalid_body",
	"Invocation id mismatch": "invocation_id_mismatch",
};

const pool = new Pool({
	// pg warns about sslmode=require on every connection; verify-full is what it does anyway.
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let s3: S3Client | undefined;

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

class ConfigError extends Error {}

function retentionDays(): number {
	const raw = process.env.RETENTION_DAYS?.trim() || String(DEFAULT_RETENTION_DAYS);
	const days = /^\d+$/.test(raw) ? Number(raw) : NaN;
	if (!Number.isInteger(days) || days < 1 || days > MAX_RETENTION_DAYS) {
		throw new ConfigError(`RETENTION_DAYS must be a whole number from 1 to ${MAX_RETENTION_DAYS}`);
	}
	return days;
}

// Table and column names are interpolated into SQL, so only plain identifiers are allowed.
function checkTargets(): void {
	for (const { table, timeColumn } of TARGETS) {
		if (!IDENTIFIER.test(table) || !IDENTIFIER.test(timeColumn)) {
			throw new ConfigError(`Use plain lowercase identifiers for ${table}.${timeColumn}`);
		}
	}
}

// Writes the batch before its rows are deleted. If the write fails, the caller rolls back.
async function archiveBatch(table: string, runId: string, batch: number, docs: unknown[]) {
	const key = `${table}/${runId}/${String(batch).padStart(4, "0")}.jsonl`;
	const body = docs.map((doc) => JSON.stringify(doc)).join("\n") + "\n";
	await getS3().send(
		new PutObjectCommand({
			Bucket: ARCHIVE_BUCKET,
			Key: key,
			Body: body,
			ContentType: "application/x-ndjson",
		}),
	);
	return key;
}

async function purgeBatch(
	client: PoolClient,
	table: string,
	timeColumn: string,
	cutoff: string,
	archive: { runId: string; batch: number } | null,
): Promise<{ deleted: number; archivedKey: string | null }> {
	await client.query("begin");
	try {
		// Delete by ctid so the statement works on tables without a primary key. SKIP LOCKED leaves
		// rows that another transaction is changing for the next run.
		const { rows } = await client.query(
			`delete from "${table}"
			 where ctid in (
			   select ctid from "${table}"
			   where "${timeColumn}" < $1
			   order by "${timeColumn}"
			   limit $2
			   for update skip locked
			 )
			 returning to_jsonb("${table}") as doc`,
			[cutoff, BATCH_SIZE],
		);

		let archivedKey: string | null = null;
		if (rows.length > 0 && archive) {
			archivedKey = await archiveBatch(
				table,
				archive.runId,
				archive.batch,
				rows.map((row) => row.doc),
			);
		}

		await client.query("commit");
		return { deleted: rows.length, archivedKey };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	}
}

async function purgeAll(scheduledAt: Date | null) {
	checkTargets();
	const days = retentionDays();
	const now = scheduledAt ?? new Date();
	const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
	const archiveOn = process.env.ARCHIVE_BEFORE_DELETE?.trim().toLowerCase() === "true";
	// A fresh run id for every attempt. A retry then writes new archive files and never overwrites
	// the files from an earlier attempt that already committed.
	const runId = randomUUID();

	const results = [];
	for (const { table, timeColumn } of TARGETS) {
		let deleted = 0;
		const archived: string[] = [];
		let hasMore = true;

		for (let batch = 1; batch <= MAX_BATCHES_PER_RUN; batch++) {
			const client = await pool.connect();
			try {
				const result = await purgeBatch(
					client,
					table,
					timeColumn,
					cutoff,
					archiveOn ? { runId, batch } : null,
				);
				deleted += result.deleted;
				if (result.archivedKey) archived.push(result.archivedKey);
				if (result.deleted < BATCH_SIZE) {
					hasMore = false;
					break;
				}
			} finally {
				client.release();
			}
		}

		results.push({ table, deleted, archived, hasMore });
	}

	return {
		ok: true,
		cutoff,
		retention_days: days,
		archive: archiveOn ? { bucket: ARCHIVE_BUCKET, run_id: runId } : null,
		results,
	};
}

// Checks the bearer token for routes that callers reach directly. Compares in constant time.
function checkToken(c: Context): Response | null {
	const expected = process.env.PURGE_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json(
			{
				error: `Set PURGE_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, for example from openssl rand -hex 32, then redeploy`,
			},
			503,
		);
	}

	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length === secret.length && timingSafeEqual(provided, secret)) return null;

	return c.json({ error: "Send Authorization: Bearer <PURGE_FUNCTION_TOKEN>" }, 401, {
		"www-authenticate": "Bearer",
	});
}

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Delete old rows on a schedule",
		targets: TARGETS.map(({ table, timeColumn }) => ({ table, time_column: timeColumn })),
		default_retention_days: DEFAULT_RETENTION_DAYS,
		routes: ["POST /purge   delete old rows (schedule trigger, or Bearer token)"],
	}),
);
app.all("/", (c) => c.json({ error: "Use GET" }, 405));

// POST /purge runs from a schedule trigger, or by hand with the token. A request that carries the
// x-neon-trigger-invocation-id header is a trigger delivery, and parseTrigger checks it. Neon strips
// X-Neon-* headers from public requests, so a caller cannot send one to skip the token.
app.post("/purge", async (c) => {
	if (c.req.header("x-neon-trigger-invocation-id") !== undefined) {
		const invocation = await parseTrigger(c);
		return c.json(await purgeAll(new Date(invocation.data.scheduledAt)));
	}

	const denied = checkToken(c);
	if (denied) return denied;
	return c.json(await purgeAll(null));
});
app.all("/purge", (c) => c.json({ error: "Use POST" }, 405));

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((error, c) => {
	if (error instanceof HTTPException) {
		return c.json({ error: TRIGGER_ERROR_CODES[error.message] ?? error.message }, error.status);
	}
	if (error instanceof ConfigError) return c.json({ error: error.message }, 503);
	console.error("[delete-old-data] failed:", error);
	// The batch that failed was rolled back, so its rows are still in the table.
	return c.json({ error: "The purge stopped on an error. The batch that failed was not deleted" }, 502);
});

export default app;
