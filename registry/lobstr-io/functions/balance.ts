import { timingSafeEqual } from "node:crypto";
import { Lobstr, LobstrError } from "lobstrio";

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		const apiKey = process.env.LOBSTR_API_KEY;
		const expectedToken = process.env.LOBSTR_FUNCTION_TOKEN;
		if (!apiKey || !expectedToken || expectedToken.length < 32) {
			return Response.json(
				{ error: "lobstr.io function is not configured" },
				{ status: 503 },
			);
		}

		if (!isAuthorized(request, expectedToken)) {
			return Response.json({ error: "Unauthorized" }, { status: 401 });
		}

		try {
			// The credits the key's account can spend now, and its plan with what one credit costs on it.
			return Response.json(await new Lobstr({ apiKey }).balance());
		} catch (error) {
			if (error instanceof LobstrError && error.status) {
				return Response.json(
					{ error: { code: error.code, message: error.message } },
					{ status: error.status },
				);
			}
			console.error("lobstr.io balance failed", error);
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
