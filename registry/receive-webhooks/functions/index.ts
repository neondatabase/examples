import { zValidator } from "@hono/zod-validator";
import { attachDatabasePool, waitUntil } from "@neon/functions";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";

// Sender settings. These match GitHub. For another sender, change them here.
// Shopify, for example: "x-shopify-hmac-sha256", no prefix, base64.
const SIGNATURE_HEADER = "x-hub-signature-256"; // sha256=<hex HMAC-SHA256 of the raw body>
const SIGNATURE_PREFIX = "sha256=";
const SIGNATURE_ENCODING: "hex" | "base64" = "hex";
const DELIVERY_ID_HEADER = "x-github-delivery"; // same value on every retry of one delivery
const EVENT_TYPE_HEADER = "x-github-event";
const MAX_BODY_BYTES = 1_000_000;
const MAX_REPLAY_BODY_BYTES = 10_000;
const REPLAY_BATCH_SIZE = 50;
const REPLAY_HINT = 'Send {"deliveryId": "..."} or {"pending": true}';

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
			`CREATE TABLE IF NOT EXISTS webhook_events (
				delivery_id text PRIMARY KEY,
				event_type text,
				payload jsonb NOT NULL,
				received_at timestamptz NOT NULL DEFAULT now(),
				processed_at timestamptz,
				attempts integer NOT NULL DEFAULT 0,
				last_error text
			);
			ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS body_hash text;
			CREATE UNIQUE INDEX IF NOT EXISTS webhook_events_body_hash ON webhook_events (body_hash)`,
		)
		.then(() => undefined)
		.catch((error) => {
			schema = undefined;
			throw error;
		});
	return schema;
}

function isAuthorized(header: string | undefined, expected: string): boolean {
	if (!header?.startsWith("Bearer ")) return false;

	const provided = Buffer.from(header.slice("Bearer ".length));
	const secret = Buffer.from(expected);
	return provided.length === secret.length && timingSafeEqual(provided, secret);
}

// Checks the signature over the raw body, before anything is parsed or stored.
function signatureMatches(rawBody: string, header: string | undefined, secret: string): boolean {
	if (!header?.startsWith(SIGNATURE_PREFIX)) return false;

	const expected = Buffer.from(
		`${SIGNATURE_PREFIX}${createHmac("sha256", secret).update(rawBody).digest(SIGNATURE_ENCODING)}`,
	);
	const provided = Buffer.from(header);
	return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// Change this function to do something with each event. It runs after the
// 200 response is sent, and again through POST /replay if it throws.
// Log the event type, not the payload: payloads often hold personal data.
async function handleEvent(eventType: string | null, payload: unknown): Promise<void> {
	void payload;
	console.log(`[receive-webhooks] handled ${eventType ?? "event"}`);
}

// Returns false when no event has that delivery ID.
async function processEvent(deliveryId: string): Promise<boolean> {
	const { rows } = await pool.query<{ event_type: string | null; payload: unknown }>(
		`SELECT event_type, payload FROM webhook_events WHERE delivery_id = $1`,
		[deliveryId],
	);
	const row = rows[0];
	if (!row) return false;

	try {
		await handleEvent(row.event_type, row.payload);
		await pool.query(
			`UPDATE webhook_events
			 SET processed_at = now(), attempts = attempts + 1, last_error = NULL
			 WHERE delivery_id = $1`,
			[deliveryId],
		);
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await pool.query(
			`UPDATE webhook_events SET attempts = attempts + 1, last_error = $2 WHERE delivery_id = $1`,
			[deliveryId, message.slice(0, 1000)],
		);
		throw error;
	}
}

const replayBody = z.union([z.object({ deliveryId: z.string() }), z.object({ pending: z.literal(true) })]);

// Every route that touches the table creates it first.
const withSchema = async (_c: Context, next: () => Promise<void>) => {
	await ensureSchema();
	await next();
};

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Receive webhooks and store them in Postgres",
		routes: [
			"POST /webhook (signed by the sender)",
			'POST /replay (Authorization: Bearer <WEBHOOK_REPLAY_TOKEN>, body {"deliveryId"} or {"pending": true})',
		],
	}),
);

