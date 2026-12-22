# Convert uploads to WebP for faster pages

This Neon Function converts each JPEG or PNG uploaded to an Object Storage bucket to WebP. A `storage_object_created` Function Trigger calls it after each upload, so your upload code doesn't change. The function saves the WebP file next to the original and records both sizes in Postgres. Your pages can then link to the smaller file. The function uses [Hono](https://hono.dev) and Sharp.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new convert-images
```

The CLI writes `functions/convertimages/index.ts` and installs the template's dependencies. It also adds the function, the `images` bucket, and the `convert-uploads` trigger to `neon.ts`.

Sharp ships a compiled binary. `externalPackages` copies its Linux build into the deploy instead of bundling it. The CLI doesn't copy this setting from the template, so add it to the `convertimages` entry in `neon.ts`:

```ts
externalPackages: ["sharp"],
```

To convert only one folder in the bucket, set `prefix` on the trigger in `neon.ts`, for example `prefix: "photos/"`. Trigger names must be unique on the branch.

Object Storage and Functions are available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview) and [Function Triggers](https://neon.com/docs/compute/functions/triggers/overview).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket and the trigger and uploads the function. It then pulls `DATABASE_URL` and the `AWS_*` storage variables into `.env.local`. The function creates its `image_conversions` table the first time it runs, so you don't need a migration.

## Try it

Upload a JPEG:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

The trigger calls the function a few seconds later. The function's response goes to Neon, not to you, so check the bucket and the table for the result. List the folder to see the new `.webp` file:

```bash
neon buckets object list images/photos/
```

Then read the row the function wrote. This uses `psql` and the `DATABASE_URL` in `.env.local`:

```bash
source .env.local
psql "$DATABASE_URL" -c "SELECT key, original_content_type, original_bytes, webp_key, webp_bytes FROM image_conversions"
```

The row has these columns:

| Column | Contents |
| --- | --- |
| `key` | The original object, for example `photos/cat.jpg`. |
| `original_bytes`, `original_content_type` | The size and type of the upload. |
| `webp_key`, `webp_bytes` | The WebP copy, `photos/cat.jpg.webp`, and its size. |
| `avif_key`, `avif_bytes` | The AVIF copy, or `null` when AVIF is off. |

If you upload the same file again, the function skips it, because the row already has its ETag. A skipped file gets no `.webp` file and no row. To see why a file was skipped, send the delivery to `neon dev`, as [Run locally](#run-locally) shows. The response includes the reason.

## Run locally

```bash
neon dev
```

Uploads fire the deployed trigger, not `neon dev`. If the deployed function converts an upload first, the local call reports that the file is already converted. So upload under a folder the deployed trigger doesn't watch, or test before you deploy.

Then post the delivery that Neon would send to the URL `neon dev` prints. The default is `http://localhost:8787`. The deployed function never sees an `x-neon-trigger-invocation-id` header from outside callers, but `neon dev` passes it through:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg

curl -X POST http://localhost:8787/object \
  -H 'content-type: application/json' \
  -H 'x-neon-trigger-invocation-id: local-dev' \
  -d '{"version":1,"invocation_id":"local-dev","trigger":{"type":"storage_object_created","id":"trigger-local","name":"convert-uploads"},"data":{"bucket_name":"images","object_key":"photos/cat.jpg"}}'
```

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` | Anyone | Returns the route list and the table name. |
| `POST /object` | Neon trigger only | Converts the new object and records it in `image_conversions`. |

</Operations>

`POST /object` returns `200` with `"status": "skipped"` and a `reason` when it doesn't convert the object. That happens when the object:

- isn't a JPEG or PNG. The function checks the file's real format, not its declared type.
- is empty, larger than 20 MB, or larger than 50 megapixels.
- can't be read as an image.
- was deleted before the function read it.
- already has a row with the same ETag.
- is in another bucket, ends in `.webp` or `.avif`, or is the output of an image template.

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

- The function converts only objects in the `images` bucket. To use another bucket, change `BUCKET` in `functions/convertimages/index.ts` and change the trigger to match.
- The WebP name is the original key with `.webp` added. So `photo.jpg` and `photo.png` in the same folder produce different files.
- To turn on AVIF, set `CONVERT_AVIF` to `true` in `functions/convertimages/index.ts`. The row then records both sizes. AVIF encoding takes several times the memory of WebP, so images over 12 megapixels get WebP only. `MAX_AVIF_PIXELS` sets that limit.
- The function skips images over 50 megapixels before it decodes them, so a small file that claims huge dimensions can't exhaust the function's memory. `MAX_INPUT_PIXELS` sets that limit.
- The function skips keys that end in `.webp` or `.avif`, whatever their content type, so it doesn't convert its own output. It also skips keys under `resized/`, `thumbnails/`, and `processed-avatars/`, where the other image templates write. If you use this template with `make-thumbnails` in the same bucket, give each trigger its own `prefix`, such as `photos/`, so neither processes the other's files.

## Ways to adapt it

- "Also write AVIF files, and record their sizes in the same row."
- "Convert only the files in the `products/` folder, and keep the original when the WebP is bigger."
- "Serve the WebP file from my pages with a `<picture>` element that falls back to the original."
