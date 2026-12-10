import { timingSafeEqual } from "node:crypto";
import { attachDatabasePool } from "@neon/functions";
import { parseTrigger } from "@neon/functions/hono";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Pool } from "pg";
import { z } from "zod";

// Edit these two values and the SECTIONS list to match your app.
const REPORT_TITLE = "Daily report";
const WINDOW_HOURS = 24;

// Each section is one read-only query over the report window. $1 is the window start and
// $2 is the window end, both timestamptz. The query must return one row. Every column becomes
// a figure in the report, so name the columns the way you want them to read.
const SECTIONS: { id: string; title: string; sql: string }[] = [
	{
		id: "signups",
		title: "Signups",
		sql: "select count(*)::int as new_users from signups where created_at >= $1 and created_at < $2",
	},
	{
		id: "orders",
		title: "Orders",
		sql: "select count(*)::int as orders, coalesce(sum(total_cents), 0)::bigint as revenue_cents from orders where created_at >= $1 and created_at < $2",
	},
	{
		id: "errors",
		title: "Errors",
		sql: "select count(*)::int as errors from app_errors where created_at >= $1 and created_at < $2",
	},
];

const STATEMENT_TIMEOUT = "15s";
const DELIVERY_TIMEOUT_MS = 10_000;
const MIN_TOKEN_LENGTH = 32;

type Window = { start: Date; end: Date };
type SectionResult = { id: string; title: string; metrics: Record<string, number> };

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

function windowEndingAt(end: Date): Window {
	return { start: new Date(end.getTime() - WINDOW_HOURS * 60 * 60 * 1000), end };
}

async function runSection(section: (typeof SECTIONS)[number], window: Window): Promise<SectionResult> {
	const client = await pool.connect();
	let committed = false;
	try {
		await client.query("begin read only");
		await client.query(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`);
		const { rows, fields } = await client.query(section.sql, [
			window.start.toISOString(),
			window.end.toISOString(),
		]);
		await client.query("commit");
		committed = true;

		if (rows.length !== 1) {
			throw new Error(`${section.id} must return exactly one row, got ${rows.length}`);
		}

		const metrics: Record<string, number> = {};
		for (const field of fields) {
			const value = Number(rows[0]![field.name]);
			if (!Number.isFinite(value)) {
				throw new Error(`${section.id}.${field.name} must be a number`);
			}
			metrics[field.name] = value;
		}
		return { id: section.id, title: section.title, metrics };
	} catch (error) {
		if (!committed) await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

async function runReport(window: Window): Promise<SectionResult[]> {
	const results: SectionResult[] = [];
	for (const section of SECTIONS) {
		results.push(await runSection(section, window));
	}
	return results;
}

function formatReport(window: Window, results: SectionResult[]): string {
	const lines = results.map((result) => {
		const figures = Object.entries(result.metrics)
			.map(([name, value]) => `${name.replace(/_/g, " ")} ${value}`)
			.join(", ");
		return `${result.title}: ${figures}`;
	});
	const branch = process.env.NEON_BRANCH;
	const heading = `${branch ? `[${branch}] ` : ""}${REPORT_TITLE}, ${window.start.toISOString()} to ${window.end.toISOString()}`;
	return [heading, ...lines].join("\n");
}

function configuredChannels(): string[] {
	const channels: string[] = [];
	if (process.env.SLACK_WEBHOOK_URL) channels.push("slack");
	if (process.env.RESEND_API_KEY && process.env.REPORT_EMAIL_TO) channels.push("email");
	return channels;
}

function slackWebhookUrl(): string {
	const raw = process.env.SLACK_WEBHOOK_URL ?? "";
	try {
		if (new URL(raw).protocol === "https:") return raw;
	} catch {}
	throw new Error("SLACK_WEBHOOK_URL must be an https URL");
}

async function sendToSlack(text: string): Promise<void> {
	const response = await fetch(slackWebhookUrl(), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
		signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
	});
	if (response.ok) return;

	const detail = (await response.text().catch(() => "")).slice(0, 200);
	throw new Error(`Slack returned ${response.status}${detail ? `: ${detail}` : ""}`);
}

async function sendToEmail(subject: string, text: string, idempotencyKey: string): Promise<void> {
	const from = process.env.REPORT_FROM_EMAIL;
	if (!from) throw new Error("REPORT_FROM_EMAIL is required to send email");

	const to = (process.env.REPORT_EMAIL_TO ?? "")
		.split(",")
		.map((address) => address.trim())
		.filter(Boolean);
	const response = await fetch("https://api.resend.com/emails", {
		method: "POST",
		headers: {
			authorization: `Bearer ${process.env.RESEND_API_KEY ?? ""}`,
			"content-type": "application/json",
			"idempotency-key": idempotencyKey,
		},
		body: JSON.stringify({ from, to, subject, text }),
		signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
	});
	if (response.ok) return;

	const detail = (await response.text().catch(() => "")).slice(0, 200);
	throw new Error(`Resend returned ${response.status}${detail ? `: ${detail}` : ""}`);
}

function checkToken(c: Context): Response | null {
	const expected = process.env.REPORT_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json(
			{
				error: `Set REPORT_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, for example from openssl rand -hex 32, then redeploy`,
			},
			503,
		);
	}

	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length === secret.length && timingSafeEqual(provided, secret)) return null;

	return c.json(
		{ error: "Send Authorization: Bearer <REPORT_FUNCTION_TOKEN>" },
		401,
		{ "www-authenticate": "Bearer" },
	);
}

const app = new Hono({
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Send a daily database report",
		sections: SECTIONS.map(({ id, title }) => ({ id, title })),
		channels: configuredChannels(),
		routes: [
			"POST /send     run the report and deliver it (schedule trigger only)",
			"GET /preview   return the same figures as JSON (Authorization: Bearer REPORT_FUNCTION_TOKEN)",
		],
	}),
);
app.all("/", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.post("/send", async (c) => {
	const invocation = await parseTrigger(c);

	const channels = configuredChannels();
	if (channels.length === 0) {
		return c.json({ error: "Set SLACK_WEBHOOK_URL, or RESEND_API_KEY and REPORT_EMAIL_TO, then redeploy" }, 503);
	}

	const scheduledAt = z.coerce.date().safeParse(invocation.data.scheduledAt);
	if (!scheduledAt.success) return c.json({ error: "Invalid trigger payload" }, 400);
	const window = windowEndingAt(scheduledAt.data);
	const results = await runReport(window);
	const text = formatReport(window, results);

	const sent: string[] = [];
	if (channels.includes("email")) {
		await sendToEmail(
			`${REPORT_TITLE}: ${window.end.toISOString().slice(0, 10)}`,
			text,
			`${invocation.invocationId}-email`,
		);
		sent.push("email");
	}
	if (channels.includes("slack")) {
		await sendToSlack(text);
		sent.push("slack");
	}

	return c.json({
		ok: true,
		window: { start: window.start.toISOString(), end: window.end.toISOString() },
		sent,
		sections: results,
	});
});
app.all("/send", (c) => c.json({ error: "Use POST" }, 405, { allow: "POST" }));

app.get("/preview", async (c) => {
	const denied = checkToken(c);
	if (denied) return denied;

	const window = windowEndingAt(new Date());
	return c.json({
		window: { start: window.start.toISOString(), end: window.end.toISOString() },
		sections: await runReport(window),
	});
});
app.all("/preview", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((error, c) => {
	if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
	console.error("[send-daily-report] failed:", error);
	return c.json({ error: "The report could not be generated or delivered" }, 502);
});

export default app;