app.post(
	"/webhook",
	withSchema,
	async (c, next) => {
		if (!process.env.WEBHOOK_SECRET) return c.json({ error: "Webhook secret is not configured" }, 503);
		await next();
	},
	// The body cap counts bytes as they arrive, so a chunked upload without a length is stopped too.
	bodyLimit({
		maxSize: MAX_BODY_BYTES,
		onError: (c) => c.json({ error: `Body must be at most ${MAX_BODY_BYTES} bytes` }, 413),
	}),
	async (c) => {
		const rawBody = await c.req.text();

		// Check the signature before parsing or writing anything.
		if (!signatureMatches(rawBody, c.req.header(SIGNATURE_HEADER), process.env.WEBHOOK_SECRET ?? "")) {
			return c.json({ error: "Invalid signature" }, 401);
		}

		try {
			JSON.parse(rawBody);
		} catch {
			return c.json({ error: "Body must be JSON" }, 400);
		}

		// A replayed body with a new delivery ID is still a duplicate, so dedupe on both.
		const bodyHash = createHash("sha256").update(rawBody).digest("hex");
		const deliveryId = c.req.header(DELIVERY_ID_HEADER) ?? bodyHash;
		const eventType = c.req.header(EVENT_TYPE_HEADER) ?? null;

		const { rows } = await pool.query<{ delivery_id: string }>(
			`INSERT INTO webhook_events (delivery_id, event_type, payload, body_hash)
			 VALUES ($1, $2, $3::jsonb, $4)
			 ON CONFLICT DO NOTHING
			 RETURNING delivery_id`,
			[deliveryId, eventType, rawBody, bodyHash],
		);

		const inserted = rows.length > 0;
		if (inserted) {
			waitUntil(
				processEvent(deliveryId).catch((error) =>
					console.error("[receive-webhooks] processing failed:", error),
				),
			);
		}

		return c.json({ received: true, duplicate: !inserted });
	},
);

app.all("/webhook", (c) => c.json({ error: "Use POST" }, 405));

app.post(
	"/replay",
	withSchema,
	async (c, next) => {
		const token = process.env.WEBHOOK_REPLAY_TOKEN;
		if (!token || token.length < 32) return c.json({ error: "Replay is not configured" }, 503);
		if (!isAuthorized(c.req.header("authorization"), token)) return c.json({ error: "Unauthorized" }, 401);
		await next();
	},
	bodyLimit({
		maxSize: MAX_REPLAY_BODY_BYTES,
		onError: (c) => c.json({ error: `Body must be at most ${MAX_REPLAY_BODY_BYTES} bytes` }, 413),
	}),
	zValidator("json", replayBody, (result, c) => {
		if (!result.success) return c.json({ error: REPLAY_HINT }, 400);
	}),
	async (c) => {
		const body = c.req.valid("json");

		let deliveryIds: string[];
		if ("deliveryId" in body) {
			deliveryIds = [body.deliveryId];
			const { rowCount } = await pool.query(`SELECT 1 FROM webhook_events WHERE delivery_id = $1`, [
				body.deliveryId,
			]);
			if (!rowCount) return c.json({ error: "No stored event has that deliveryId" }, 404);
		} else {
			const { rows } = await pool.query<{ delivery_id: string }>(
				`SELECT delivery_id FROM webhook_events
				 WHERE processed_at IS NULL
				 ORDER BY received_at
				 LIMIT $1`,
				[REPLAY_BATCH_SIZE],
			);
			deliveryIds = rows.map((row) => row.delivery_id);
		}

		const results: {
			deliveryId: string;
			status: "processed" | "failed" | "not_found";
			error?: string;
		}[] = [];
		for (const deliveryId of deliveryIds) {
			try {
				const found = await processEvent(deliveryId);
				results.push({ deliveryId, status: found ? "processed" : "not_found" });
			} catch (error) {
				results.push({
					deliveryId,
					status: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return c.json({ replayed: results.length, results });
	},
);

app.all("/replay", (c) => c.json({ error: "Use POST" }, 405));

// A body that isn't valid JSON reaches zValidator as an HTTPException, so give it the replay message.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: REPLAY_HINT }, 400);
	console.error("[receive-webhooks] failed:", error);
	return c.json({ error: "Webhook store unavailable" }, 503);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
