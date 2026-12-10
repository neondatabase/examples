import { randomUUID } from "node:crypto";
import {
	DeleteObjectsCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { attachDatabasePool } from "@neon/functions";
import { Hono, type MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { Pool, type PoolClient } from "pg";

// The table to export. USER_COLUMN holds the Neon Auth user id, which is the JWT sub claim.
// Every query filters on it, so a user only ever reads their own rows.
const TABLE = "orders";
const USER_COLUMN = "user_id";
// KEY_COLUMN orders the pages and must be an integer column such as bigserial.
const KEY_COLUMN = "id";
const COLUMNS = ["id", "created_at", "status", "total_cents"];

// Exports up to this many rows come back as CSV in the response. Larger ones are written to the
// bucket and returned as a link. MAX_EXPORT_ROWS caps how much one request can build.
const INLINE_MAX_ROWS = 5000;
const MAX_EXPORT_ROWS = 500_000;
const PAGE_SIZE = 1000;

const BUCKET = "exports";
const LINK_TTL_SECONDS = 3600;
// Each user can export this many times a day (UTC). Anyone who can sign up can call /export.
const DAILY_EXPORTS_PER_USER = 20;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

async function createUsageTable(): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT pg_advisory_xact_lock(hashtext('export-csv:schema'))");
		await client.query(
			`CREATE TABLE IF NOT EXISTS export_usage (
				user_id text NOT NULL,
				day date NOT NULL DEFAULT current_date,
				requests integer NOT NULL,
				PRIMARY KEY (user_id, day)
			)`,
		);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

let usageTable: Promise<void> | undefined;

async function useDailyLimit(userId: string): Promise<boolean> {
	usageTable ??= createUsageTable().catch((error) => {
		usageTable = undefined;
		throw error;
	});
	await usageTable;
	const { rows } = await pool.query<{ requests: number }>(
		`INSERT INTO export_usage (user_id, day, requests) VALUES ($1, current_date, 1)
		 ON CONFLICT (user_id, day) DO UPDATE SET requests = export_usage.requests + 1
		 RETURNING requests`,
		[userId],
	);
	return rows[0]!.requests <= DAILY_EXPORTS_PER_USER;
}

let s3: S3Client | undefined;
let jwks: { url: string; keys: JWTVerifyGetKey } | undefined;

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

function authConfig(): { issuer: string; jwksUrl: string } | null {
	const base = process.env.NEON_AUTH_BASE_URL;
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	if (!base || !jwksUrl) return null;
	return { issuer: new URL(base).origin, jwksUrl };
}

async function userIdFrom(authorization: string | undefined): Promise<string | null> {
	const token = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]?.trim();
	const config = authConfig();
	if (!token || !config) return null;

	if (!jwks || jwks.url !== config.jwksUrl) {
		jwks = { url: config.jwksUrl, keys: createRemoteJWKSet(new URL(config.jwksUrl)) };
	}

	try {
		const { payload } = await jwtVerify(token, jwks.keys, {
			issuer: config.issuer,
			audience: config.issuer,
			algorithms: ["EdDSA"],
		});
		return typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : null;
	} catch {
		return null;
	}
}

type Env = { Variables: { userId: string } };

const requireUser: MiddlewareHandler<Env> = async (c, next) => {
	if (!authConfig()) {
		return c.json(
			{ error: "Managed Better Auth isn't set up. Set auth: true in neon.ts, then run neon deploy." },
			503,
		);
	}

	const userId = await userIdFrom(c.req.header("authorization"));
	if (!userId) {
		return c.json({ error: "Send a Managed Better Auth token as Authorization: Bearer <token>" }, 401, {
			"www-authenticate": "Bearer",
		});
	}

	c.set("userId", userId);
	await next();
};

function quoteIdentifier(name: string): string {
	if (!IDENTIFIER.test(name)) throw new Error(`Invalid identifier: ${name}`);
	return `"${name}"`;
}

// Text that starts with a formula character gets a leading apostrophe, so spreadsheet programs
// show it as text instead of running it.
function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	let text = value instanceof Date ? value.toISOString() : String(value);
	if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvLines(rows: Record<string, unknown>[]): string {
	return rows.map((row) => COLUMNS.map((column) => csvCell(row[column])).join(",") + "\n").join("");
}

const HEADER = COLUMNS.join(",") + "\n";

async function countRows(client: PoolClient, userId: string): Promise<number> {
	const { rows } = await client.query(
		`select count(*)::int as total from ${quoteIdentifier(TABLE)} where ${quoteIdentifier(USER_COLUMN)} = $1`,
		[userId],
	);
	return Number(rows[0]?.total ?? 0);
}

async function fetchPage(client: PoolClient, userId: string, afterKey: unknown, limit: number) {
	const columns = COLUMNS.map(quoteIdentifier).join(", ");
	const { rows } = await client.query(
		`select ${columns} from ${quoteIdentifier(TABLE)}
		 where ${quoteIdentifier(USER_COLUMN)} = $1
		   and ($2::bigint is null or ${quoteIdentifier(KEY_COLUMN)} > $2::bigint)
		 order by ${quoteIdentifier(KEY_COLUMN)}
		 limit $3`,
		[userId, afterKey, limit],
	);
	return rows as Record<string, unknown>[];
}

async function buildCsv(client: PoolClient, userId: string, total: number): Promise<string> {
	const parts: string[] = [HEADER];
	let afterKey: unknown = null;
	let fetched = 0;

	while (fetched < total) {
		const page = await fetchPage(client, userId, afterKey, PAGE_SIZE);
		if (page.length === 0) break;
		parts.push(csvLines(page));
		fetched += page.length;
		afterKey = page[page.length - 1]![KEY_COLUMN];
	}

	return parts.join("");
}

async function deleteExpiredExports(prefix: string): Promise<void> {
	const cutoff = Date.now() - LINK_TTL_SECONDS * 1000;
	const { Contents } = await getS3().send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
	const expired = (Contents ?? [])
		.filter((object) => object.Key && object.LastModified && object.LastModified.getTime() < cutoff)
		.map((object) => ({ Key: object.Key! }));
	if (expired.length > 0) {
		await getS3().send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: expired } }));
	}
}

