import { randomUUID, timingSafeEqual } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { attachDatabasePool, waitUntil } from "@neon/functions";
import { createRealtime, rawSql } from "@neon/realtime/server";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { Pool } from "pg";
import { z } from "zod";

const MIN_TOKEN_LENGTH = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STEPS = 200;
const MAX_DELAY_MS = 5_000;
// waitUntil work stops after 15 minutes, so keep a whole job (steps x delayMs) under 14.
const MAX_JOB_MS = 14 * 60 * 1000;
const MAX_KIND = 40;

const ROUTES = {
	"GET /": "This route index.",
	"POST /jobs":
		"Starts a job and returns 202 at once. The job runs after the response and writes its progress to the jobs table. Takes { kind, steps, delayMs, id }, all optional.",
	"POST /jobs/subscribe":
		"Returns a sealed live query for one job's row. Takes { id }. Subscribe to it with the Realtime client to get each progress update.",
};

const PROGRESS_SQL = `SELECT id, kind, status, progress, message, updated_at
FROM jobs
WHERE id = $1`;

const NOT_OBJECT = "Send a JSON object body";
const START_DEFAULTS = "Send a JSON object body, or no body for the defaults";

// A field problem gets its own message. A body that isn't an object fails on the root path, so it gets the general one.
function badBody(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }, c: Context<any, any, any>, general: string) {
	const issue = error.issues[0];
	return c.json({ error: issue && issue.path.length > 0 ? issue.message : general }, 400);
}

// POST /jobs takes an empty body (all defaults) or a JSON object. Each field has a limit, and the
// total time is capped below the waitUntil limit.
// A whole number in a range. The message names the field and its range.
const whole = (field: string, min: number, max: number, fallback: number) => {
	const message = `${field} must be a whole number from ${min} to ${max}`;
	return z.number({ error: message }).int(message).min(min, message).max(max, message).default(fallback);
};

// POST /jobs takes an empty body (all defaults) or a JSON object. Each field has a limit, and the
// total time is capped below the waitUntil limit.
const StartJob = z
	.object({
		id: z.string({ error: "id must be a UUID" }).regex(UUID, "id must be a UUID").optional(),
		kind: z
			.string({ error: `kind must be 1 to ${MAX_KIND} characters` })
			.trim()
			.min(1, `kind must be 1 to ${MAX_KIND} characters`)
			.max(MAX_KIND, `kind must be 1 to ${MAX_KIND} characters`)
			.default("import"),
		steps: whole("steps", 1, MAX_STEPS, 20),
		delayMs: whole("delayMs", 0, MAX_DELAY_MS, 250),
	})
	.refine((job) => job.steps * job.delayMs <= MAX_JOB_MS, {
		message: `steps x delayMs must be at most ${MAX_JOB_MS} ms (14 minutes)`,
		path: ["delayMs"],
	});

const SubscribeBody = z.object({
	id: z.string({ error: "Send a JSON body with the job id as a UUID" }).regex(UUID, "Send a JSON body with the job id as a UUID"),
});

let pool: Pool | undefined;
let tableReady: Promise<void> | undefined;
function getPool(): Pool {
	if (!pool) {
		pool = new Pool({
			// Neon URLs say sslmode=require. verify-full keeps the same checks and avoids a pg warning.
			connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
			max: 3,
		});
		attachDatabasePool(pool);
	}
	return pool;
}

// Creates the table on first use. Realtime needs a primary key and no row-level security.
function ensureTable(): Promise<void> {
	tableReady ??= getPool()
		.query(`
			CREATE TABLE IF NOT EXISTS jobs (
				id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
				kind text NOT NULL DEFAULT 'job',
				status text NOT NULL DEFAULT 'queued',
				progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
				message text NOT NULL DEFAULT '',
				created_at timestamptz NOT NULL DEFAULT now(),
				updated_at timestamptz NOT NULL DEFAULT now()
			)
		`)
		.then(() => undefined)
		.catch((error) => {
			tableReady = undefined;
			throw error;
		});
	return tableReady;
}

// The SDK seals queries locally. Create it on first use so a missing secret fails one request.
let realtime: ReturnType<typeof createRealtime> | undefined;
function getRealtime() {
	if (!realtime) {
		const secret = process.env.NEON_REALTIME_SECRET;
		if (!secret) throw new Error("Set NEON_REALTIME_SECRET as a function environment variable");
		const dbUrl = process.env.DATABASE_URL;
		if (!dbUrl) throw new Error("DATABASE_URL is not set. Enable Postgres on this branch.");
		realtime = createRealtime({ secret, db: new URL(dbUrl).pathname.slice(1) });
	}
	return realtime;
}

