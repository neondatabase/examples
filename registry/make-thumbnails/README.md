# Make thumbnails for uploaded images

This Neon Function writes thumbnails for each image uploaded to an Object Storage bucket. A `storage_object_created` Function Trigger calls it after each upload, so your upload code doesn't change. The function makes one WebP thumbnail at each width you set, saves the thumbnails under a `thumbnails/` prefix, and records each one in Postgres. Your app can then show the right size in each place on the page. The function uses [Hono](https://hono.dev) and Sharp.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new make-thumbnails
```

The CLI writes `functions/makethumbnails/index.ts` and installs the template's dependencies. It also adds the function, the `images` bucket, and the `make-thumbnails` trigger to `neon.ts`.

Sharp ships a compiled binary. `externalPackages` copies its Linux build into the deploy instead of bundling it. The CLI doesn't copy this setting from the template, so add it to the `makethumbnails` entry in `neon.ts`:

```ts
externalPackages: ["sharp"],
```

To make thumbnails for only one folder in the bucket, set `prefix` on the trigger in `neon.ts`, for example `prefix: "photos/"`.

Object Storage and Functions are available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview) and [Function Triggers](https://neon.com/docs/compute/functions/triggers/overview).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket and the trigger and uploads the function. It then pulls `DATABASE_URL` and the `AWS_*` storage variables into `.env.local`. The function creates its `image_thumbnails` table the first time it runs, so you don't need a migration.

## Try it

Upload a photo:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

The trigger calls the function a few seconds later. The function's response goes to Neon, not to you, so check the bucket and the table for the result. List the thumbnails:

```bash
neon buckets object list images/thumbnails/128/photos/
neon buckets object list images/thumbnails/512/photos/
neon buckets object list images/thumbnails/1024/photos/
```

Then read the rows. This uses `psql` and the `DATABASE_URL` in `.env.local`:

```bash
source .env.local
psql "$DATABASE_URL" -c "SELECT key, width, thumbnail_key, thumbnail_width, thumbnail_height FROM image_thumbnails"
```

The function writes three thumbnails, at 128, 512, and 1024 pixels wide. Each one keeps the original's path under the thumbnail prefix:

```text
thumbnails/128/photos/cat.jpg.webp
thumbnails/512/photos/cat.jpg.webp
thumbnails/1024/photos/cat.jpg.webp
```

The table has one row per original and width:

| Column | Contents |
| --- | --- |
| `key`, `width` | The original object and the requested width. The primary key is `bucket`, `key`, and `width`. |
| `thumbnail_key` | The thumbnail object. |
| `thumbnail_width`, `thumbnail_height` | The size of the thumbnail. The function doesn't enlarge a small original, so its thumbnail can be narrower than the requested width. |
| `thumbnail_bytes`, `etag` | The thumbnail size, and the version of the original it was made from. |

If you upload the same file again, the function skips it, because the rows already have its ETag. A skipped file gets no thumbnails and no rows. To see why a file was skipped, send the delivery to `neon dev`, as [Run locally](#run-locally) shows. The response includes the reason.

## Run locally

```bash
neon dev
```

Uploads fire the deployed trigger, not `neon dev`. If the deployed function makes the thumbnails first, the local call reports that the file already has thumbnails. So upload under a folder the deployed trigger doesn't watch, or test before you deploy.

Then post the delivery that Neon would send to the URL `neon dev` prints. The default is `http://localhost:8787`. The deployed function never sees an `x-neon-trigger-invocation-id` header from outside callers, but `neon dev` passes it through:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg

curl -X POST http://localhost:8787/object \
  -H 'content-type: application/json' \
  -H 'x-neon-trigger-invocation-id: local-dev' \
  -d '{"version":1,"invocation_id":"local-dev","trigger":{"type":"storage_object_created","id":"trigger-local","name":"make-thumbnails"},"data":{"bucket_name":"images","object_key":"photos/cat.jpg"}}'
```

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` | Anyone | Returns the route list and the table name. |
| `POST /object` | Neon trigger only | Writes the thumbnails for the new object and records them in `image_thumbnails`. |

</Operations>

`POST /object` returns `200` with `"status": "skipped"` and a `reason` when it doesn't make thumbnails. That happens when the object:

- isn't a JPEG, PNG, GIF, or WebP image. The function checks the file's real format, not its declared type.
- is empty, larger than 20 MB, or larger than 50 megapixels.
- can't be read as an image.
- was deleted before the function read it.
- already has thumbnails for that version.
- is in another bucket, is under `thumbnails/`, or is the output of another image template.

Neon doesn't retry a `200`, so a skipped file isn't retried.

## Errors

| Status | When |
| --- | --- |
| `400` | The trigger payload is invalid, or the trigger isn't a `storage_object_created` trigger. |
| `401` | The `x-neon-trigger-invocation-id` header is missing or doesn't match the payload's `invocation_id`. |
| `404` | The path isn't a route. The body lists the routes. |
| `405` | The method isn't allowed on `/` or `/object`. The `Allow` header names the method to use. |
| `502` | Object Storage or Postgres failed. Neon retries the delivery. |

## Notes

- The function makes thumbnails only for objects in the `images` bucket. To use another bucket, change `BUCKET` in `functions/makethumbnails/index.ts` and change the trigger to match.
- To make other sizes, change `THUMBNAIL_WIDTHS` in `functions/makethumbnails/index.ts`. Objects you already uploaded keep their old thumbnails until you upload them again.
- Overwriting an object changes its ETag. The next upload of that key makes new thumbnails and replaces the rows.
- The function applies the EXIF orientation, so a photo taken sideways gets an upright thumbnail.
- The function skips uploads under `thumbnails/`, so it doesn't make thumbnails of its own output. It also skips keys under `resized/` and `processed-avatars/`, and the WebP and AVIF copies that `convert-images` writes, such as `photo.jpg.webp`. If you use this template with `convert-images` in the same bucket, give each trigger its own `prefix`, such as `photos/`, so neither processes the other's files.
- The function skips images over 50 megapixels before it decodes them, so a small file that claims huge dimensions can't exhaust the function's memory. `MAX_INPUT_PIXELS` sets that limit.

## Ways to adapt it

- "Make a square 256 pixel thumbnail with the subject centered, and a 1024 pixel wide copy for the lightbox."
- "Also make JPEG thumbnails, for email clients that do not show WebP."
- "Keep the list of widths in a Postgres table, so you can change the sizes without redeploying."
