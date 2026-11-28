import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { attachDatabasePool } from "@neon/functions";
import { parseTriggerDelivery } from "@neon/functions/triggers";
import { Hono } from "hono";
import { Pool } from "pg";
import sharp from "sharp";

// The part to change: the bucket, the thumbnail widths, and the output quality.
const BUCKET = "images";
const THUMBNAIL_PREFIX = "thumbnails/";
const THUMBNAIL_WIDTHS = [128, 512, 1024];
const THUMBNAIL_QUALITY = 80;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const EXTENSIONS: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
};

// Images larger than this many pixels are skipped before they're decoded (50 MP is about 8660 x 5770).
const MAX_INPUT_PIXELS = 50_000_000;
const MAX_KEY_LENGTH = 1_024;
// Outputs of the other image templates. Thumbnailing them would create thumbnails of copies.
const SKIP_PREFIXES = ["resized/", "processed-avatars/"];
const CONVERTED_COPY = /\.(jpe?g|png)\.(webp|avif)$/i;
const REAL_FORMATS = new Set(["jpeg", "png", "gif", "webp"]);

// Don't keep decoded images in memory between deliveries.
sharp.cache(false);

const ROUTES = {
	"GET /": "This route index.",
	"POST /object":
		"Function Trigger deliveries for storage_object_created. Writes one WebP thumbnail per width under thumbnails/ and records each one in Postgres.",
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
	return pool
		.query(`
			CREATE TABLE IF NOT EXISTS image_thumbnails (
				bucket text NOT NULL,
				key text NOT NULL,
				width integer NOT NULL,
				etag text NOT NULL,
				thumbnail_key text NOT NULL,
				thumbnail_width integer NOT NULL,
				thumbnail_height integer NOT NULL,
				thumbnail_bytes bigint NOT NULL,
				created_at timestamptz NOT NULL DEFAULT now(),
				PRIMARY KEY (bucket, key, width)
			)
		`)
		.then(() => undefined);
}

// Memoized so concurrent deliveries share one CREATE; a failure resets it so the next delivery retries.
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

function skipped(bucket: string, key: string, reason: string) {
	return { status: "skipped", bucket, key, reason };
}

