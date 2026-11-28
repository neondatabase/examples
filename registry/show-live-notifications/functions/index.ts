import { timingSafeEqual } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { attachDatabasePool } from "@neon/functions";
import { createRealtime, rawSql } from "@neon/realtime/server";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Pool } from "pg";
import { z } from "zod";

const MIN_TOKEN_LENGTH = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TITLE = 200;
const MAX_BODY = 2_000;

const ROUTES = {
	"GET /": "This route index.",
	"POST /notify": "Backend only. Takes { userId, title, body } and inserts an unread notification.",
	"POST /subscribe": "Signed-in user only. Returns a sealed live query for the caller's unread notifications.",
	"POST /mark-read": "Signed-in user only. Takes { id } and marks one of the caller's notifications as read.",
};

const UNREAD_SQL = `SELECT id, user_id, title, body, created_at, read_at
FROM notifications
WHERE user_id = $1 AND read_at IS NULL
ORDER BY created_at DESC
LIMIT 50`;

const NOT_OBJECT = "Send a JSON object body";

// A field problem gets its own message. A body that isn't an object fails on the root path, so it gets the general one.
function badBody(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }, c: Context<any, any, any>, general: string) {
	const issue = error.issues[0];
	return c.json({ error: issue && issue.path.length > 0 ? issue.message : general }, 400);
}

const NotifyBody = z.object({
	userId: z.string({ error: "userId must be the Better Auth user id" }).regex(USER_ID, "userId must be the Better Auth user id"),
	title: z
		.string({ error: `title must be 1 to ${MAX_TITLE} characters` })
		.trim()
		.min(1, `title must be 1 to ${MAX_TITLE} characters`)
		.max(MAX_TITLE, `title must be 1 to ${MAX_TITLE} characters`),
	body: z
		.string({ error: "body must be a string" })
		.trim()
		.max(MAX_BODY, `body must be at most ${MAX_BODY} characters`)
		.default(""),
});

const MarkReadBody = z.object({
	id: z.string({ error: "Send a JSON body with the notification id" }).regex(UUID, "Send a JSON body with the notification id"),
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
			CREATE TABLE IF NOT EXISTS notifications (
				id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
				user_id text NOT NULL,
				title text NOT NULL,
				body text NOT NULL DEFAULT '',
				created_at timestamptz NOT NULL DEFAULT now(),
				read_at timestamptz
			);
			CREATE INDEX IF NOT EXISTS notifications_unread_idx
				ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;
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

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

// Verifies the Managed Better Auth JWT and stores the user id. Routes that need a signed-in user use it.
const requireUser: MiddlewareHandler<{ Variables: { userId: string } }> = async (c, next) => {
	const authUrl = process.env.NEON_AUTH_BASE_URL;
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	if (!authUrl || !jwksUrl) throw new Error("Managed Better Auth is not enabled on this branch");

	const token = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
	const unauthorized = () => c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	if (!token) return unauthorized();

	jwks ??= createRemoteJWKSet(new URL(jwksUrl));
	const issuer = new URL(authUrl).origin;
	let userId: string | null = null;
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer, audience: issuer, algorithms: ["EdDSA"] });
		userId = typeof payload.sub === "string" && USER_ID.test(payload.sub) ? payload.sub : null;
	} catch {
		userId = null;
	}
	if (!userId) return unauthorized();
	c.set("userId", userId);
	await next();
};

// Backend callers send the shared token. Neon Function URLs are public, so every write needs it.
const requireSharedToken: MiddlewareHandler = async (c, next) => {
	const expected = process.env.NOTIFY_FUNCTION_TOKEN ?? "";
	if (expected.length < MIN_TOKEN_LENGTH) {
		return c.json({ error: "Set NOTIFY_FUNCTION_TOKEN to a random value of at least 32 characters, then redeploy" }, 503);
	}
	const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	const secret = Buffer.from(expected);
	if (provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
		return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	}
	await next();
};

const app = new Hono<{ Variables: { userId: string } }>({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Live notifications with Neon Realtime",
		table: "notifications",
		realtimeConfigured: (process.env.NEON_REALTIME_SECRET ?? "").length > 0,
		routes: ROUTES,
	}),
);

app.post(
	"/notify",
	requireSharedToken,
	zValidator("json", NotifyBody, (result, c) => {
		if (!result.success) return badBody(result.error, c, NOT_OBJECT);
	}),
	async (c) => {
		const { userId, title, body } = c.req.valid("json");
		await ensureTable();
		const { rows } = await getPool().query<{ id: string; txid: string }>(
			`INSERT INTO notifications (user_id, title, body)
			 VALUES ($1, $2, $3)
			 RETURNING id, pg_current_xact_id()::text AS txid`,
			[userId, title, body],
		);
		return c.json({ id: rows[0]!.id, txid: rows[0]!.txid }, 201);
	},
);

app.post("/subscribe", requireUser, async (c) => {
	await ensureTable();
	const sealed = await getRealtime().seal({ query: rawSql(UNREAD_SQL, [c.get("userId")]) });
	return c.json(sealed);
});

app.post(
	"/mark-read",
	requireUser,
	zValidator("json", MarkReadBody, (result, c) => {
		if (!result.success) return badBody(result.error, c, "Send a JSON body with the notification id");
	}),
	async (c) => {
		const { id } = c.req.valid("json");
		await ensureTable();
		// Only the owner's unread row changes. Realtime then drops it from the sealed query's result.
		const { rows } = await getPool().query<{ txid: string }>(
			`UPDATE notifications SET read_at = now()
			 WHERE id = $1 AND user_id = $2 AND read_at IS NULL
			 RETURNING pg_current_xact_id()::text AS txid`,
			[id, c.get("userId")],
		);
		if (rows.length === 0) return c.json({ error: "No unread notification with that id" }, 404);
		return c.json({ id, txid: rows[0]!.txid });
	},
);

// Known paths with the wrong method get 405 and an Allow header, as before.
app.all("/", (c) => c.body(null, 405, { Allow: "GET" }));
for (const path of ["/notify", "/subscribe", "/mark-read"]) {
	app.all(path, (c) => c.body(null, 405, { Allow: "POST" }));
}

app.notFound((c) => c.json({ error: "Not found", routes: ROUTES }, 404));

// Malformed JSON reaches here as an HTTPException. Everything else is a server error.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: NOT_OBJECT }, 400);
	console.error("[show-live-notifications] request failed:", error);
	return c.json({ error: "Could not complete the request" }, 502);
});

export default app;
