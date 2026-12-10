# Resize images to fit your layout

This Neon Function resizes an image from a Neon Object Storage bucket to the width and height you ask for. The first request makes the resized copy with [Sharp](https://sharp.pixelplumbing.com), saves it under a `resized/` prefix in the same bucket, and returns it. Later requests for the same size return the saved copy. The function makes a new copy only when the original image changes. It uses [Hono](https://hono.dev), [zod](https://zod.dev), and Sharp.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new resize-images
```

The CLI writes `functions/resizeimages/index.ts`, adds the function and the `images` bucket to `neon.ts`, lists `RESIZE_FUNCTION_TOKEN` in `.env.example`, and installs the template's dependencies. You set the token in `.env.local` in the next section, before you deploy.

Sharp ships a compiled binary, so the deploy must copy Sharp's Linux build instead of bundling it. That's what `externalPackages` does. The CLI can't copy this setting from the template, so add it to the `resizeimages` entry in `neon.ts`:

```ts
externalPackages: ["sharp"],
```

Object Storage is available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview).

## Set the token

Function URLs are public, so the function answers only callers that send a token you choose. Generate one and add it to `.env.local`:

```bash
echo "RESIZE_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `RESIZE_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`. Callers send it as `Authorization: Bearer <token>`. Neon Function URLs are public, so the function requires the token.

</EnvironmentVariables>

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket and uploads the function. It also pulls `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, and `AWS_REGION` into `.env.local`.

## Try it

Upload an image to the bucket:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

Set `FUNCTION_URL` to the URL from `neon functions get resizeimages`. The URL ends in `/`, so the query string goes right after it. Load `.env.local` so the token is in your shell, then ask for a 400 by 300 pixel copy:

```bash
neon functions get resizeimages
FUNCTION_URL=https://<function-host>/   # the printed URL, with its trailing /
set -a; source .env.local; set +a
curl -s -D - -o cat-400.webp \
  -H "authorization: Bearer $RESIZE_FUNCTION_TOKEN" \
  "${FUNCTION_URL}?key=photos/cat.jpg&w=400&h=300&fit=cover"
```

The first response has `x-cache: miss`. Run the same command again, and the response has `x-cache: hit`, because the function returned the saved copy.

## Query parameters

| Parameter | Required | Meaning |
| --- | --- | --- |
| `key` | yes | The object key of the image in the bucket, for example `photos/cat.jpg`. |
| `w` | one of `w` or `h` | Width in pixels, from 1 to 4096. |
| `h` | one of `w` or `h` | Height in pixels, from 1 to 4096. |
| `fit` | no | `cover` (default), `contain`, `fill`, `inside`, or `outside`. See the [Sharp fit options](https://sharp.pixelplumbing.com/api-resize#resize). |
| `format` | no | `webp` (default), `jpeg`, `png`, or `avif`. |

Each combination of size, fit, and format gets its own copy under `resized/<key>/<width>x<height>-<fit>.<format>`. A size you leave out shows as `auto`, for example `resized/photos/cat.jpg/autox500-cover.avif`. The function rejects keys that start with `resized/`, so it never resizes its own cached copies.

Each image keeps at most 20 cached sizes. Past that, the function still returns the resized image but doesn't store it, and the response has `x-cache: skip`. To change the limit, edit `MAX_CACHED_SIZES_PER_IMAGE` at the top of `functions/resizeimages/index.ts`.

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/` and loads `.env.local`. The local function reads from and writes to the same bucket as the deployed one.

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` with no query | Anyone | Returns the route list and whether the token is set. |
| `GET /?key=...&w=...` | Token holders | Returns the resized image. |

</Operations>

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | A query parameter is missing or out of range, `key` has a `..` segment or starts with `resized/`, or the key is too long to cache a resized copy. |
| `401` | The token is missing or wrong. |
| `404` | No image has that key, or the path isn't `/`. |
| `405` | The request used a method other than `GET`. The `Allow` header says `GET`. |
| `413` | The file is larger than 20 MB, or the image is larger than 50 megapixels. |
| `422` | The file isn't an image that Sharp can read. |
| `502` | Object Storage failed. The logs have the cause. |
| `503` | `RESIZE_FUNCTION_TOKEN` is shorter than 32 characters. Set it in `.env.local` and run `neon deploy --env .env.local`. |

## Notes

- The token is a shared secret. Keep it on your server. Have your server fetch resized images for the browser, or put your own CDN in front of the function. Don't put the token in front-end code.
- The function applies the image's EXIF orientation, so a rotated phone photo comes out upright.
- The function reads an image's dimensions before it decodes the pixels, and it refuses an image over 50 megapixels. That stops a small file that claims huge dimensions from using up the function's memory. To change the limit, edit `MAX_INPUT_PIXELS` at the top of `functions/resizeimages/index.ts`.

## Ways to adapt it

- "Only allow the sizes 320, 640, and 1280 pixels wide, so the cache cannot grow without limit."
- "Replace the bearer token with a Managed Better Auth session, so a signed-in user can request images from the browser."
- "Add a `fill` option that pads the image to the box with a background color."
