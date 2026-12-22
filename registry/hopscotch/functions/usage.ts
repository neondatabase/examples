import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

const HOPSCOTCH_API = "https://api.hopscotchlabs.ai/v1";
const REQUEST_TIMEOUT_MS = 15_000;

const Config = z.object({
	apiKey: z.string().trim().min(1),
	expectedToken: z.string().min(32),
});

const Amount = z.union([z.string(), z.number()]).nullable().optional();

const KeyUsage = z.object({
	currency: z.string().optional(),
	usage: z.object({ today: Amount, week: Amount, month: Amount }),
	limit: Amount,
	limit_remaining: Amount,
	limit_reset: z.string().nullable().optional(),
	as_of: z.string().optional(),
});

const HopscotchError = z.object({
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
			apiKey: process.env.HOPSCOTCH_API_KEY,
			expectedToken: process.env.HOPSCOTCH_FUNCTION_TOKEN,
		});
		if (!config.success) {
			return jsonError("Hopscotch function is not configured", 503);
		}
		if (!isAuthorized(request, config.data.expectedToken)) {
			return jsonError("Unauthorized", 401);
		}

		let response: Response;
		try {
			response = await fetch(`${HOPSCOTCH_API}/key/usage`, {
				method: "GET",
				headers: {
					Authorization: `Bearer ${config.data.apiKey}`,
				},
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			return jsonError("Hopscotch API could not be reached", 502);
		}

		const answer: unknown = await response.json().catch(() => null);
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				return jsonError("Hopscotch rejected HOPSCOTCH_API_KEY", 502);
			}
			const detail = HopscotchError.safeParse(answer).data?.error;
			const message = detail?.message ?? `Hopscotch request failed (${response.status})`;
			return jsonError(message, response.status >= 400 && response.status < 500 ? response.status : 502);
		}

		const usage = KeyUsage.safeParse(answer);
		if (!usage.success) {
			return jsonError("Hopscotch returned an unexpected response", 502);
		}

		return Response.json(usage.data);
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
