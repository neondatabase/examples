import { timingSafeEqual } from "node:crypto";
import { Lobstr, LobstrError } from "lobstrio";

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

		const { operation } = (body ?? {}) as Record<string, unknown>;
		if (
			typeof operation !== "string" ||
			!/^[a-z0-9_]+\/[a-z0-9_]+\/[a-z0-9_]+$/.test(operation)
		) {
			return Response.json(
				{
					error:
						"Expected { operation }: source/resource/verb, such as 'google_maps/places/search'",
				},
				{ status: 400 },
			);
		}

		try {
			// The operation's public contract: its options, the fields of its records, its errors and its price.
			const contract = await new Lobstr({
				apiKey: process.env.LOBSTR_API_KEY,
			}).catalog.get(operation);
			return Response.json(contract);
		} catch (error) {
			if (error instanceof LobstrError && error.status) {
				return Response.json(
					{ error: { code: error.code, message: error.message } },
					{ status: error.status },
				);
			}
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
