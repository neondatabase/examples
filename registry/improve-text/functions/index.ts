import { zValidator } from "@hono/zod-validator";
import { neon } from "@neon/ai-sdk-provider";
import { attachDatabasePool } from "@neon/functions";
import { streamText } from "ai";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Pool } from "pg";
import { z } from "zod";

// Change the model here. Any chat model in the AI Gateway catalog works.
const MODEL = "gpt-5-mini";

// Spending limits. Anyone who can sign up can call these routes, so each user gets a daily
// request budget, and each reply has a token cap.
const DAILY_REQUESTS_PER_USER = 50;
const MAX_OUTPUT_TOKENS = 4_000;

// Edit the prompts here. Each route sends its system prompt and the caller's text.
const TONES = ["neutral", "formal", "friendly", "confident", "casual"] as const;

const PROMPTS = {
	rewrite: (o: { tone: string }) =>
		`Rewrite the user's text in a ${o.tone} tone. Keep the meaning, facts, names, and numbers. Return only the rewritten text.`,
	proofread: () =>
		"Correct spelling, grammar, punctuation, and typos in the user's text. Change as little as possible and keep the author's voice. Return only the corrected text.",
	shorten: () =>
		"Make the user's text shorter while keeping every key point. Remove repetition and filler. Return only the shortened text.",
	simplify: () =>
		"Rewrite the user's text in plain language for a general reader. Use short sentences, common words, and active voice. Keep the meaning. Return only the rewritten text.",
	translate: (o: { language: string }) =>
		`Translate the user's text into the language named "${o.language}". If that is not the name of a language, reply only with "Unknown language". Keep the formatting, names, and code unchanged. Return only the translation.`,
	summarize: () => "Summarize the user's text in a few sentences for a busy reader. Return only the summary.",
} as const;

type Action = keyof typeof PROMPTS;

const text = z.string({ error: "text must be a string" }).trim().min(1, "text must not be empty").max(20_000, "text must be at most 20000 characters");
// Letters, spaces, hyphens, apostrophes, and parentheses, as in "Brazilian Portuguese" or "Chinese (Traditional)".
const language = z
	.string({ error: "language must be 1-40 characters" })
	.trim()
	.min(1, "language must be 1-40 characters")
	.max(40, "language must be 1-40 characters")
	.regex(/^[\p{L}][\p{L} ()'-]*$/u, "language must be a language name, such as Spanish or Brazilian Portuguese");

const BODIES: Record<Action, z.ZodType<{ text: string; tone?: string; language?: string }>> = {
	rewrite: z.object({ text, tone: z.enum(TONES, { error: `tone must be one of: ${TONES.join(", ")}` }).default("neutral") }),
	proofread: z.object({ text }),
	shorten: z.object({ text }),
	simplify: z.object({ text }),
	translate: z.object({ text, language }),
	summarize: z.object({ text }),
};

const pool = new Pool({
	// pg warns about sslmode=require on every connection; verify-full is what it does anyway.
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let usageTable: Promise<unknown> | undefined;
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

// Verifies the Managed Better Auth JWT and returns the user id, or null.
async function verifyUser(authorization: string | undefined): Promise<string | null> {
	const base = process.env.NEON_AUTH_BASE_URL;
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
	if (!base || !jwksUrl || !token) return null;
	jwks ??= createRemoteJWKSet(new URL(jwksUrl));
	const issuer = new URL(base).origin;
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer, audience: issuer, algorithms: ["EdDSA"] });
		return payload.sub ?? null;
	} catch {
		return null;
	}
}

// Counts one request against the caller's daily budget. Returns false once it's used up.
async function useDailyBudget(userId: string): Promise<boolean> {
	usageTable ??= pool
		.query(
			`CREATE TABLE IF NOT EXISTS ai_usage (
				user_id text NOT NULL,
				day date NOT NULL DEFAULT current_date,
				requests integer NOT NULL,
				PRIMARY KEY (user_id, day)
			)`,
		)
		.catch((error) => {
			usageTable = undefined;
			throw error;
		});
	await usageTable;
	const { rows } = await pool.query<{ requests: number }>(
		`INSERT INTO ai_usage (user_id, day, requests) VALUES ($1, current_date, 1)
		 ON CONFLICT (user_id, day) DO UPDATE SET requests = ai_usage.requests + 1
		 RETURNING requests`,
		[userId],
	);
	return rows[0]!.requests <= DAILY_REQUESTS_PER_USER;
}

function secondsUntilUtcMidnight(): number {
	const now = new Date();
	return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
}

const app = new Hono<{ Variables: { userId: string } }>({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Rewrite, proofread, and translate text with AI",
		model: MODEL,
		tones: TONES,
		routes: Object.keys(PROMPTS).map((action) => `POST /${action}`),
	}),
);

for (const action of Object.keys(PROMPTS) as Action[]) {
	app.post(
		`/${action}`,
		// Every action spends AI Gateway credits, so every action needs a signed-in caller.
		async (c, next) => {
			const userId = await verifyUser(c.req.header("authorization"));
			if (!userId) return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
			c.set("userId", userId);
			await next();
		},
		bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: "Send a JSON object body with text" }, 400) }),
		zValidator("json", BODIES[action], (result, c) => {
			if (!result.success) {
				const issue = result.error.issues[0];
				// A problem with the body as a whole (not an object) gets the general message.
				const message = issue && issue.path.length > 0 ? issue.message : "Send a JSON object body with text";
				return c.json({ error: message }, 400);
			}
		}),
		async (c) => {
			if (!process.env.NEON_AI_GATEWAY_BASE_URL || !process.env.NEON_AI_GATEWAY_TOKEN) {
				return c.json({ error: "AI Gateway is not enabled. Run `neon config add ai-gateway`, then `neon deploy --env .env.local`." }, 503);
			}
			try {
				if (!(await useDailyBudget(c.get("userId")))) {
					return c.json({ error: `Daily limit of ${DAILY_REQUESTS_PER_USER} requests reached. Try again tomorrow.` }, 429, {
						"retry-after": String(secondsUntilUtcMidnight()),
					});
				}
			} catch (error) {
				console.error("[improve-text] usage check failed:", error);
				return c.json({ error: "Usage store unavailable" }, 503);
			}

			const body = c.req.valid("json") as { text: string; tone?: string; language?: string };
			const result = streamText({
				model: neon(MODEL),
				system: PROMPTS[action]({ tone: body.tone ?? "neutral", language: body.language ?? "" }),
				prompt: body.text,
				maxOutputTokens: MAX_OUTPUT_TOKENS,
				onError: ({ error }) => console.error("[improve-text] stream failed:", error),
			});
			return result.toTextStreamResponse({ headers: { "cache-control": "no-store" } });
		},
	);
}

// Malformed JSON and other request errors get the same JSON error shape as everything else.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: "Send a JSON object body with text" }, 400);
	console.error("[improve-text] request failed:", error);
	return c.json({ error: "Request failed" }, 500);
});

app.all("/:action", (c) =>
	(c.req.param("action") as string) in PROMPTS ? c.body(null, 405, { Allow: "POST" }) : c.json({ error: "Not found" }, 404),
);

export default app;
