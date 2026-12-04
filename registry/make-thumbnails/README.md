# Make thumbnails for uploaded images

This Neon Function writes thumbnails for every image that lands in an Object Storage bucket. A `storage_object_created` Function Trigger calls it after each upload, so your upload path does not change. The function makes one WebP thumbnail at each width you set, saves them under a `thumbnails/` prefix, and records each one in Postgres. Your app can then show the right size for each place on the page.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new make-thumbnails
```

The CLI writes `functions/makethumbnails/index.ts` and adds the function to `neon.ts`, and installs the template's dependencies.

Create the bucket. This command adds it to `neon.ts`:

```bash
neon config add bucket images
```

Then add the trigger, and add the Sharp setting to the function entry that `neon functions new` wrote. The `functions` block below replaces that entry:

```ts
triggers: {
  "make-thumbnails": {
    type: "storage_object_created",
    function: "makethumbnails",
    bucket: "images",
    functionPath: "/object",
  },
},
functions: {
  makethumbnails: {
    name: "Make thumbnails for uploaded images",
    source: "./functions/makethumbnails/index.ts",
    externalPackages: ["sharp"],
  },
},
```

Sharp ships a compiled binary, so `externalPackages` copies its Linux build into the deploy instead of bundling it. Set `prefix` on the trigger, for example `prefix: "photos/"`, to make thumbnails for only one folder in the bucket.

Object Storage and Functions are available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview) and [Function Triggers](https://neon.com/docs/functions/triggers).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket and the trigger, uploads the function, and pulls `DATABASE_URL` and the `AWS_*` storage variables into `.env.local`. The function creates its table, `image_thumbnails`, the first time it runs, so you do not need a migration step.

## Try it

Upload a photo:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

The trigger calls the function a few seconds later. The function's response goes to Neon, not to you, and the logs only show each call starting and ending, so check the result in the bucket and the table. List the thumbnails:

```bash
neon buckets object list images/thumbnails/128/photos/
neon buckets object list images/thumbnails/512/photos/
neon buckets object list images/thumbnails/1024/photos/
```

Then read the rows, with `psql` (install the PostgreSQL client if you don't have it) and the `DATABASE_URL` in `.env.local`:

```bash
source .env.local
psql "$DATABASE_URL" -c "SELECT key, width, thumbnail_key, thumbnail_width, thumbnail_height FROM image_thumbnails"
```

The function writes three thumbnails, at 128, 512, and 1024 pixels wide, with the same path under the thumbnail prefix:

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
| `thumbnail_width`, `thumbnail_height` | The size of the thumbnail. A small original is not enlarged, so its thumbnail can be narrower than the requested width. |
| `thumbnail_bytes`, `etag` | The thumbnail size, and the version of the original it was made from. |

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
  -d '{"version":1,"invocation_id":"local-dev","trigger":{"type":"storage_object_created","id":"trigger-local","name":"make-thumbnails"},"data":{"bucket_name":"images","object_key":"photos/cat.jpg"}}'
```

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` | Anyone | Returns the route list and the table name. |
| `POST /object` | Neon trigger only | Writes the thumbnails for the new object and records them in `image_thumbnails`. Requests without a matching `x-neon-trigger-invocation-id` header get `401`. |

</Operations>

`POST /object` returns `200` with `"status": "skipped"` and a reason when the object is under `thumbnails/` or another image template's output, is not really a JPEG, PNG, GIF, or WebP image (checked against the file's real format), is empty, is larger than 20 MB or 50 megapixels, can't be read, was deleted before the function read it, or already has thumbnails for that version. Skipped deliveries aren't retried. A storage or database failure returns `502`, which Neon retries.

## Notes

- The function makes thumbnails only for `images` bucket objects. Change `BUCKET` in `functions/makethumbnails/index.ts` to use another bucket, and change the trigger to match.
- Change `THUMBNAIL_WIDTHS` in `functions/makethumbnails/index.ts` to make other sizes. Objects that were already uploaded keep their old thumbnails until they are uploaded again.
- Overwriting an object changes its ETag, so the next upload of that key makes thumbnails again and replaces the rows.
- Uploads under `thumbnails/` are skipped, so the function does not make thumbnails of its own output. So are keys under `resized/` and `processed-avatars/`, and WebP or AVIF copies made by `convert-images` (`photo.jpg.webp`), the outputs of the other image templates. If you use this template with `convert-images` in the same bucket, give each trigger its own `prefix`, such as `photos/`, so neither processes the other's files.
- Images over 50 megapixels (`MAX_INPUT_PIXELS`) and files Sharp can't read are skipped with `200` before they're decoded, so they aren't retried and a small file that claims huge dimensions can't exhaust the function's memory.

## Ways to adapt it

- "Make a square 256 pixel thumbnail with the subject centered, and a 1024 pixel wide copy for the lightbox."
- "Also make JPEG thumbnails, for email clients that do not show WebP."
- "Keep the list of widths in a Postgres table, so you can change the sizes without redeploying."
