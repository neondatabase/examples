import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const NODECODE_API = "https://api.nodecode.ai/v1";
const IMAGE_MODEL = "nodecode-image-v1";
const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 90_000;

const Config = z.object({
	apiKey: z.string().trim().min(1),
	expectedToken: z.string().min(32),
});

const ImageRequest = z.object({
	prompt: z.string().trim().min(1).max(16_000),
	size: z
		.string()
		.regex(/^\d{3,4}x\d{3,4}$/, "Expected WIDTHxHEIGHT, for example 1024x1024")
		.optional(),
	n: z.number().int().min(1).max(4).optional(),
	response_format: z.enum(["b64_json", "url"]).optional(),
});

const ImageItem = z.object({
	b64_json: z.string().optional(),
	url: z.url({ protocol: /^https$/ }).optional(),
	revised_prompt: z.string().optional(),
});

const ImageResponse = z.object({
	created: z.number().optional(),
	data: z.array(ImageItem).min(1),
});

const NodecodeError = z.object({
	error: z.object({
		message: z.string().optional(),
		code: z.string().optional(),
	}),
});

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		const config = Config.safeParse({
			apiKey: process.env.NODECODE_API_KEY,
			expectedToken: process.env.NODECODE_FUNCTION_TOKEN,
		});
		if (!config.success) {
			return jsonError("Nodecode function is not configured", 503);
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

		const parsed = ImageRequest.safeParse(body);
		if (!parsed.success) {
			return jsonError(formatIssues(parsed.error), 400);
		}

		let response: Response;
		try {
			response = await fetch(`${NODECODE_API}/images/generations`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${config.data.apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ model: IMAGE_MODEL, ...parsed.data }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			return jsonError("Nodecode API could not be reached", 502);
		}

		const answer: unknown = await response.json().catch(() => null);
		if (!response.ok) {
			return nodecodeError(response.status, response.headers, answer);
		}

		const generated = ImageResponse.safeParse(answer);
		if (!generated.success) {
			return jsonError("Nodecode returned an unexpected response", 502);
		}

		return Response.json({
			created: generated.data.created ?? null,
			data: generated.data.data,
		});
	},
};

function nodecodeError(status: number, headers: Headers, answer: unknown): Response {
	if (status === 401 || status === 403) {
		return jsonError("Nodecode rejected NODECODE_API_KEY", 502);
	}
	if (status === 402) {
		return jsonError("Nodecode balance is empty; top it up at https://nodecode.ai/dashboard", 402);
	}
	const parsed = NodecodeError.safeParse(answer);
	const detail = parsed.data?.error;
	const message = detail?.message ?? `Nodecode request failed (${status})`;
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
