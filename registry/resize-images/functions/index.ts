import { timingSafeEqual } from "node:crypto";
import {
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import sharp from "sharp";
import { z } from "zod";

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

const ROUTES = {
	"GET /":
		"Return a resized copy of an image from the bucket. Query: key (required), w, h (at least one), fit, format. Needs the bearer token.",
};

// An empty w or h counts as not set.
const dimension = (name: "w" | "h") =>
	z.preprocess(
		(value) => (value === "" ? undefined : value),
		z
			.string({ error: `${name} must be a whole number` })
			.regex(/^\d+$/, `${name} must be a whole number`)
			.refine((value) => Number(value) >= 1 && Number(value) <= MAX_DIMENSION, `${name} must be between 1 and ${MAX_DIMENSION}`)
			.transform(Number)
			.optional(),
	);

const QUERY = z
	.object({
		key: z
			.string({ error: "Provide key, the object key of the image in the bucket" })
			.min(1, "Provide key, the object key of the image in the bucket")
			.max(MAX_KEY_LENGTH, `key must be at most ${MAX_KEY_LENGTH} characters`)
			.refine((key) => !key.startsWith("/") && !key.split("/").includes(".."), "key must be a relative object key without .. segments")
			.refine((key) => !key.startsWith(CACHE_PREFIX), `key must not start with ${CACHE_PREFIX}`),
		w: dimension("w"),
		h: dimension("h"),
		fit: z.enum(FITS, { error: `fit must be one of ${FITS.join(", ")}` }).default(DEFAULT_FIT),
		format: z.enum(FORMATS, { error: `format must be one of ${FORMATS.join(", ")}` }).default(DEFAULT_FORMAT),
	})
	.refine((query) => query.w !== undefined || query.h !== undefined, { message: "Provide w, h, or both", path: ["w"] });

type Fit = (typeof FITS)[number];
type Format = (typeof FORMATS)[number];

let s3: S3Client | undefined;

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

// Function URLs are public, so the resize route needs the caller token.
function isAuthorized(request: Request): boolean {
	const expected = Buffer.from(process.env.RESIZE_FUNCTION_TOKEN ?? "");
	const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
	const provided = Buffer.from(match?.[1]?.trim() ?? "");
	return expected.length > 0 && provided.length === expected.length && timingSafeEqual(provided, expected);
}

const requireToken = createMiddleware(async (c, next) => {
	if ((process.env.RESIZE_FUNCTION_TOKEN ?? "").length < MIN_TOKEN_LENGTH) {
		return c.json(
			{ error: `Set RESIZE_FUNCTION_TOKEN to a random value of at least ${MIN_TOKEN_LENGTH} characters, then redeploy` },
			503,
		);
	}
	if (!isAuthorized(c.req.raw)) {
		return c.json({ error: "Send Authorization: Bearer <RESIZE_FUNCTION_TOKEN>" }, 401, { "www-authenticate": "Bearer" });
	}
	await next();
});

function isNotFound(error: unknown): boolean {
	const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

// The cache key includes the size, fit, and format, so each variant has its own object.
function cacheKeyFor(key: string, width: number | undefined, height: number | undefined, fit: Fit, format: Format): string {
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

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get(
	"/",
	// With no query, the index is public. With a query, the caller needs the token.
	(c, next) => {
		if (new URL(c.req.url).searchParams.size > 0) return next();
		return c.json({
			name: "Resize images to fit your layout",
			bucket: BUCKET,
			routes: ROUTES,
			tokenConfigured: (process.env.RESIZE_FUNCTION_TOKEN ?? "").length >= MIN_TOKEN_LENGTH,
		});
	},
	requireToken,
	zValidator("query", QUERY, (result, c) => {
		if (!result.success) return c.json({ error: result.error.issues[0]?.message ?? "Invalid query" }, 400);
	}),
	async (c) => {
		const { key, w, h, fit, format } = c.req.valid("query");
		const client = getS3();

		let source;
		try {
			source = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
		} catch (error) {
			if (isNotFound(error)) return c.json({ error: "No image with that key" }, 404);
			throw error;
		}
		const etag = source.ETag ?? "";
		if ((source.ContentLength ?? 0) > MAX_SOURCE_BYTES) {
			return c.json({ error: `The image is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB` }, 413);
		}

		const cacheKey = cacheKeyFor(key, w, h, fit, format);
		if (Buffer.byteLength(cacheKey) > MAX_KEY_LENGTH) return c.json({ error: "key is too long to cache a resized copy" }, 400);

		// A cached copy is only valid while the source has the same ETag it was made from.
		try {
			const cached = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: cacheKey }));
			if (cached.Metadata?.["source-etag"] === etag) {
				const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: cacheKey }));
				if (object.Body) return imageResponse(await object.Body.transformToByteArray(), format, "hit");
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
				.resize({ width: w, height: h, fit })
				.toFormat(format, { quality: QUALITY })
				.toBuffer();
		} catch (error) {
			if (/pixel limit/i.test(String((error as Error)?.message))) {
				return c.json({ error: `The image is larger than ${MAX_INPUT_PIXELS} pixels` }, 413);
			}
			return c.json({ error: "The file is not an image that this function can resize" }, 422);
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
	},
);

app.all("/", (c) => c.body(null, 405, { Allow: "GET" }));

app.notFound((c) => c.json({ error: "Not found", routes: ROUTES }, 404));

app.onError((error, c) => {
	console.error("[resize-images] resize failed:", error);
	return c.json({ error: "Could not resize the image" }, 502);
});

export default app;
