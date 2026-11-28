import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { attachDatabasePool } from "@neon/functions";
import { parseTriggerDelivery } from "@neon/functions/triggers";
import sharp from "sharp";
import { Pool } from "pg";

// The part to change: the bucket, the output formats, and the quality settings.
const BUCKET = "images";
const WEBP_QUALITY = 80;
const CONVERT_AVIF = false;
const AVIF_QUALITY = 50;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SOURCE_TYPES = new Set(["image/jpeg", "image/png"]);
const EXTENSIONS: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };
// Images larger than this many pixels are skipped before they're decoded (50 MP is about 8660 x 5770).
// A full-size conversion holds the whole decoded image in memory, so this keeps it well inside 2 GiB.
const MAX_INPUT_PIXELS = 50_000_000;
// AVIF encoding needs several times the memory of WebP. Larger images get WebP only.
const MAX_AVIF_PIXELS = 12_000_000;
const MAX_KEY_LENGTH = 1_024;
// Outputs of this and the other image templates. Converting them would create copies of copies.
const SKIP_PREFIXES = ["resized/", "thumbnails/", "processed-avatars/"];
const SKIP_EXTENSIONS = new Set(["webp", "avif"]);

// Don't keep decoded images in memory between deliveries.
sharp.cache(false);

const ROUTES = {
	"GET /": "This route index.",
	"POST /object":
		"Function Trigger deliveries for storage_object_created. Converts a JPEG or PNG to WebP (and AVIF when enabled) next to the original and records both sizes in Postgres.",
};

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 3,
});
attachDatabasePool(pool);

let s3: S3Client | undefined;

function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

// Create the table on first use, so a deploy works without a separate migration step.
let schemaReady: Promise<void> | undefined;

function createSchema(): Promise<void> {
	return pool.query(`
			CREATE TABLE IF NOT EXISTS image_conversions (
				bucket text NOT NULL,
				key text NOT NULL,
				etag text NOT NULL,
				original_content_type text NOT NULL,
				original_bytes bigint NOT NULL,
				webp_key text NOT NULL,
				webp_bytes bigint NOT NULL,
				avif_key text,
				avif_bytes bigint,
				converted_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (bucket, key)
			)
		`).then(() => undefined);
}

function ensureSchema(): Promise<void> {
	if (!schemaReady) {
		schemaReady = createSchema().catch((error: unknown) => {
			schemaReady = undefined;
			throw error;
		});
	}
	return schemaReady;
}

function mediaTypeOf(key: string, contentType: string | undefined): string | null {
	const declared = contentType?.split(";")[0]?.trim().toLowerCase();
	if (declared && SOURCE_TYPES.has(declared)) return declared;
	const extension = key.split(".").pop()?.toLowerCase() ?? "";
	return EXTENSIONS[extension] ?? null;
}

