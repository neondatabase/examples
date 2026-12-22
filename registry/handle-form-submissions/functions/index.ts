import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { attachDatabasePool } from "@neon/functions";
import { Hono, type Context } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";

// Spam controls. A honeypot field is hidden from people and left empty by them,
// so any value in it marks the request as a bot.
const HONEYPOT_FIELD = "website";
// Per-IP, per-address, and whole-form limits. All are fixed windows.
const IP_LIMIT = 10;
const IP_WINDOW_SECONDS = 600;
const EMAIL_LIMIT = 5;
const EMAIL_WINDOW_SECONDS = 600;
const FORM_LIMIT = 200;
const FORM_WINDOW_SECONDS = 3600;

const MAX_BODY_BYTES = 20_000;
const MAX_NAME_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 5_000;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_ERROR = "Enter a valid email address";

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let schema: Promise<void> | undefined;

function ensureSchema(): Promise<void> {
	schema ??= createSchema().catch((error) => {
		schema = undefined;
		throw error;
	});
	return schema;
}

async function createSchema(): Promise<void> {
	const db = await pool.connect();
	try {
		await db.query("BEGIN");
		await db.query("SELECT pg_advisory_xact_lock(hashtext('handle-form-submissions:schema'))");
		await db.query(`
			CREATE TABLE IF NOT EXISTS form_submissions (
				id bigserial PRIMARY KEY,
				email text NOT NULL,
				name text,
				message text,
				created_at timestamptz NOT NULL DEFAULT now(),
				notified_at timestamptz
			);
			CREATE TABLE IF NOT EXISTS rate_limit_counters (
				key text PRIMARY KEY,
				window_start timestamptz NOT NULL,
				count integer NOT NULL
			)`);
		await db.query("COMMIT");
	} catch (error) {
		await db.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		db.release();
	}
}

function allowedOrigins(): string[] {
	return (process.env.ALLOWED_ORIGINS ?? "")
		.split(",")
		.map((origin) => origin.trim().replace(/\/+$/, ""))
		.filter(Boolean);
}

const optionalText = (max: number, message: string) =>
	z
		.string({ error: message })
		.max(max, message)
		.nullish()
		.transform((value) => value?.trim() || null);

const submissionSchema = z.object({
	email: z
		.string({ error: EMAIL_ERROR })
		.trim()
		.toLowerCase()
		.max(MAX_EMAIL_LENGTH, EMAIL_ERROR)
		.regex(EMAIL_PATTERN, EMAIL_ERROR),
	name: optionalText(MAX_NAME_LENGTH, `name must be a string of at most ${MAX_NAME_LENGTH} characters`),
	message: optionalText(
		MAX_MESSAGE_LENGTH,
		`message must be a string of at most ${MAX_MESSAGE_LENGTH} characters`,
	),
});

type Submission = z.infer<typeof submissionSchema>;

function isAuthorized(header: string | undefined, expected: string): boolean {
	if (!header?.startsWith("Bearer ")) return false;

	const provided = Buffer.from(header.slice("Bearer ".length));
	const secret = Buffer.from(expected);
	return provided.length === secret.length && timingSafeEqual(provided, secret);
}

async function readFields(c: Context): Promise<Record<string, unknown> | null> {
	const type = c.req.header("content-type") ?? "";
	if (type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")) {
		return c.req.parseBody().catch(() => null);
	}
	try {
		const body: unknown = await c.req.json();
		return typeof body === "object" && body !== null && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function currentWindow(windowSeconds: number): { start: Date; retryAfter: number } {
	const now = Date.now();
	const start = new Date(Math.floor(now / 1000 / windowSeconds) * windowSeconds * 1000);
	return { start, retryAfter: Math.max(1, Math.ceil((start.getTime() + windowSeconds * 1000 - now) / 1000)) };
}

async function allow(key: string, limit: number, windowSeconds: number): Promise<{ ok: boolean; retryAfter: number }> {
	const window = currentWindow(windowSeconds);
	const { rows } = await pool.query<{ count: number }>(
		`INSERT INTO rate_limit_counters (key, window_start, count)
		 VALUES ($1, $2, 1)
		 ON CONFLICT (key) DO UPDATE SET
		   count = CASE
		     WHEN rate_limit_counters.window_start = EXCLUDED.window_start
		     THEN rate_limit_counters.count + 1
		     ELSE 1
		   END,
		   window_start = EXCLUDED.window_start
		 RETURNING count`,
		[`form:${key}`, window.start],
	);
	if (Math.random() < 0.01) {
		await pool.query(`DELETE FROM rate_limit_counters WHERE window_start < now() - interval '1 day'`);
	}
	return { ok: rows[0]!.count <= limit, retryAfter: window.retryAfter };
}

async function store(submission: Submission): Promise<{ id: string | null; retryAfter: number }> {
	const window = currentWindow(FORM_WINDOW_SECONDS);
	const { rows } = await pool.query<{ id: string }>(
		`WITH slot AS (
		   INSERT INTO rate_limit_counters (key, window_start, count)
		   VALUES ('form:all', $1, 1)
		   ON CONFLICT (key) DO UPDATE SET
		     count = CASE
		       WHEN rate_limit_counters.window_start = EXCLUDED.window_start
		       THEN rate_limit_counters.count + 1
		       ELSE 1
		     END,
		     window_start = EXCLUDED.window_start
		   WHERE rate_limit_counters.window_start <> EXCLUDED.window_start
		      OR rate_limit_counters.count < $2
		   RETURNING 1
		 )
		 INSERT INTO form_submissions (email, name, message)
		 SELECT $3, $4, $5 FROM slot
		 RETURNING id`,
		[window.start, FORM_LIMIT, submission.email, submission.name, submission.message],
	);
	return { id: rows[0]?.id ?? null, retryAfter: window.retryAfter };
}

function hashKey(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function slackEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function notify(submission: Submission, id: string): Promise<boolean> {
	const url = process.env.SLACK_WEBHOOK_URL;
	if (!url) return false;

	const lines = [
		`*New form submission* (${id})`,
		`Email: ${slackEscape(submission.email)}`,
		submission.name ? `Name: ${slackEscape(submission.name)}` : null,
		submission.message ? `Message: ${slackEscape(submission.message)}` : null,
	].filter(Boolean);

	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: lines.join("\n") }),
			signal: AbortSignal.timeout(5_000),
		});
		if (!res.ok) console.error(`[handle-form-submissions] Slack returned ${res.status}`);
		return res.ok;
	} catch (error) {
		console.error("[handle-form-submissions] Slack notification failed:", error);
		return false;
	}
}