// Backend callers send the shared token. Neon Function URLs are public, so every route needs it.
const requireToken: MiddlewareHandler = async (c, next) => {
	const expected = process.env.JOBS_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json({ error: `Set JOBS_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, then redeploy` }, 503);
	}
	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
		return c.json({ error: "Send Authorization: Bearer <JOBS_FUNCTION_TOKEN>" }, 401, { "www-authenticate": "Bearer" });
	}
	await next();
};

// The work. Replace doStep with your crawl, import, or document processing, and keep the
// progress updates in runJob so the subscribed app keeps moving.
async function doStep(step: number, total: number, delayMs: number): Promise<string> {
	await new Promise((resolve) => setTimeout(resolve, delayMs));
	return `Processed item ${step} of ${total}`;
}

async function runJob(id: string, steps: number, delayMs: number): Promise<void> {
	const db = getPool();
	try {
		for (let step = 1; step <= steps; step++) {
			const message = await doStep(step, steps, delayMs);
			// Hold 100 back until the job finishes, so the bar doesn't read 100 before the status changes.
			const progress = Math.min(99, Math.floor((step / steps) * 100));
			await db.query("UPDATE jobs SET progress = $2, message = $3, updated_at = now() WHERE id = $1", [id, progress, message]);
		}
		await db.query(
			"UPDATE jobs SET status = 'done', progress = 100, message = 'Finished', updated_at = now() WHERE id = $1",
			[id],
		);
	} catch (error) {
		console.error(`[show-job-progress] job ${id} failed:`, error);
		await db
			.query(
				"UPDATE jobs SET status = 'failed', message = 'The job stopped before it finished', updated_at = now() WHERE id = $1",
				[id],
			)
			.catch((updateError) => console.error(`[show-job-progress] could not mark ${id} failed:`, updateError));
	}
}

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Job progress with Neon Realtime",
		table: "jobs",
		realtimeConfigured: (process.env.NEON_REALTIME_SECRET ?? "").length > 0,
		routes: ROUTES,
	}),
);

app.post("/jobs", requireToken, async (c) => {
	// An empty body means all defaults. Anything else has to be a JSON object that passes StartJob.
	const raw = (await c.req.text()).trim();
	let input: unknown = {};
	if (raw) {
		try {
			input = JSON.parse(raw);
		} catch {
			return c.json({ error: START_DEFAULTS }, 400);
		}
	}
	const parsed = StartJob.safeParse(input);
	if (!parsed.success) return badBody(parsed.error, c, START_DEFAULTS);
	const { kind, steps, delayMs } = parsed.data;
	const id = parsed.data.id ?? randomUUID();

	await ensureTable();
	const { rowCount } = await getPool().query(
		"INSERT INTO jobs (id, kind, status, message) VALUES ($1, $2, 'running', 'Starting') ON CONFLICT (id) DO NOTHING",
		[id, kind],
	);
	if (rowCount === 0) return c.json({ error: "A job with that id already exists" }, 409);

	// The job keeps running after this response. Progress reaches subscribers through Realtime.
	waitUntil(runJob(id, steps, delayMs));
	return c.json({ id, status: "running", steps }, 202);
});

app.post(
	"/jobs/subscribe",
	requireToken,
	zValidator("json", SubscribeBody, (result, c) => {
		if (!result.success) return badBody(result.error, c, "Send a JSON body with the job id as a UUID");
	}),
	async (c) => {
		const { id } = c.req.valid("json");
		await ensureTable();
		const sealed = await getRealtime().seal({ query: rawSql(PROGRESS_SQL, [id]) });
		return c.json(sealed);
	},
);

// Known paths with the wrong method get 405 and an Allow header, as before.
app.all("/", (c) => c.body(null, 405, { Allow: "GET" }));
app.all("/jobs", (c) => c.body(null, 405, { Allow: "POST" }));
app.all("/jobs/subscribe", (c) => c.body(null, 405, { Allow: "POST" }));

app.notFound((c) => c.json({ error: "Not found", routes: ROUTES }, 404));

// Malformed JSON reaches here as an HTTPException. Everything else is a server error.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: NOT_OBJECT }, 400);
	console.error("[show-job-progress] request failed:", error);
	return c.json({ error: "Could not complete the request" }, 502);
});

export default app;
