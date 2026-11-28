import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { zValidator } from "@hono/zod-validator";
import { attachDatabasePool } from "@neon/functions";
import { parseTriggerDelivery } from "@neon/functions/triggers";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Pool } from "pg";
import sharp from "sharp";
import { z } from "zod";

const BUCKET = "avatars";
const AVATAR_SIZE = 512;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UPLOAD_TTL_SECONDS = 300;
const READ_TTL_SECONDS = 3_600;
// Each user can request this many upload URLs a day (UTC).
const DAILY_UPLOADS_PER_USER = 20;
// Images larger than this many pixels are rejected before they're decoded.
const MAX_INPUT_PIXELS = 50_000_000;
const ACCEPTED_FORMATS = new Set(["jpeg", "png", "webp"]);
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const UPLOAD_EXTENSIONS: Record<(typeof UPLOAD_TYPES)[number], string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};
const TYPE_MESSAGE = "contentType must be image/jpeg, image/png, or image/webp";
const LENGTH_MESSAGE = `contentLength must be the file size in bytes, from 1 to ${MAX_IMAGE_BYTES}`;
const BODY_MESSAGE = "Send a JSON object with contentType and contentLength";

// Don't keep decoded images in memory between requests.
sharp.cache(false);

const ROUTES = {
	"GET /": "This route index.",
	"POST /avatar/upload": "Signed-in users only. Returns a presigned PUT URL for the caller's avatar.",
	"GET /avatar": "Signed-in users only. Returns a fresh URL for the caller's current avatar.",
	"POST /object":
		"Function Trigger deliveries for storage_object_created. Crops the upload to a square and saves it on the user's row.",
};

// The upload body. The signed URL covers exactly this type and size.
const UPLOAD_BODY = z.object(
	{
		contentType: z
			.string({ error: TYPE_MESSAGE })
			.trim()
			.toLowerCase()
			.pipe(z.enum(UPLOAD_TYPES, { error: TYPE_MESSAGE })),
		contentLength: z
			.number({ error: LENGTH_MESSAGE })
			.int(LENGTH_MESSAGE)
			.min(1, LENGTH_MESSAGE)
			.max(MAX_IMAGE_BYTES, LENGTH_MESSAGE),
	},
	{ error: BODY_MESSAGE },
);

let s3: S3Client | undefined;
function getS3(): S3Client {
	s3 ??= new S3Client({
		forcePathStyle: true,
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
	return s3;
}

let pool: Pool | undefined;
let tableReady: Promise<void> | undefined;
function getPool(): Pool {
	if (!pool) {
		pool = new Pool({
			// Neon URLs say sslmode=require. verify-full keeps the same checks and avoids a pg warning.
			connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
			max: 3,
		});
		attachDatabasePool(pool);
	}
	return pool;
}

// Creates the tables on first use, so the deployed function needs no separate migration step.
// Memoized so concurrent requests share one CREATE; a failure resets it so the next request retries.
function ensureTable(): Promise<void> {
	tableReady ??= getPool()
		.query(`
			CREATE TABLE IF NOT EXISTS user_avatars (
				user_id text PRIMARY KEY,
				avatar_key text NOT NULL,
				source_uploaded_at timestamptz NOT NULL,
				updated_at timestamptz NOT NULL DEFAULT now()
			);
			CREATE TABLE IF NOT EXISTS avatar_upload_usage (
				user_id text NOT NULL,
				day date NOT NULL DEFAULT current_date,
				requests integer NOT NULL,
				PRIMARY KEY (user_id, day)
			)
		`)
		.then(() => undefined)
		.catch((error) => {
			tableReady = undefined;
			throw error;
		});
	return tableReady;
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let jwksUrlInUse: string | undefined;

// Verifies the Managed Better Auth JWT and returns the user id, or null when it's missing or invalid.
async function verifyUser(authorization: string | undefined): Promise<string | null> {
	const authUrl = process.env.NEON_AUTH_BASE_URL;
	const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
	const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
	if (!authUrl || !jwksUrl || !token) return null;

	if (!jwks || jwksUrlInUse !== jwksUrl) {
		jwks = createRemoteJWKSet(new URL(jwksUrl));
		jwksUrlInUse = jwksUrl;
	}
	const issuer = new URL(authUrl).origin;
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer, audience: issuer, algorithms: ["EdDSA"] });
		return typeof payload.sub === "string" && USER_ID.test(payload.sub) ? payload.sub : null;
	} catch {
		return null;
	}
}

type Vars = { Variables: { userId: string } };

// Signed-in routes: 503 until Managed Better Auth is on for the branch, 401 without a valid JWT.
const requireUser = createMiddleware<Vars>(async (c, next) => {
	if (!process.env.NEON_AUTH_BASE_URL || !process.env.NEON_AUTH_JWKS_URL) {
		return c.json({ error: "Managed Better Auth is not enabled on this branch" }, 503);
	}
	const userId = await verifyUser(c.req.header("authorization"));
	if (!userId) return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
	c.set("userId", userId);
	await next();
});