const requireToken = async (c: Context, next: () => Promise<void>) => {
	const token = process.env.FORM_SUBMIT_TOKEN;
	if (token) {
		if (token.length < 32) return c.json({ error: "FORM_SUBMIT_TOKEN must be at least 32 characters" }, 503);
		if (!isAuthorized(c.req.header("authorization"), token)) {
			return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
		}
	}
	await next();
};

const app = new Hono({
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Store form submissions and notify Slack",
		routes: [
			"POST /submit (body {email, name?, message?} as JSON or form fields; Authorization: Bearer <FORM_SUBMIT_TOKEN> when that is set)",
		],
	}),
);

app.use("/submit", async (c, next) => {
	const origin = c.req.header("origin");
	const allowed = allowedOrigins();
	if (origin && allowed.length > 0 && !allowed.includes(origin)) {
		return c.json({ error: "Origin not allowed" }, 403);
	}
	await next();
});

app.use(
	"/submit",
	cors({
		origin: (origin) => {
			const allowed = allowedOrigins();
			if (!origin) return null;
			if (allowed.length === 0) return "*";
			return allowed.includes(origin) ? origin : null;
		},
		allowMethods: ["POST", "OPTIONS"],
		allowHeaders: ["content-type", "authorization"],
		maxAge: 86400,
	}),
);

app.post(
	"/submit",
	requireToken,
	bodyLimit({
		maxSize: MAX_BODY_BYTES,
		onError: (c) => c.json({ error: `Body must be at most ${MAX_BODY_BYTES} bytes` }, 413),
	}),
	async (c) => {
		const body = await readFields(c);
		if (!body) return c.json({ error: "Send a JSON object or form fields" }, 400);

		const trap = body[HONEYPOT_FIELD];
		if (trap !== undefined && trap !== null && trap !== "") {
			return c.json({ error: "Submission rejected" }, 400);
		}

		const parsed = submissionSchema.safeParse(body);
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]!.message }, 400);
		const submission = parsed.data;

		await ensureSchema();

		const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
		if (ip) {
			const byIp = await allow(`ip:${hashKey(ip)}`, IP_LIMIT, IP_WINDOW_SECONDS);
			if (!byIp.ok) return tooMany(c, byIp.retryAfter);
		}
		const byEmail = await allow(`email:${hashKey(submission.email)}`, EMAIL_LIMIT, EMAIL_WINDOW_SECONDS);
		if (!byEmail.ok) return tooMany(c, byEmail.retryAfter);

		const { id, retryAfter } = await store(submission);
		if (!id) return tooMany(c, retryAfter);

		const notified = await notify(submission, id);
		if (notified) {
			await pool.query(`UPDATE form_submissions SET notified_at = now() WHERE id = $1`, [id]);
		}

		return c.json({ id: Number(id), stored: true, notified }, 201);
	},
);

function tooMany(c: Context, retryAfter: number) {
	return c.json({ error: "Too many submissions. Try again later." }, 429, { "retry-after": String(retryAfter) });
}

app.all("/submit", (c) => c.json({ error: "Use POST" }, 405, { allow: "POST, OPTIONS" }));

app.onError((error, c) => {
	console.error("[handle-form-submissions] failed:", error);
	return c.json({ error: "Form store unavailable" }, 503);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
