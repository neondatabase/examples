import { attachDatabasePool } from "@neon/functions";
import { Hono, type Context } from "hono";
import { createHash, createPublicKey, verify } from "node:crypto";
import { Pool } from "pg";
import { Resend } from "resend";

// The welcome email. Edit the subject and the text here.
const SUBJECT = "Welcome aboard";
const SITE_NAME = "our app";

const MAX_AGE_MS = 5 * 60 * 1000;
const KEY_REFRESH_MS = 30 * 1000;
// Managed Better Auth makes up to 3 attempts within 15 seconds, then stops. A claim older than
// this with no sent_at is treated as abandoned, so a later attempt can still send.
const STALE_CLAIM_SECONDS = 10;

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
			`CREATE TABLE IF NOT EXISTS welcome_emails (
				user_id text PRIMARY KEY,
				email text NOT NULL,
				created_at timestamptz NOT NULL DEFAULT now(),
				sent_at timestamptz,
				resend_id text
			);
			ALTER TABLE welcome_emails ADD COLUMN IF NOT EXISTS last_error text`,
		)
		.then(() => undefined)
		.catch((error) => {
			schema = undefined;
			throw error;
		});
	return schema;
}

type SigningKey = { kid: string; kty: string; crv?: string; x?: string };
type NeonAuthEvent = {
	event_id: string;
	event_type: string;
	user?: { id?: string; email?: string; name?: string | null };
};

let signingKeys: SigningKey[] = [];
let keysFetchedAt = 0;

class KeysUnavailable extends Error {}

async function fetchSigningKeys(jwksUrl: string): Promise<SigningKey[]> {
	try {
		const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(5_000) });
		const body = (await res.json()) as { keys?: SigningKey[] };
		if (res.ok && Array.isArray(body.keys)) return body.keys;
	} catch {}
	throw new KeysUnavailable("Could not fetch the Managed Better Auth signing keys");
}

async function publicKeyFor(kid: string, jwksUrl: string) {
	let jwk = signingKeys.find((key) => key.kid === kid);
	if (!jwk && Date.now() - keysFetchedAt > KEY_REFRESH_MS) {
		signingKeys = await fetchSigningKeys(jwksUrl);
		keysFetchedAt = Date.now();
		jwk = signingKeys.find((key) => key.kid === kid);
	}
	if (!jwk) throw new Error(`Signing key ${kid} not found`);
	return createPublicKey({ key: jwk, format: "jwk" });
}

