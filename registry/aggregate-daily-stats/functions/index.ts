import { timingSafeEqual } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { attachDatabasePool } from "@neon/functions";
import { parseTrigger } from "@neon/functions/hono";
import { type Context, type MiddlewareHandler, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Pool } from "pg";
import { z } from "zod";

// The rollup reads orders(created_at timestamptz, total_cents integer). Change the query if
// your table or columns differ. Each run recomputes the whole day and overwrites its row, so
// running it again for the same day leaves one correct row.
const ROLLUP_SQL = `
	insert into daily_stats (day, orders, revenue_cents, updated_at)
	select $1::date, count(*)::int, coalesce(sum(total_cents), 0)::bigint, now()
	from orders
	where created_at >= $2::timestamptz and created_at < $3::timestamptz
	on conflict (day) do update set
		orders = excluded.orders,
		revenue_cents = excluded.revenue_cents,
		updated_at = excluded.updated_at
`;

const CREATE_TABLE_SQL = `
	create table if not exists daily_stats (
		day date primary key,
		orders integer not null,
		revenue_cents bigint not null,
		updated_at timestamptz not null
	)
`;

const MIN_TOKEN_LENGTH = 32;
const MAX_STATS_DAYS = 366;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Postgres has no year 0, and it can't parse the "+010000-..." string that toISOString writes for
// the end of 9999-12-31.
const FIRST_DAY = "0001-01-01";
const LAST_DAY = "9999-12-30";

const DAY_ERROR = "Send a date as YYYY-MM-DD, for example 2026-01-31";
const ROLLUP_BODY_ERROR = 'Send an empty body, or {"date": "YYYY-MM-DD"}';
const RANGE_ERROR = "Pass from and to as YYYY-MM-DD, for example ?from=2026-01-01&to=2026-01-31";

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

function isUtcDay(value: string): boolean {
	if (!DAY_PATTERN.test(value) || value < FIRST_DAY || value > LAST_DAY) return false;
	const time = Date.parse(`${value}T00:00:00Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dayField(message: string) {
	return z.string({ error: message }).refine(isUtcDay, message);
}

function previousDayOf(scheduledAt: Date): string {
	return new Date(scheduledAt.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function createTable(): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query("select pg_advisory_xact_lock(hashtext('aggregate-daily-stats:schema'))");
		await client.query(CREATE_TABLE_SQL);
		await client.query("commit");
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

let tableReady: Promise<void> | undefined;

function ensureTable(): Promise<void> {
	tableReady ??= createTable().catch((error) => {
		tableReady = undefined;
		throw error;
	});
	return tableReady;
}

async function rollupDay(day: string): Promise<{ day: string; orders: number; revenue_cents: number }> {
	const start = new Date(`${day}T00:00:00Z`);
	const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

	await ensureTable();
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query(ROLLUP_SQL, [day, start.toISOString(), end.toISOString()]);
		const { rows } = await client.query(
			"select to_char(day, 'YYYY-MM-DD') as day, orders, revenue_cents from daily_stats where day = $1::date",
			[day],
		);
		await client.query("commit");

		const row = rows[0];
		return { day: row.day, orders: Number(row.orders), revenue_cents: Number(row.revenue_cents) };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

function checkToken(c: Context): Response | null {
	const expected = process.env.STATS_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json(
			{
				error: `Set STATS_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, for example from openssl rand -hex 32, then redeploy`,
			},
			503,
		);
	}

	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length === secret.length && timingSafeEqual(provided, secret)) return null;

	return c.json({ error: "Send Authorization: Bearer <STATS_FUNCTION_TOKEN>" }, 401, {
		"www-authenticate": "Bearer",
	});
}

const requireToken: MiddlewareHandler = async (c, next) => {
	const denied = checkToken(c);
	if (denied) return denied;
	await next();
};

const RollupBody = z.strictObject({ date: dayField(DAY_ERROR).optional() });

const StatsQuery = z.object({ from: dayField(RANGE_ERROR), to: dayField(RANGE_ERROR) });

const app = new Hono({
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Roll up daily stats in Postgres",
		table: "daily_stats",
		routes: [
			"POST /rollup   recompute one UTC day (schedule trigger, or Bearer token with an optional date)",
			"GET /stats     return daily rows for from and to (Bearer token)",
		],
	}),
);
app.all("/", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

// Neon strips X-Neon-* headers from public requests, so only a trigger delivery carries this header.
app.post("/rollup", async (c) => {
	if (c.req.header("x-neon-trigger-invocation-id") !== undefined) {
		const invocation = await parseTrigger(c);
		const scheduledAt = z.coerce.date().safeParse(invocation.data.scheduledAt);
		if (!scheduledAt.success) return c.json({ error: "Invalid trigger payload" }, 400);
		return c.json({ ok: true, ...(await rollupDay(previousDayOf(scheduledAt.data))) });
	}

	const denied = checkToken(c);
	if (denied) return denied;

	const raw = (await c.req.text()).trim();
	let json: unknown = {};
	if (raw) {
		try {
			json = JSON.parse(raw);
		} catch {
			return c.json({ error: ROLLUP_BODY_ERROR }, 400);
		}
	}
	const body = RollupBody.safeParse(json);
	if (!body.success) {
		const wholeBody = body.error.issues.some((issue) => issue.path.length === 0);
		return c.json({ error: wholeBody ? ROLLUP_BODY_ERROR : DAY_ERROR }, 400);
	}

	const day = body.data.date ?? previousDayOf(new Date());
	return c.json({ ok: true, ...(await rollupDay(day)) });
});
app.all("/rollup", (c) => c.json({ error: "Use POST" }, 405, { allow: "POST" }));

app.get(
	"/stats",
	requireToken,
	zValidator("query", StatsQuery, (result, c) => {
		if (!result.success) return c.json({ error: RANGE_ERROR }, 400);
	}),
	async (c) => {
		const { from, to } = c.req.valid("query");
		const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
		if (days < 0 || days >= MAX_STATS_DAYS) {
			return c.json(
				{ error: `Ask for a range of 0 to ${MAX_STATS_DAYS - 1} days, with from on or before to` },
				400,
			);
		}

		await ensureTable();
		const { rows } = await pool.query(
			`select to_char(day, 'YYYY-MM-DD') as day, orders, revenue_cents
			 from daily_stats
			 where day between $1::date and $2::date
			 order by day`,
			[from, to],
		);

		return c.json({
			from,
			to,
			days: rows.map((row) => ({
				day: row.day,
				orders: Number(row.orders),
				revenue_cents: Number(row.revenue_cents),
			})),
		});
	},
);
app.all("/stats", (c) => c.json({ error: "Use GET" }, 405, { allow: "GET" }));

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.onError((error, c) => {
	if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
	console.error("[aggregate-daily-stats] failed:", error);
	return c.json({ error: "Stats are unavailable" }, 503);
});

export default app;
