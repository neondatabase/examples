import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const NODECODE_API = "https://api.nodecode.ai/v1";
const REQUEST_TIMEOUT_MS = 15_000;

const Config = z.object({
	apiKey: z.string().trim().min(1),
	expectedToken: z.string().min(32),
});

const ModelEntry = z
	.object({
		id: z.string(),
		object: z.string().optional(),
		owned_by: z.string().optional(),
		name: z.string().optional(),
		kind: z.string().optional(),
		context_length: z.number().nullable().optional(),
		max_output_tokens: z.number().nullable().optional(),
		pricing: z.record(z.string(), z.unknown()).optional(),
	})
	.passthrough();

const ModelsResponse = z.object({
	object: z.literal("list"),
	data: z.array(ModelEntry),
});

const NodecodeError = z.object({
	error: z.object({
		message: z.string().optional(),
		code: z.string().optional(),
	}),
});

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET" } });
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

		let response: Response;
		try {
			response = await fetch(`${NODECODE_API}/models`, {
				method: "GET",
				headers: {
					Authorization: `Bearer ${config.data.apiKey}`,
				},
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			return jsonError("Nodecode API could not be reached", 502);
		}

		const answer: unknown = await response.json().catch(() => null);
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				return jsonError("Nodecode rejected NODECODE_API_KEY", 502);
			}
			const detail = NodecodeError.safeParse(answer).data?.error;
			const message = detail?.message ?? `Nodecode request failed (${response.status})`;
			return jsonError(message, response.status >= 400 && response.status < 500 ? response.status : 502);
		}

		const catalog = ModelsResponse.safeParse(answer);
		if (!catalog.success) {
			return jsonError("Nodecode returned an unexpected response", 502);
		}

		return Response.json({ models: catalog.data.data });
	},
};

function isAuthorized(request: Request, expectedToken: string): boolean {
	const providedToken = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
	const expectedBytes = Buffer.from(expectedToken);
	const providedBytes = Buffer.from(providedToken);
	return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function jsonError(message: string, status: number): Response {
	return Response.json({ error: message }, { status });
}
