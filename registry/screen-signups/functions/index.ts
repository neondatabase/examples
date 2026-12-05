import { Hono } from "hono";
import { createPublicKey, verify } from "node:crypto";

// The rule set. Edit these two lists to change who can sign up.
// Leave ALLOWED_DOMAINS empty to allow any domain that is not blocked.
// A domain in either list also matches its subdomains.
const ALLOWED_DOMAINS: string[] = [];

// A short built-in list of disposable providers. Swap in a maintained list for broader coverage.
const BLOCKED_DOMAINS: string[] = [
	"10minutemail.com",
	"guerrillamail.com",
	"mailinator.com",
	"sharklasers.com",
	"tempmail.com",
	"throwawaymail.com",
	"trashmail.com",
	"yopmail.com",
];

const MAX_AGE_MS = 5 * 60 * 1000;
const KEY_REFRESH_MS = 30 * 1000;

type SigningKey = { kid: string; kty: string; crv?: string; x?: string };
type NeonAuthEvent = {
	event_id: string;
	event_type: string;
	user?: { email?: string };
};
type Decision = { allowed: true } | { allowed: false; error_message: string; error_code: string };

let signingKeys: SigningKey[] = [];
let keysFetchedAt = 0;

class KeysUnavailable extends Error {}

// Matches the domain itself or any subdomain of it.
function matchesDomain(domain: string, list: string[]): boolean {
	return list.some((item) => domain === item || domain.endsWith(`.${item}`));
}

function decide(email: string | undefined): Decision {
	const domain = email?.split("@").pop()?.trim().toLowerCase();
	if (!email || !domain || !email.includes("@") || !domain.includes(".")) {
		return {
			allowed: false,
			error_message: "Enter a valid email address.",
			error_code: "INVALID_EMAIL",
		};
	}

	if (ALLOWED_DOMAINS.length > 0 && !matchesDomain(domain, ALLOWED_DOMAINS)) {
		return {
			allowed: false,
			error_message: `Sign-ups are limited to ${ALLOWED_DOMAINS.join(", ")} email addresses.`,
			error_code: "DOMAIN_NOT_ALLOWED",
		};
	}

	if (matchesDomain(domain, BLOCKED_DOMAINS)) {
		return {
			allowed: false,
			error_message:
				"Sign-ups from this email provider are not allowed. Use another email address.",
			error_code: "DOMAIN_BLOCKED",
		};
	}

	return { allowed: true };
}

async function fetchSigningKeys(jwksUrl: string): Promise<SigningKey[]> {
	try {
		const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(4_000) });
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

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Screen sign-ups by email domain",
		routes: ["POST /before-create (Managed Better Auth user.before_create)"],
	}),
);

app.post("/before-create", async (c) => {
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	if (!jwksUrl) return c.json({ error: "Enable Managed Better Auth on this branch" }, 503);

	let event: NeonAuthEvent;
	try {
		event = await verifyWebhook(await c.req.text(), c.req.raw.headers, jwksUrl);
	} catch (error) {
		// Any failure here rejects the sign-up, which is the safe default for a blocking webhook.
		// Keep the reason in the logs, not in the response to an unauthenticated caller.
		console.warn("[screen-signups] rejected webhook:", (error as Error).message);
		return error instanceof KeysUnavailable
			? c.json({ error: "Signing keys unavailable" }, 502)
			: c.json({ error: "Invalid webhook" }, 401);
	}

	if (event.event_type !== "user.before_create") return c.json({ ignored: event.event_type });

	return c.json(decide(event.user?.email));
});

app.all("/before-create", (c) => c.json({ error: "Use POST" }, 405));

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