async function uploadExport(userId: string, csv: string) {
	const safeUser = userId.replace(/[^A-Za-z0-9_-]/g, "");
	const key = `${safeUser}/${randomUUID()}.csv`;

	try {
		await deleteExpiredExports(`${safeUser}/`);
	} catch (error) {
		console.error("[export-csv] could not delete expired exports:", error);
	}

	await getS3().send(
		new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: csv, ContentType: "text/csv" }),
	);

	const downloadUrl = await getSignedUrl(
		getS3(),
		new GetObjectCommand({
			Bucket: BUCKET,
			Key: key,
			ResponseContentDisposition: `attachment; filename="${TABLE}.csv"`,
		}),
		{ expiresIn: LINK_TTL_SECONDS },
	);
	return { key, downloadUrl, expiresIn: LINK_TTL_SECONDS };
}

const app = new Hono<Env>({
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Export a user's rows as CSV",
		table: TABLE,
		columns: COLUMNS,
		auth: authConfig() ? "enabled" : "not enabled",
		routes: ["GET /export   the signed-in user's rows as CSV (Bearer token)"],
	}),
);
app.all("/", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.get("/export", requireUser, async (c) => {
	const userId = c.get("userId");

	if (!(await useDailyLimit(userId))) {
		return c.json({ error: `Daily limit of ${DAILY_EXPORTS_PER_USER} exports reached. Try again tomorrow.` }, 429);
	}

	// One repeatable-read snapshot, so the count and every page see the same rows.
	const client = await pool.connect();
	let total: number;
	let csv: string;
	try {
		await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
		total = await countRows(client, userId);
		if (total > MAX_EXPORT_ROWS) {
			await client.query("ROLLBACK");
			return c.json({ error: `This export has ${total} rows, more than the ${MAX_EXPORT_ROWS} limit` }, 413);
		}
		csv = await buildCsv(client, userId, total);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}

	if (total <= INLINE_MAX_ROWS) {
		return c.body(csv, 200, {
			"content-type": "text/csv; charset=utf-8",
			"content-disposition": `attachment; filename="${TABLE}.csv"`,
		});
	}

	try {
		const link = await uploadExport(userId, csv);
		return c.json({ rows: total, format: "csv", ...link });
	} catch (error) {
		console.error("[export-csv] could not write the export:", error);
		return c.json({ error: "Could not write the export to storage" }, 502);
	}
});
app.all("/export", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((error, c) => {
	console.error("[export-csv] failed:", error);
	return c.json({ error: "The export is unavailable" }, 503);
});

export default app;
