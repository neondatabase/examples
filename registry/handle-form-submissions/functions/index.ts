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
	// pg warns about sslmode=require on every connection; verify-full is what it does anyway.
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let schema: Promise<void> | undefined;

function ensureSchema(): Promise<void> {
	schema ??= pool
		.query(
			`CREATE TABLE IF NOT EXISTS form_submissions (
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
			)`,
		)
		.then(() => undefined)
		.catch((error) => {
			schema = undefined;
			throw error;
		});
	return schema;
}

// Origins allowed to post from a browser, from ALLOWED_ORIGINS (comma-separated).
// Empty means any origin, which is fine for testing but not for a live site.
function allowedOrigins(): string[] {
	return (process.env.ALLOWED_ORIGINS ?? "")
		.split(",")
		.map((origin) => origin.trim().replace(/\/+$/, ""))
		.filter(Boolean);
}

// Empty or missing becomes null. Anything else must be a string within max.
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

// A plain HTML <form> posts URL-encoded fields; fetch() usually sends JSON.
// Returns null when the body isn't an object.
async function readFields(c: Context): Promise<Record<string, unknown> | null> {
	if (c.req.header("content-type")?.startsWith("application/x-www-form-urlencoded")) {
		return c.req.parseBody();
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

// Fixed-window counter, the same upsert as rate-limit-postgres. Returns false
// once the count in the current window passes the limit.
async function allow(
	key: string,
	limit: number,
	windowSeconds: number,
): Promise<{ ok: boolean; retryAfter: number }> {
	const now = Date.now();
	const windowStart = new Date(Math.floor(now / 1000 / windowSeconds) * windowSeconds * 1000);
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
		[`form:${key}`, windowStart],
	);
	const retryAfter = Math.max(1, Math.ceil((windowStart.getTime() + windowSeconds * 1000 - now) / 1000));
	// Now and then, drop counters from old windows so the table stays small.
	if (Math.random() < 0.01) {
		await pool.query(`DELETE FROM rate_limit_counters WHERE window_start < now() - interval '1 day'`);
	}
	return { ok: rows[0]!.count <= limit, retryAfter };
}

// Reads the whole-form counter without adding to it, so rejected requests don't use up the form's limit.
async function formCount(windowSeconds: number): Promise<{ count: number; retryAfter: number }> {
	const now = Date.now();
	const windowStart = new Date(Math.floor(now / 1000 / windowSeconds) * windowSeconds * 1000);
	const { rows } = await pool.query<{ count: number }>(
		`SELECT count FROM rate_limit_counters WHERE key = 'form:all' AND window_start = $1`,
		[windowStart],
	);
	const retryAfter = Math.max(1, Math.ceil((windowStart.getTime() + windowSeconds * 1000 - now) / 1000));
	return { count: rows[0]?.count ?? 0, retryAfter };
}

// Counter keys hold a hash, not the address itself.
function hashKey(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// Slack reads <, >, and & as formatting (<!channel> pings everyone), so escape them.
function slackEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// The one place that talks to Slack. Swap this for another channel if you like.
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
		return res.ok;
	} catch (error) {
		console.error("[handle-form-submissions] Slack notification failed:", error);
		return false;
	}
}

// With FORM_SUBMIT_TOKEN set, only your server can submit. Without it, browsers post directly.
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
	// Collapse "//" so a base URL copied with its trailing slash still matches.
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

// A browser origin that isn't allowed gets 403. Requests without an Origin header are allowed.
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
		onError: (c) => c.json({ error: `Send a JSON object or form fields, at most ${MAX_BODY_BYTES} bytes` }, 400),
	}),
	async (c) => {
		const body = await readFields(c);
		if (!body) return c.json({ error: `Send a JSON object or form fields, at most ${MAX_BODY_BYTES} bytes` }, 400);

		const trap = body[HONEYPOT_FIELD];
		if (trap !== undefined && trap !== null && trap !== "") {
			return c.json({ error: "Submission rejected" }, 400);
		}

		const parsed = submissionSchema.safeParse(body);
		if (!parsed.success) return c.json({ error: parsed.error.issues[0]!.message }, 400);
		const submission = parsed.data;

		await ensureSchema();

		// Check the narrow limits first and stop at the first one that blocks, so a flood from one
		// address only uses up that address's limit. The whole-form limit counts accepted submissions only.
		const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || c.req.header("x-real-ip")?.trim();
		if (ip) {
			const byIp = await allow(`ip:${hashKey(ip)}`, IP_LIMIT, IP_WINDOW_SECONDS);
			if (!byIp.ok) return tooMany(c, byIp.retryAfter);
		}
		const byEmail = await allow(`email:${hashKey(submission.email)}`, EMAIL_LIMIT, EMAIL_WINDOW_SECONDS);
		if (!byEmail.ok) return tooMany(c, byEmail.retryAfter);
		const form = await formCount(FORM_WINDOW_SECONDS);
		if (form.count >= FORM_LIMIT) return tooMany(c, form.retryAfter);

		const { rows } = await pool.query<{ id: string }>(
			`INSERT INTO form_submissions (email, name, message) VALUES ($1, $2, $3) RETURNING id`,
			[submission.email, submission.name, submission.message],
		);
		const id = rows[0]!.id;
		await allow("all", FORM_LIMIT, FORM_WINDOW_SECONDS);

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

app.all("/submit", (c) => c.json({ error: "Use POST" }, 405));

app.onError((error, c) => {
	console.error("[handle-form-submissions] failed:", error);
	return c.json({ error: "Form store unavailable" }, 503);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
