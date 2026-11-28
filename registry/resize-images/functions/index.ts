import { timingSafeEqual } from "node:crypto";
import {
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import sharp from "sharp";

// The part to change: the bucket, the allowed fits and formats, and the output quality.
const BUCKET = "images";
const CACHE_PREFIX = "resized/";
const FITS = ["cover", "contain", "fill", "inside", "outside"] as const;
const FORMATS = ["webp", "jpeg", "png", "avif"] as const;
const DEFAULT_FORMAT = "webp";
const DEFAULT_FIT = "cover";
const QUALITY = 80;
const MAX_DIMENSION = 4_096;
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_KEY_LENGTH = 1_024;
const MIN_TOKEN_LENGTH = 32;
// Images larger than this many pixels are refused before they're decoded (50 MP is about 8660 x 5770).
const MAX_INPUT_PIXELS = 50_000_000;
// Each image keeps at most this many cached sizes. Requests past that are resized but not stored,
// so a caller can't fill the bucket by asking for every possible size.
const MAX_CACHED_SIZES_PER_IMAGE = 20;

// Don't keep decoded images in memory between requests.
sharp.cache(false);

type Fit = (typeof FITS)[number];
type Format = (typeof FORMATS)[number];

const ROUTES = {
	"GET /":
		"Return a resized copy of an image from the bucket. Query: key (required), w, h (at least one), fit, format. Needs the bearer token.",
};

let s3: S3Client | undefined;

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

function jsonError(message: string, status: number, extra?: Record<string, unknown>): Response {
	return Response.json({ error: message, ...extra }, { status });
}

// Function URLs are public, so the resize route needs the caller token.
function isAuthorized(request: Request): boolean {
	const expected = Buffer.from(process.env.RESIZE_FUNCTION_TOKEN ?? "");
	const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	return expected.length > 0 && provided.length === expected.length && timingSafeEqual(provided, expected);
}

function isNotFound(error: unknown): boolean {
	const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

function parseDimension(value: string | null, name: string): { value?: number; error?: string } {
	if (value === null || value === "") return {};
	if (!/^\d+$/.test(value)) return { error: `${name} must be a whole number` };
	const number = Number(value);
	if (number < 1 || number > MAX_DIMENSION) return { error: `${name} must be between 1 and ${MAX_DIMENSION}` };
	return { value: number };
}

function parseRequest(url: URL) {
	const key = url.searchParams.get("key") ?? "";
	if (!key) return { error: "Provide key, the object key of the image in the bucket" };
	if (key.length > MAX_KEY_LENGTH || key.startsWith("/") || key.split("/").includes("..")) {
		return { error: "key must be a relative object key without .. segments" };
	}
	if (key.startsWith(CACHE_PREFIX)) return { error: `key must not start with ${CACHE_PREFIX}` };

	const w = parseDimension(url.searchParams.get("w"), "w");
	const h = parseDimension(url.searchParams.get("h"), "h");
	if (w.error) return { error: w.error };
	if (h.error) return { error: h.error };
	if (w.value === undefined && h.value === undefined) return { error: "Provide w, h, or both" };

	const fit = url.searchParams.get("fit") ?? DEFAULT_FIT;
	if (!(FITS as readonly string[]).includes(fit)) {
		return { error: `fit must be one of ${FITS.join(", ")}` };
	}

	const format = url.searchParams.get("format") ?? DEFAULT_FORMAT;
	if (!(FORMATS as readonly string[]).includes(format)) {
		return { error: `format must be one of ${FORMATS.join(", ")}` };
	}

	return {
		key,
		width: w.value,
		height: h.value,
		fit: fit as Fit,
		format: format as Format,
	};
}

// The cache key includes the size, fit, and format, so each variant has its own object.
function cacheKeyFor(
	key: string,
	width: number | undefined,
	height: number | undefined,
	fit: Fit,
	format: Format,
): string {
	return `${CACHE_PREFIX}${key}/${width ?? "auto"}x${height ?? "auto"}-${fit}.${format}`;
}

function contentTypeFor(format: Format): string {
	return `image/${format === "jpeg" ? "jpeg" : format}`;
}

function imageResponse(bytes: Uint8Array, format: Format, cache: "hit" | "miss" | "skip"): Response {
	return new Response(new Uint8Array(bytes), {
		headers: {
			"content-type": contentTypeFor(format),
			"cache-control": "private, max-age=3600",
			"x-cache": cache,
		},
	});
}

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		// Collapse "//" so a base URL copied with its trailing slash still matches.
		const pathname = url.pathname.replace(/\/{2,}/g, "/");

		if (pathname !== "/") {
			return jsonError("Not found", 404, { routes: ROUTES });
		}
		if (request.method === "GET" && url.searchParams.size === 0) {
			return Response.json({
				name: "Resize images to fit your layout",
				bucket: BUCKET,
				routes: ROUTES,
				tokenConfigured: (process.env.RESIZE_FUNCTION_TOKEN ?? "").length >= MIN_TOKEN_LENGTH,
			});
		}
		if (request.method !== "GET") {
			return new Response(null, { status: 405, headers: { Allow: "GET" } });
		}

		if ((process.env.RESIZE_FUNCTION_TOKEN ?? "").length < MIN_TOKEN_LENGTH) {
			return jsonError(
				`Set RESIZE_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, then redeploy`,
				503,
			);
		}
		if (!isAuthorized(request)) {
			return Response.json(
				{ error: "Send Authorization: Bearer <RESIZE_FUNCTION_TOKEN>" },
				{ status: 401, headers: { "www-authenticate": "Bearer" } },
			);
		}

		const parsed = parseRequest(url);
		if ("error" in parsed) return jsonError(parsed.error!, 400);
		const { key, width, height, fit, format } = parsed;

		try {
			const client = getS3();

			let source;
			try {
				source = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
			} catch (error) {
				if (isNotFound(error)) return jsonError("No image with that key", 404);
				throw error;
			}
			const etag = source.ETag ?? "";
			if ((source.ContentLength ?? 0) > MAX_SOURCE_BYTES) {
				return jsonError(`The image is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB`, 413);
			}

			const cacheKey = cacheKeyFor(key, width, height, fit, format);
			if (Buffer.byteLength(cacheKey) > MAX_KEY_LENGTH) return jsonError("key is too long to cache a resized copy", 400);

			// A cached copy is only valid while the source has the same ETag it was made from.
			try {
				const cached = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: cacheKey }));
				if (cached.Metadata?.["source-etag"] === etag) {
					const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: cacheKey }));
					if (object.Body) {
						return imageResponse(await object.Body.transformToByteArray(), format, "hit");
					}
				}
			} catch (error) {
				if (!isNotFound(error)) throw error;
			}

			const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
			if (!object.Body) throw new Error(`Object Storage returned no body for ${key}`);
			const original = await object.Body.transformToByteArray();

			let output: Uint8Array;
			try {
				output = await sharp(original, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS })
					.rotate()
					.resize({ width, height, fit })
					.toFormat(format, { quality: QUALITY })
					.toBuffer();
			} catch (error) {
				if (/pixel limit/i.test(String((error as Error)?.message))) {
					return jsonError(`The image is larger than ${MAX_INPUT_PIXELS} pixels`, 413);
				}
				return jsonError("The file is not an image that this function can resize", 422);
			}

			const { KeyCount } = await client.send(
				new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `${CACHE_PREFIX}${key}/`, MaxKeys: MAX_CACHED_SIZES_PER_IMAGE }),
			);
			if ((KeyCount ?? 0) >= MAX_CACHED_SIZES_PER_IMAGE) return imageResponse(output, format, "skip");

			await client.send(
				new PutObjectCommand({
					Bucket: BUCKET,
					Key: cacheKey,
					Body: output,
					ContentType: contentTypeFor(format),
					Metadata: { "source-etag": etag },
				}),
			);

			return imageResponse(output, format, "miss");
		} catch (error) {
			console.error("[resize-images] resize failed:", error);
			return jsonError("Could not resize the image", 502);
		}
	},
};
