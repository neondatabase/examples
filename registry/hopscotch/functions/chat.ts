import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const HOPSCOTCH_API = "https://api.hopscotchlabs.ai/v1";
const MAX_BODY_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 90_000;

const Config = z.object({
	apiKey: z.string().trim().min(1),
	expectedToken: z.string().min(32),
});

const ChatMessage = z.object({
	role: z.enum(["system", "user", "assistant", "tool"]),
	content: z.string().min(1).max(400_000),
	name: z.string().trim().min(1).max(128).optional(),
	tool_call_id: z.string().trim().min(1).max(128).optional(),
});

// Hopscotch model ids are pinned as provider/model, split on the first slash.
const ChatRequest = z.object({
	model: z
		.string()
		.regex(/^[a-z0-9][a-z0-9.-]*\/\S+$/, "Use a pinned provider/model id such as z-ai/glm-5.3")
		.default("z-ai/glm-5.3"),
	messages: z.array(ChatMessage).min(1).max(200),
	temperature: z.number().min(0).max(2).optional(),
	top_p: z.number().min(0).max(1).optional(),
	max_tokens: z.number().int().min(1).max(131_072).optional(),
});

const Usage = z.object({
	prompt_tokens: z.number().optional(),
	completion_tokens: z.number().optional(),
	total_tokens: z.number().optional(),
});

const ChatResponse = z.object({
	id: z.string(),
	model: z.string(),
	choices: z
		.array(
			z.object({
				index: z.number().optional(),
				finish_reason: z.string().nullable().optional(),
				message: z.object({
					role: z.string().optional(),
					content: z.string().nullable().optional(),
					reasoning_content: z.string().nullable().optional(),
				}),
			}),
		)
		.min(1),
	usage: Usage.optional(),
});

const HopscotchError = z.object({
	error: z.object({
		message: z.string().optional(),
		type: z.string().optional(),
		code: z.string().optional(),
	}),
});

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		const config = Config.safeParse({
			apiKey: process.env.HOPSCOTCH_API_KEY,
			expectedToken: process.env.HOPSCOTCH_FUNCTION_TOKEN,
		});
		if (!config.success) {
			return jsonError("Hopscotch function is not configured", 503);
		}
		if (!isAuthorized(request, config.data.expectedToken)) {
			return jsonError("Unauthorized", 401);
		}

		const contentLength = Number(request.headers.get("content-length"));
		if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
			return jsonError(`Body must be at most ${MAX_BODY_BYTES} bytes`, 413);
		}

		const text = await readText(request, MAX_BODY_BYTES);
		if (text === null) {
			return jsonError(`Body must be at most ${MAX_BODY_BYTES} bytes`, 413);
		}

		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return jsonError("Expected a JSON object", 400);
		}

		const parsed = ChatRequest.safeParse(body);
		if (!parsed.success) {
			return jsonError(formatIssues(parsed.error), 400);
		}

		let response: Response;
		try {
			response = await fetch(`${HOPSCOTCH_API}/chat/completions`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${config.data.apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ ...parsed.data, stream: false }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			return jsonError("Hopscotch API could not be reached", 502);
		}

		const answer: unknown = await response.json().catch(() => null);
		if (!response.ok) {
			return hopscotchError(response.status, response.headers, answer);
		}

		const completion = ChatResponse.safeParse(answer);
		if (!completion.success) {
			return jsonError("Hopscotch returned an unexpected response", 502);
		}

		const first = completion.data.choices[0];
		return Response.json({
			id: completion.data.id,
			model: completion.data.model,
			served_by: response.headers.get("x-hopscotch-served-by"),
			content: first.message.content ?? "",
			reasoning: first.message.reasoning_content ?? null,
			finish_reason: first.finish_reason ?? null,
			usage: completion.data.usage ?? null,
		});
	},
};

function hopscotchError(status: number, headers: Headers, answer: unknown): Response {
	if (status === 401 || status === 403) {
		return jsonError("Hopscotch rejected HOPSCOTCH_API_KEY", 502);
	}
	const parsed = HopscotchError.safeParse(answer);
	const detail = parsed.data?.error;
	const message = detail?.message ?? `Hopscotch request failed (${status})`;
	const payload: Record<string, unknown> = { error: message };
	if (detail?.code) payload.code = detail.code;

	const outHeaders: Record<string, string> = {};
	if (status === 429) {
		const retryAfter = headers.get("retry-after");
		if (retryAfter) outHeaders["retry-after"] = retryAfter;
	}

	const outStatus = status >= 400 && status < 500 ? status : 502;
	return Response.json(payload, { status: outStatus, headers: outHeaders });
}

async function readText(request: Request, maxBytes: number): Promise<string | null> {
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function formatIssues(error: z.ZodError): string {
	return error.issues
		.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
		.join("; ");
}

function isAuthorized(request: Request, expectedToken: string): boolean {
	const providedToken = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
	const expectedBytes = Buffer.from(expectedToken);
	const providedBytes = Buffer.from(providedToken);
	return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function jsonError(message: string, status: number): Response {
	return Response.json({ error: message }, { status });
}