async function makeThumbnails(bucket: string, key: string) {
	if (bucket !== BUCKET) return skipped(bucket, key, `Only the ${BUCKET} bucket gets thumbnails.`);
	if (key.startsWith(THUMBNAIL_PREFIX)) return skipped(bucket, key, "Thumbnails are not thumbnailed again.");
	if (SKIP_PREFIXES.some((prefix) => key.startsWith(prefix)) || CONVERTED_COPY.test(key)) {
		return skipped(bucket, key, "The object is the output of an image template.");
	}
	const longest = `${THUMBNAIL_PREFIX}${Math.max(...THUMBNAIL_WIDTHS)}/${key}.webp`;
	if (Buffer.byteLength(longest) > MAX_KEY_LENGTH) return skipped(bucket, key, "The key is too long for a thumbnail key.");

	let head;
	try {
		head = await getS3().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
	} catch (error) {
		if (isNotFound(error)) return skipped(bucket, key, "The object was deleted before it could be read.");
		throw error;
	}

	if (!mediaTypeOf(key, head.ContentType)) return skipped(bucket, key, "The object is not a supported image.");

	const size = head.ContentLength ?? 0;
	if (size === 0) return skipped(bucket, key, "The object is empty.");
	if (size > MAX_IMAGE_BYTES) {
		return skipped(bucket, key, `The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
	}

	const etag = head.ETag ?? "";
	await ensureSchema();
	const existing = await pool.query("SELECT width FROM image_thumbnails WHERE bucket = $1 AND key = $2 AND etag = $3", [bucket, key, etag]);
	const done = new Set(existing.rows.map((row: { width: number }) => row.width));
	const pending = THUMBNAIL_WIDTHS.filter((width) => !done.has(width));
	if (pending.length === 0) return skipped(bucket, key, "This version of the object already has thumbnails.");

	const object = await getS3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
	if (!object.Body) throw new Error(`Object Storage returned no body for ${bucket}/${key}`);
	const original = await object.Body.transformToByteArray();

	// Decode once and resize a clone for each width. A file Sharp can't read, or one over the pixel
	// limit, is skipped with 200 so the trigger doesn't retry it.
	const source = sharp(original, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS }).rotate();
	const rendered: { width: number; data: Buffer; info: sharp.OutputInfo }[] = [];
	try {
		// Check the real format, not the content type the uploader declared.
		const { format } = await source.metadata();
		if (!format || !REAL_FORMATS.has(format)) {
			return skipped(bucket, key, "The object is not really a JPEG, PNG, GIF, or WebP image.");
		}
		for (const width of pending) {
			const { data, info } = await source
				.clone()
				.resize({ width, withoutEnlargement: true })
				.webp({ quality: THUMBNAIL_QUALITY })
				.toBuffer({ resolveWithObject: true });
			rendered.push({ width, data, info });
		}
	} catch (error) {
		if (/pixel limit/i.test(String((error as Error)?.message))) {
			return skipped(bucket, key, `The image is larger than ${MAX_INPUT_PIXELS} pixels.`);
		}
		return skipped(bucket, key, "The object is not an image this function can read.");
	}

	const thumbnails: { width: number; thumbnailKey: string; height: number; bytes: number; actualWidth: number }[] = [];
	for (const { width, data, info } of rendered) {
		const thumbnailKey = `${THUMBNAIL_PREFIX}${width}/${key}.webp`;
		await getS3().send(new PutObjectCommand({ Bucket: bucket, Key: thumbnailKey, Body: data, ContentType: "image/webp" }));
		thumbnails.push({ width, thumbnailKey, height: info.height, bytes: info.size, actualWidth: info.width });
	}

	for (const thumbnail of thumbnails) {
		await pool.query(
			`INSERT INTO image_thumbnails
				(bucket, key, width, etag, thumbnail_key, thumbnail_width, thumbnail_height, thumbnail_bytes, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
			 ON CONFLICT (bucket, key, width) DO UPDATE SET
				etag = EXCLUDED.etag,
				thumbnail_key = EXCLUDED.thumbnail_key,
				thumbnail_width = EXCLUDED.thumbnail_width,
				thumbnail_height = EXCLUDED.thumbnail_height,
				thumbnail_bytes = EXCLUDED.thumbnail_bytes,
				created_at = now()`,
			[bucket, key, thumbnail.width, etag, thumbnail.thumbnailKey, thumbnail.actualWidth, thumbnail.height, thumbnail.bytes],
		);
	}

	return {
		status: "thumbnailed",
		bucket,
		key,
		thumbnails: thumbnails.map(({ width, thumbnailKey, height, bytes }) => ({ width, height, key: thumbnailKey, bytes })),
	};
}

const app = new Hono({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) => c.json({ name: "Make thumbnails for uploaded images", table: "image_thumbnails", routes: ROUTES }));

// Function Trigger deliveries. parseTriggerDelivery checks the invocation header and body.
app.post("/object", async (c) => {
	const parsed = await parseTriggerDelivery(c.req.raw);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.error === "invalid_body" ? 400 : 401);

	const invocation = parsed.invocation;
	if (invocation.type !== "storage_object_created") {
		return c.json({ error: "This route only handles storage_object_created triggers" }, 400);
	}

	const { bucketName, objectKey } = invocation.data;
	return c.json(await makeThumbnails(bucketName, objectKey));
});

app.all("/", (c) => c.body(null, 405, { Allow: "GET" }));
app.all("/object", (c) => c.body(null, 405, { Allow: "POST" }));

app.notFound((c) => c.json({ error: "Not found", routes: ROUTES }, 404));

app.onError((error, c) => {
	console.error("[make-thumbnails] thumbnailing failed:", error);
	return c.json({ error: "Could not make thumbnails" }, 502);
});

export default app;
