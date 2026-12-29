import { timingSafeEqual } from "node:crypto";
import GainflowClient, { GainflowApiError } from "gainflow-ai";

const NOT_CONFIGURED =
	"Set GAINFLOW_API_KEY, and GAINFLOW_FUNCTION_TOKEN to a random token of at least 32 characters, then run neon deploy";
const KEY_REJECTED =
	"Gainflow rejected GAINFLOW_API_KEY. Copy it again from app.gainflow.ai/api-keys, then run neon deploy";

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return Response.json({ error: "Use POST" }, { status: 405, headers: { allow: "POST" } });
		}

		const apiKey = process.env.GAINFLOW_API_KEY;
		const expectedToken = process.env.GAINFLOW_FUNCTION_TOKEN;
		if (!apiKey || !expectedToken || expectedToken.length < 32) {
			return Response.json({ error: NOT_CONFIGURED }, { status: 503 });
		}

		if (!isAuthorized(request, expectedToken)) {
			return Response.json({ error: "Unauthorized" }, { status: 401 });
		}

		const input = await readJsonObject(request);
		if (!input) {
			return Response.json({ error: "Expected a JSON object" }, { status: 400 });
		}

		const { url, maxAgeSec } = input;
		if (!isHttpUrl(url)) {
			return Response.json({ error: "Provide a public HTTP(S) URL" }, { status: 400 });
		}
		if (maxAgeSec !== undefined && !isMaxAge(maxAgeSec)) {
			return Response.json(
				{ error: "maxAgeSec must be a whole number from 0 to 604800" },
				{ status: 400 },
			);
		}

		try {
			const client = new GainflowClient({ apiKey, timeoutMs: 90_000 });
			const { data, meta } = await client.scrape({
				url,
				formats: ["markdown"],
				max_tokens: 20_000,
				max_age_sec: maxAgeSec,
			});
			// Gainflow answers 200 with an outcome when the site itself has no readable page.
			if ((meta.outcome && meta.outcome !== "ok") || !data.markdown) {
				return Response.json(
					{
						error: "Gainflow could not read this page",
						outcome: meta.outcome,
						request_id: meta.request_id,
					},
					{ status: 502 },
				);
			}
			return Response.json({
				url: data.final_url,
				title: data.title,
				markdown: data.markdown,
				isTruncated: meta.truncated ?? false,
				fetchedAt: meta.fetched_at,
				request_id: meta.request_id,
			});
		} catch (error) {
			return getErrorResponse(error);
		}
	},
};

function isHttpUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return false;
	const { protocol, username, password } = new URL(value);
	return (protocol === "http:" || protocol === "https:") && !username && !password;
}

function isMaxAge(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 604_800;
}

function isAuthorized(request: Request, expectedToken: string): boolean {
	const providedToken = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
	const expectedBytes = Buffer.from(expectedToken);
	const providedBytes = Buffer.from(providedToken);
	return (
		providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes)
	);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const body: unknown = await request.json();
		return isRecord(body) ? body : null;
	} catch {
		return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrorResponse(error: unknown): Response {
	if (!(error instanceof GainflowApiError)) {
		console.error("Gainflow request failed:", error instanceof Error ? error.message : error);
		return Response.json({ error: "Gainflow did not answer" }, { status: 502 });
	}
	if (error.status === 401) {
		return Response.json({ error: KEY_REJECTED, request_id: error.requestId }, { status: 502 });
	}
	return Response.json(
		{
			error: error.message,
			code: error.code,
			request_id: error.requestId,
			retry_after: error.retryAfterSec,
		},
		{
			status: error.status,
			headers: error.retryAfterSec ? { "retry-after": String(error.retryAfterSec) } : undefined,
		},
	);
}
