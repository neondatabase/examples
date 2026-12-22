import { timingSafeEqual } from "node:crypto";

const CATALOG = "https://api.lobstr.io/v2/catalog";
const CATALOG_TIMEOUT_MS = 30_000;
const NOT_CONFIGURED =
	"Set LOBSTR_FUNCTION_TOKEN to a random token of at least 32 characters, then run neon deploy";

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return Response.json({ error: "Use POST" }, { status: 405, headers: { allow: "POST" } });
		}

		// The catalog needs no lobstr.io key; the token still guards the public function URL.
		const expectedToken = process.env.LOBSTR_FUNCTION_TOKEN;
		if (!expectedToken || expectedToken.length < 32) {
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

		const { query, source } = (body ?? {}) as Record<string, unknown>;
		const isValidQuery =
			typeof query === "string" &&
			query.trim().length > 0 &&
			query.length <= 500;
		const isValidSource =
			source === undefined ||
			(typeof source === "string" && /^[a-z0-9_]+$/.test(source));
		if (!isValidQuery || !isValidSource) {
			return Response.json(
				{
					error:
						"Expected { query, source? }: what you need in words, such as 'reviews of a restaurant on google maps'",
				},
				{ status: 400 },
			);
		}

		const url = new URL(CATALOG);
		url.searchParams.set("q", query.trim());
		if (source) url.searchParams.set("source", source);

		try {
			const response = await fetch(url, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
			});
			const isJson = response.headers.get("content-type")?.includes("application/json") ?? false;
			if (response.status >= 500 || !isJson) {
				console.error("lobstr.io catalog answered", response.status, response.headers.get("content-type"));
				return Response.json({ error: "lobstr.io did not answer" }, { status: 502 });
			}
			return new Response(response.body, {
				status: response.status,
				headers: { "content-type": "application/json" },
			});
		} catch (error) {
			console.error("lobstr.io catalog failed", error);
			return Response.json({ error: "lobstr.io did not answer" }, { status: 502 });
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