// Counts one upload URL against the caller's daily limit. Returns false once it's used up.
async function useDailyUploads(userId: string): Promise<boolean> {
	await ensureTable();
	const { rows } = await getPool().query<{ requests: number }>(
		`INSERT INTO avatar_upload_usage (user_id, day, requests) VALUES ($1, current_date, 1)
		 ON CONFLICT (user_id, day) DO UPDATE SET requests = avatar_upload_usage.requests + 1
		 RETURNING requests`,
		[userId],
	);
	return rows[0]!.requests <= DAILY_UPLOADS_PER_USER;
}

function isNotFound(error: unknown): boolean {
	const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

function skipped(bucket: string, key: string, reason: string) {
	return { status: "skipped", bucket, key, reason };
}

async function deleteObject(bucket: string, key: string): Promise<void> {
	await getS3()
		.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
		.catch((error) => console.error("[upload-user-avatar] could not delete an object:", error));
}

// Skips an upload that can't become an avatar, and deletes it so it doesn't stay in the bucket.
async function rejectUpload(bucket: string, key: string, reason: string) {
	await deleteObject(bucket, key);
	return skipped(bucket, key, `${reason} The upload was deleted.`);
}

// Trigger delivery: crop the new upload to a square and save it on the user's row.
async function cropUpload(bucket: string, key: string) {
	const match = /^avatars\/([A-Za-z0-9_-]{1,128})\/[^/]+$/.exec(key);
	if (bucket !== BUCKET || !match) return skipped(bucket, key, "The object is not an avatar upload under avatars/<user-id>/.");
	const userId = match[1]!;

	let object;
	try {
		object = await getS3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
	} catch (error) {
		if (isNotFound(error)) return skipped(bucket, key, "The object was deleted before it could be read.");
		throw error;
	}
	const size = object.ContentLength ?? 0;
	const uploadedAt = object.LastModified ?? new Date();
	if (size === 0) return rejectUpload(bucket, key, "The object is empty.");
	if (size > MAX_IMAGE_BYTES) return rejectUpload(bucket, key, `The image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
	if (!object.Body) throw new Error(`Object Storage returned no body for ${bucket}/${key}`);
	const bytes = await object.Body.transformToByteArray();

	let square: Buffer;
	try {
		const image = sharp(bytes, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS });
		// Check the real format, not the content type the client sent.
		const { format } = await image.metadata();
		if (!format || !ACCEPTED_FORMATS.has(format)) return rejectUpload(bucket, key, "The object is not a JPEG, PNG, or WebP image.");
		// rotate() applies the EXIF orientation, so phone photos aren't sideways.
		square = await image
			.rotate()
			.resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "cover", position: "centre" })
			.jpeg({ quality: 85 })
			.toBuffer();
	} catch (error) {
		if (/pixel limit/i.test(String((error as Error)?.message))) {
			return rejectUpload(bucket, key, `The image is larger than ${MAX_INPUT_PIXELS} pixels.`);
		}
		return rejectUpload(bucket, key, "The object is not an image the function can read.");
	}

	// Write outside the avatars/ prefix, so the trigger doesn't fire again for the output. Each upload
	// gets its own output key, so two uploads that finish out of order can't overwrite each other.
	const uploadId = key.slice(key.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
	const outputKey = `processed-avatars/${userId}/${uploadId}.jpg`;
	await getS3().send(new PutObjectCommand({ Bucket: bucket, Key: outputKey, Body: square, ContentType: "image/jpeg" }));

	// Save the new avatar only if it's newer than the one on the row.
	await ensureTable();
	const { rows } = await getPool().query<{ previous_key: string | null; applied: boolean }>(
		`WITH previous AS (SELECT avatar_key FROM user_avatars WHERE user_id = $1),
		 upsert AS (
		   INSERT INTO user_avatars (user_id, avatar_key, source_uploaded_at, updated_at)
		   VALUES ($1, $2, $3, now())
		   ON CONFLICT (user_id) DO UPDATE SET
		     avatar_key = EXCLUDED.avatar_key,
		     source_uploaded_at = EXCLUDED.source_uploaded_at,
		     updated_at = now()
		   WHERE user_avatars.source_uploaded_at <= EXCLUDED.source_uploaded_at
		   RETURNING 1
		 )
		 SELECT (SELECT avatar_key FROM previous) AS previous_key, EXISTS (SELECT 1 FROM upsert) AS applied`,
		[userId, outputKey, uploadedAt],
	);
	const result = rows[0]!;

	// The original upload isn't needed once it's cropped.
	await deleteObject(bucket, key);
	if (!result.applied) {
		await deleteObject(bucket, outputKey);
		return skipped(bucket, key, "A newer avatar was already saved for this user.");
	}
	if (result.previous_key && result.previous_key !== outputKey) await deleteObject(bucket, result.previous_key);

	return { status: "cropped", userId, key: outputKey, size: square.byteLength };
}

const app = new Hono<Vars>({
	// Collapse "//" so a base URL copied with its trailing slash still matches.
	getPath: (request) => new URL(request.url).pathname.replace(/\/{2,}/g, "/"),
});

app.get("/", (c) =>
	c.json({
		name: "Profile photos as square avatars",
		bucket: BUCKET,
		table: "user_avatars",
		setup: [
			'Follow the README: set auth: true, the avatars bucket, the crop-avatars trigger, and externalPackages: ["sharp"] in neon.ts, then run neon deploy --env .env.local.',
		],
		routes: ROUTES,
	}),
);

app.post(
	"/avatar/upload",
	requireUser,
	zValidator("json", UPLOAD_BODY, (result, c) => {
		if (!result.success) return c.json({ error: result.error.issues[0]?.message ?? BODY_MESSAGE }, 400);
	}),
	async (c) => {
		const userId = c.get("userId");
		const { contentType, contentLength } = c.req.valid("json");
		const extension = UPLOAD_EXTENSIONS[contentType];

		try {
			if (!(await useDailyUploads(userId))) {
				return c.json({ error: `Daily limit of ${DAILY_UPLOADS_PER_USER} uploads reached. Try again tomorrow.` }, 429);
			}
		} catch (error) {
			console.error("[upload-user-avatar] could not check the upload limit:", error);
			return c.json({ error: "Could not create the upload URL" }, 502);
		}

		const key = `avatars/${userId}/${randomUUID()}.${extension}`;
		try {
			// The URL is signed for this exact type and size, so the upload can't be swapped for a larger file.
			const uploadUrl = await getSignedUrl(
				getS3(),
				new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: contentType, ContentLength: contentLength }),
				{ expiresIn: UPLOAD_TTL_SECONDS, signableHeaders: new Set(["content-type", "content-length"]) },
			);
			return c.json(
				{
					key,
					uploadUrl,
					method: "PUT",
					headers: { "content-type": contentType, "content-length": String(contentLength) },
					expiresIn: UPLOAD_TTL_SECONDS,
				},
				201,
			);
		} catch (error) {
			console.error("[upload-user-avatar] could not sign upload:", error);
			return c.json({ error: "Could not create the upload URL" }, 502);
		}
	},
);
app.all("/avatar/upload", (c) => c.body(null, 405, { Allow: "POST" }));

app.get("/avatar", requireUser, async (c) => {
	try {
		await ensureTable();
		const { rows } = await getPool().query<{ avatar_key: string; updated_at: Date }>(
			"SELECT avatar_key, updated_at FROM user_avatars WHERE user_id = $1",
			[c.get("userId")],
		);
		const row = rows[0];
		if (!row) return c.json({ error: "No avatar yet. Upload one with POST /avatar/upload" }, 404);

		const avatarUrl = await getSignedUrl(getS3(), new GetObjectCommand({ Bucket: BUCKET, Key: row.avatar_key }), {
			expiresIn: READ_TTL_SECONDS,
		});
		return c.json({ avatarUrl, expiresIn: READ_TTL_SECONDS, updatedAt: row.updated_at });
	} catch (error) {
		console.error("[upload-user-avatar] could not read avatar:", error);
		return c.json({ error: "Could not read the avatar" }, 502);
	}
});
app.all("/avatar", (c) => c.body(null, 405, { Allow: "GET" }));

// Function Trigger deliveries. parseTriggerDelivery checks the invocation header and body.
app.post("/object", async (c) => {
	const parsed = await parseTriggerDelivery(c.req.raw);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.error === "invalid_body" ? 400 : 401);
	const invocation = parsed.invocation;
	if (invocation.type !== "storage_object_created") {
		return c.json({ error: "This route only handles storage_object_created triggers" }, 400);
	}

	const { bucketName, objectKey } = invocation.data;
	try {
		return c.json(await cropUpload(bucketName, objectKey));
	} catch (error) {
		console.error("[upload-user-avatar] crop failed:", error);
		return c.json({ error: "Could not crop the image" }, 502);
	}
});
app.all("/object", (c) => c.body(null, 405, { Allow: "POST" }));

app.notFound((c) => c.json({ error: "Not found", routes: ROUTES }, 404));

// A malformed JSON body is a bad request, not a server error.
app.onError((error, c) => {
	if (error instanceof HTTPException && error.status === 400) return c.json({ error: BODY_MESSAGE }, 400);
	console.error("[upload-user-avatar] request failed:", error);
	return c.json({ error: "Request failed" }, 500);
});

export default app;