function isNotFound(error: unknown): boolean {
	const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

function skipped(bucket: string, key: string, reason: string): Response {
	return Response.json({ status: "skipped", bucket, key, reason });
}

async function convertObject(bucket: string, key: string): Promise<Response> {
	if (bucket !== BUCKET) return skipped(bucket, key, `Only the ${BUCKET} bucket is converted.`);

	let head;
	try {
		head = await getS3().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
	} catch (error) {
		if (isNotFound(error)) return skipped(bucket, key, "The object was deleted before it could be read.");
		throw error;
	}

	if (SKIP_PREFIXES.some((prefix) => key.startsWith(prefix))) {
		return skipped(bucket, key, "The object is the output of an image template.");
	}
	const extension = key.split(".").pop()?.toLowerCase() ?? "";
	if (SKIP_EXTENSIONS.has(extension)) return skipped(bucket, key, "The object is already WebP or AVIF.");
	if (Buffer.byteLength(`${key}.webp`) > MAX_KEY_LENGTH) return skipped(bucket, key, "The key is too long for an output key.");

	const mediaType = mediaTypeOf(key, head.ContentType);
	if (!mediaType) return skipped(bucket, key, "The object is not a JPEG or PNG image.");

	const size = head.ContentLength ?? 0;
	if (size === 0) return skipped(bucket, key, "The object is empty.");
	if (size > MAX_IMAGE_BYTES) {
		return skipped(bucket, key, `The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
	}

	const etag = head.ETag ?? "";
	await ensureSchema();
	const existing = await pool.query(
		"SELECT 1 FROM image_conversions WHERE bucket = $1 AND key = $2 AND etag = $3",
		[bucket, key, etag],
	);
	if ((existing.rowCount ?? 0) > 0) return skipped(bucket, key, "This version of the object is already converted.");

	const object = await getS3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
	if (!object.Body) throw new Error(`Object Storage returned no body for ${bucket}/${key}`);
	const original = await object.Body.transformToByteArray();

	// A file Sharp can't read, or one over the pixel limit, is skipped with 200, so the trigger
	// doesn't retry it. Storage and database errors still return 502 and are retried.
	let webp: Buffer;
	let avif: Buffer | null = null;
	let actualType = mediaType;
	try {
		const image = sharp(original, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS }).rotate();
		const { width = 0, height = 0, format } = await image.metadata();
		// Check the real format, not the content type the uploader declared.
		if (format !== "jpeg" && format !== "png") {
			return skipped(bucket, key, "The object is not really a JPEG or PNG image.");
		}
		actualType = `image/${format}`;
		webp = await image.clone().webp({ quality: WEBP_QUALITY }).toBuffer();
		if (CONVERT_AVIF && width * height <= MAX_AVIF_PIXELS) {
			avif = await image.clone().avif({ quality: AVIF_QUALITY }).toBuffer();
		}
	} catch (error) {
		if (/pixel limit/i.test(String((error as Error)?.message))) {
			return skipped(bucket, key, `The image is larger than ${MAX_INPUT_PIXELS} pixels.`);
		}
		return skipped(bucket, key, "The object is not an image this function can read.");
	}

	const webpKey = `${key}.webp`;
	const avifKey = avif ? `${key}.avif` : null;
	await getS3().send(
		new PutObjectCommand({ Bucket: bucket, Key: webpKey, Body: webp, ContentType: "image/webp" }),
	);
	if (avif && avifKey) {
		await getS3().send(
			new PutObjectCommand({ Bucket: bucket, Key: avifKey, Body: avif, ContentType: "image/avif" }),
		);
	}

	await pool.query(
		`INSERT INTO image_conversions
			(bucket, key, etag, original_content_type, original_bytes, webp_key, webp_bytes, avif_key, avif_bytes, converted_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
		 ON CONFLICT (bucket, key) DO UPDATE SET
			etag = EXCLUDED.etag,
			original_content_type = EXCLUDED.original_content_type,
			original_bytes = EXCLUDED.original_bytes,
			webp_key = EXCLUDED.webp_key,
			webp_bytes = EXCLUDED.webp_bytes,
			avif_key = EXCLUDED.avif_key,
			avif_bytes = EXCLUDED.avif_bytes,
			converted_at = now()`,
		[bucket, key, etag, actualType, size, webpKey, webp.byteLength, avifKey, avif?.byteLength ?? null],
	);

	return Response.json({
		status: "converted",
		bucket,
		key,
		original: { key, contentType: actualType, bytes: size },
		webp: { key: webpKey, bytes: webp.byteLength },
		avif: avifKey && avif ? { key: avifKey, bytes: avif.byteLength } : null,
	});
}

export default {
	async fetch(request: Request): Promise<Response> {
		// Collapse "//" so a base URL copied with its trailing slash still matches.
		const pathname = new URL(request.url).pathname.replace(/\/{2,}/g, "/");

		if (pathname === "/") {
			if (request.method !== "GET") {
				return new Response(null, { status: 405, headers: { Allow: "GET" } });
			}
			return Response.json({ name: "Convert uploads to WebP", table: "image_conversions", routes: ROUTES });
		}

		if (pathname !== "/object") {
			return Response.json({ error: "Not found", routes: ROUTES }, { status: 404 });
		}
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}

		const parsed = await parseTriggerDelivery(request);
		if (!parsed.ok) {
			return Response.json({ error: parsed.error }, { status: parsed.error === "invalid_body" ? 400 : 401 });
		}

		const invocation = parsed.invocation;
		if (invocation.type !== "storage_object_created") {
			return Response.json(
				{ error: "This route only handles storage_object_created triggers" },
				{ status: 400 },
			);
		}

		const { bucketName, objectKey } = invocation.data;
		try {
			return await convertObject(bucketName, objectKey);
		} catch (error) {
			console.error("[convert-images] conversion failed:", error);
			return Response.json({ error: "Could not convert the image" }, { status: 502 });
		}
	},
};
