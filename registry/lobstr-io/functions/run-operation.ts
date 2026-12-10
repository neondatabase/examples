import { timingSafeEqual } from "node:crypto";
import { Lobstr, LobstrError, type RunRequest } from "lobstrio";

const NOT_CONFIGURED =
	"Set LOBSTR_API_KEY, and LOBSTR_FUNCTION_TOKEN to a random token of at least 32 characters, then run neon deploy";
const KEY_REJECTED =
	"lobstr.io rejected LOBSTR_API_KEY. Copy it again from app.lobstr.io/dashboard/api, then run neon deploy";

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return Response.json({ error: "Use POST" }, { status: 405, headers: { allow: "POST" } });
		}

		const apiKey = process.env.LOBSTR_API_KEY;
		const expectedToken = process.env.LOBSTR_FUNCTION_TOKEN;
		if (!apiKey || !expectedToken || expectedToken.length < 32) {
			return Response.json({ error: NOT_CONFIGURED }, { status: 503 });
		}

		if (!isAuthorized(request, expectedToken)) {
			return Response.json({ error: "Unauthorized" }, { status: 401 });
		}

		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "Expected a JSON body" }, { status: 400 });
		}

		// The body is one call of POST /v2/run, or an answer's `next` sent as it is for the following page.
		const call = body as Record<string, unknown>;
		const isValid =
			typeof body === "object" &&
			body !== null &&
			!Array.isArray(body) &&
			typeof call.source === "string" &&
			typeof call.operation === "string";
		if (!isValid) {
			return Response.json(
				{
					error:
						"Expected { source, operation, options? }, such as { source: 'google_maps', operation: 'places/search', options: { query: 'bakeries in Austin, TX' } }",
				},
				{ status: 400 },
			);
		}

		try {
			// A retry with the same Idempotency-Key returns the first answer, never charged twice.
			const run = await new Lobstr({ apiKey }).send(call as unknown as RunRequest, {
				idempotencyKey: request.headers.get("idempotency-key") ?? undefined,
			});
			return Response.json(run);
		} catch (error) {
			return getErrorResponse(error);
		}
	},
};

function isAuthorized(request: Request, expectedToken: string): boolean {
	const providedToken =
		request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
	const expectedBytes = Buffer.from(expectedToken);
	const providedBytes = Buffer.from(providedToken);
	return (
		providedBytes.length === expectedBytes.length &&
		timingSafeEqual(providedBytes, expectedBytes)
	);
}

function getErrorResponse(error: unknown): Response {
	if (error instanceof LobstrError && error.status === 401) {
		return Response.json({ error: KEY_REJECTED }, { status: 502 });
	}
	if (error instanceof LobstrError && error.status) {
		return Response.json(
			{
				error: {
					type: error.type,
					code: error.code,
					message: error.message,
					param: error.param,
					doc_url: error.docUrl,
					request_id: error.requestId,
					retryable: error.retryable,
					retry_after: error.retryAfter,
				},
			},
			{
				status: error.status,
				headers: error.retryAfter === null ? undefined : { "retry-after": String(error.retryAfter) },
			},
		);
	}
	console.error("lobstr.io call failed", error);
	return Response.json({ error: "lobstr.io did not answer" }, { status: 502 });
}
