import { timingSafeEqual } from "node:crypto";

const CATALOG = "https://api.lobstr.io/v2/catalog";

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		// The catalog needs no lobstr.io key; the token still guards the public function URL.
		const expectedToken = process.env.LOBSTR_FUNCTION_TOKEN;
		if (!expectedToken || expectedToken.length < 32) {
			return Response.json(
				{ error: "lobstr.io function is not configured" },
				{ status: 503 },
			);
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
			// The five operations that fit best, the best first, each with its price and when to use it.
			const response = await fetch(url, {
				headers: { accept: "application/json" },
			});
			return new Response(response.body, {
				status: response.status,
				headers: { "content-type": "application/json" },
			});
		} catch (error) {
			console.error("lobstr.io catalog failed", error);
			return Response.json(
				{ error: "lobstr.io did not answer" },
				{ status: 502 },
			);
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
