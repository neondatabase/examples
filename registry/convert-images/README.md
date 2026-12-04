# Convert uploads to WebP for faster pages

This Neon Function converts every JPEG or PNG that lands in an Object Storage bucket to WebP. A `storage_object_created` Function Trigger calls it after each upload, so your upload path does not change. The WebP file is saved next to the original, and the function records both sizes in Postgres. Your pages can then link to the smaller file.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new convert-images
```

The CLI writes `functions/convertimages/index.ts` and adds the function to `neon.ts`, and installs the template's dependencies.

Create the bucket. This command adds it to `neon.ts`:

```bash
neon config add bucket images
```

Then add the trigger, and add the Sharp setting to the function entry that `neon functions new` wrote. The `functions` block below replaces that entry:

```ts
triggers: {
  "convert-uploads": {
    type: "storage_object_created",
    function: "convertimages",
    bucket: "images",
    functionPath: "/object",
  },
},
functions: {
  convertimages: {
    name: "Convert uploads to WebP for faster pages",
    source: "./functions/convertimages/index.ts",
    externalPackages: ["sharp"],
  },
},
```

Sharp ships a compiled binary, so `externalPackages` copies its Linux build into the deploy instead of bundling it. Set `prefix` on the trigger, for example `prefix: "photos/"`, to convert only one folder in the bucket. Trigger names must be unique on the branch.

Object Storage and Functions are available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview) and [Function Triggers](https://neon.com/docs/functions/triggers).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket and the trigger, uploads the function, and pulls `DATABASE_URL` and the `AWS_*` storage variables into `.env.local`. The function creates its table, `image_conversions`, the first time it runs, so you do not need a migration step.

## Try it

Upload a JPEG:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

The trigger calls the function a few seconds later. The function's response goes to Neon, not to you, and the logs only show each call starting and ending, so check the result in the bucket and the table. List the folder to see the new `.webp` file:

```bash
neon buckets object list images/photos/
```

Then read the row the function wrote, with `psql` (install the PostgreSQL client if you don't have it) and the `DATABASE_URL` in `.env.local`:

```bash
source .env.local
psql "$DATABASE_URL" -c "SELECT key, original_content_type, original_bytes, webp_key, webp_bytes FROM image_conversions"
```

The row's columns:

| Column | Contents |
| --- | --- |
| `key` | The original object, for example `photos/cat.jpg`. |
| `original_bytes`, `original_content_type` | The size and type of the upload. |
| `webp_key`, `webp_bytes` | The WebP copy, `photos/cat.jpg.webp`, and its size. |
| `avif_key`, `avif_bytes` | The AVIF copy, or `null` when AVIF is off. |

Uploading the same version again changes nothing, because the row already has the same ETag. A file that's skipped, such as one that isn't really a JPEG or PNG, gets no `.webp` file and no row. To see the reason for a skip, run the delivery against `neon dev`, as shown in [Run locally](#run-locally): the response includes it.

## Run locally

```bash
neon dev
```

Uploads fire the deployed trigger, not `neon dev`, and if the deployed function handles an upload first, the local call reports it as already done. So upload under a folder the deployed trigger doesn't watch, or test before you deploy, then post the delivery that Neon would send to the URL `neon dev` prints (`http://localhost:8787` by default). `neon dev` forwards the `x-neon-trigger-invocation-id` header that the deployed proxy strips from outside callers:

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
| `POST /object` | Neon trigger only | Converts the new object and records it in `image_conversions`. Requests without a matching `x-neon-trigger-invocation-id` header get `401`. |

</Operations>

`POST /object` returns `200` with `"status": "skipped"` and a reason when the object is not a JPEG or PNG (checked against the file's real format, not its declared type), is empty, is larger than 20 MB or 50 megapixels, can't be read as an image, was deleted before the function read it, or already has a row with the same ETag. Skipped deliveries aren't retried. A storage or database failure returns `502`, which Neon retries.

## Notes

- The function converts only `images` bucket objects. Change `BUCKET` in `functions/convertimages/index.ts` to use another bucket, and change the trigger to match.
- The WebP name is the original key with `.webp` added, so `photo.jpg` and `photo.png` in the same folder produce different files.
- Turn on AVIF by setting `CONVERT_AVIF` to `true` in `functions/convertimages/index.ts`. Both sizes are recorded when it is on. AVIF encoding takes several times the memory of WebP, so images over 12 megapixels (`MAX_AVIF_PIXELS`) get WebP only.
- Images over 50 megapixels (`MAX_INPUT_PIXELS`) are skipped before they're decoded, so a small file that claims huge dimensions can't exhaust the function's memory.
- Objects whose key ends in `.webp` or `.avif` are skipped, so the function doesn't convert its own output, whatever content type they were uploaded with. So are keys under `resized/`, `thumbnails/`, and `processed-avatars/`, the outputs of the other image templates. If you use this template with `make-thumbnails` in the same bucket, give each trigger its own `prefix`, such as `photos/`, so neither processes the other's files.

## Ways to adapt it

- "Also write AVIF files, and record their sizes in the same row."
- "Convert only the files in the `products/` folder, and keep the original when the WebP is bigger."
- "Serve the WebP file from my pages with a `<picture>` element that falls back to the original."