// Checks the Ed25519 detached JWS that Managed Better Auth sends with each webhook.
// Neon Functions strip X-Neon-* headers, so the Neon-Better-Auth-* names are the ones that arrive.
async function verifyWebhook(
	rawBody: string,
	headers: Headers,
	jwksUrl: string,
): Promise<NeonAuthEvent> {
	const header = (name: string) =>
		headers.get(`neon-better-auth-${name}`) ?? headers.get(`x-neon-${name}`);
	const signature = header("signature");
	const kid = header("signature-kid");
	const timestamp = header("timestamp");
	if (!signature || !kid || !timestamp) throw new Error("Missing Neon signature headers");

	const age = Date.now() - Number(timestamp);
	if (!Number.isFinite(age) || Math.abs(age) > MAX_AGE_MS)
		throw new Error("Webhook timestamp too old");

	const [jwsHeader, emptyPayload, jwsSignature] = signature.split(".");
	if (emptyPayload !== "" || !jwsSignature) throw new Error("Expected a detached JWS signature");

	const payload = Buffer.from(
		`${timestamp}.${Buffer.from(rawBody).toString("base64url")}`,
	).toString("base64url");
	const valid = verify(
		null,
		Buffer.from(`${jwsHeader}.${payload}`),
		await publicKeyFor(kid, jwksUrl),
		Buffer.from(jwsSignature, "base64url"),
	);
	if (!valid) throw new Error("Invalid webhook signature");

	return JSON.parse(rawBody) as NeonAuthEvent;
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function welcomeEmail(name: string | null) {
	const greeting = name ? `Hi ${name},` : "Hi,";
	return {
		subject: SUBJECT,
		text: `${greeting}\n\nThanks for signing up to ${SITE_NAME}. We're glad you're here.`,
		html: `<p>${escapeHtml(greeting)}</p><p>Thanks for signing up to ${escapeHtml(SITE_NAME)}. We're glad you're here.</p>`,
	};
}

// The one place that talks to the email provider. Resend's SDK takes an idempotency key,
// so a retry that reaches Resend a second time cannot send a second copy.
async function sendWelcome(to: string, name: string | null, userId: string): Promise<string> {
	const apiKey = process.env.RESEND_API_KEY;
	const from = process.env.WELCOME_EMAIL_FROM;
	if (!apiKey || !from) throw new Error("Resend is not configured");

	const resend = new Resend(apiKey);
	const email = welcomeEmail(name);
	const idempotencyKey = `welcome-${createHash("sha256").update(userId).digest("hex")}`;
	const { data, error } = await resend.emails.send(
		{ from, to, subject: email.subject, html: email.html, text: email.text },
		{ idempotencyKey },
	);
	if (error || !data)
		throw new Error(`Resend rejected the email: ${error?.message ?? "no response"}`);
	return data.id;
}

async function handleUserCreated(c: Context, event: NeonAuthEvent) {
	const userId = event.user?.id;
	const email = event.user?.email;
	if (!userId || !email) return c.json({ error: "user.created has no user" }, 400);

	await ensureSchema();

	// Claim the user before sending. A replayed or concurrent delivery finds the row and sends nothing.
	// A claim that was never finished (the invocation stopped mid-send) can be taken over after
	// STALE_CLAIM_SECONDS. Resend's idempotency key stops a second copy if the first send did go out.
	const claimed = await pool.query(
		`INSERT INTO welcome_emails (user_id, email) VALUES ($1, $2)
		 ON CONFLICT (user_id) DO UPDATE SET created_at = now()
		 WHERE welcome_emails.sent_at IS NULL
		   AND welcome_emails.created_at < now() - make_interval(secs => $3)`,
		[userId, email, STALE_CLAIM_SECONDS],
	);
	if (claimed.rowCount === 0) {
		const { rows } = await pool.query<{ sent_at: Date | null }>(
			`SELECT sent_at FROM welcome_emails WHERE user_id = $1`,
			[userId],
		);
		if (rows[0]?.sent_at) return c.json({ sent: false, reason: "already sent" });
		// Another delivery is still sending, or its send failed. A 5xx makes Neon deliver the event again.
		return c.json({ error: "Welcome email is in progress" }, 503);
	}

	try {
		const resendId = await sendWelcome(email, event.user?.name?.trim() || null, userId);
		await pool.query(
			`UPDATE welcome_emails SET sent_at = now(), resend_id = $2, last_error = NULL WHERE user_id = $1`,
			[userId, resendId],
		);
		return c.json({ sent: true, resendId });
	} catch (error) {
		// Keep the row so unsent welcomes can be found later, and make the claim free for the next attempt.
		const message = error instanceof Error ? error.message : String(error);
		await pool.query(
			`UPDATE welcome_emails SET created_at = 'epoch', last_error = $2 WHERE user_id = $1 AND sent_at IS NULL`,
			[userId, message.slice(0, 500)],
		);
		console.error("[send-welcome-email] send failed:", error);
		return c.json({ error: "Welcome email failed to send" }, 502);
	}
}

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Send a welcome email with Resend",
		routes: ["POST /auth-webhook (Managed Better Auth user.created)"],
	}),
);

app.post("/auth-webhook", async (c) => {
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	if (!jwksUrl || !process.env.RESEND_API_KEY || !process.env.WELCOME_EMAIL_FROM) {
		return c.json({ error: "Enable Managed Better Auth and set RESEND_API_KEY and WELCOME_EMAIL_FROM" }, 503);
	}

	let event: NeonAuthEvent;
	try {
		event = await verifyWebhook(await c.req.text(), c.req.raw.headers, jwksUrl);
	} catch (error) {
		if (error instanceof KeysUnavailable) {
			console.error("[send-welcome-email] signing keys unavailable:", error);
			return c.json({ error: "Signing keys unavailable" }, 502);
		}
		// Keep the reason in the logs, not in the response to an unauthenticated caller.
		console.warn("[send-welcome-email] rejected webhook:", (error as Error).message);
		return c.json({ error: "Invalid webhook" }, 401);
	}

	try {
		if (event.event_type !== "user.created") return c.json({ ignored: event.event_type });
		return await handleUserCreated(c, event);
	} catch (error) {
		console.error("[send-welcome-email] failed:", error);
		return c.json({ error: "Welcome email store unavailable" }, 503);
	}
});

app.all("/auth-webhook", (c) => c.json({ error: "Use POST" }, 405));

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
