# Resize images to fit your layout

This Neon Function resizes an image from a Neon Object Storage bucket to the width and height you ask for. The first request makes the resized copy with [Sharp](https://sharp.pixelplumbing.com), saves it under a `resized/` prefix in the same bucket, and returns it. Later requests for the same size return the saved copy, and the function makes a new one only when the original image changes.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new resize-images
```

The CLI writes `functions/resizeimages/index.ts`, adds the function to `neon.ts`, lists `RESIZE_FUNCTION_TOKEN` in `.env.example`, and installs the template's dependencies. You set the token's value in `.env.local` in the next section, before you deploy.

Create the bucket that holds your images:

```bash
neon config add bucket images
```

Then add `externalPackages` to the function in `neon.ts`. Sharp ships a compiled binary, so Neon has to copy its Linux build into the deploy instead of bundling it:

```ts
functions: {
  resizeimages: {
    name: "Resize images to fit your layout",
    source: "./functions/resizeimages/index.ts",
    externalPackages: ["sharp"],
    env: { RESIZE_FUNCTION_TOKEN: process.env.RESIZE_FUNCTION_TOKEN! },
  },
},
```

Object Storage is available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview).

## Set the token

Function URLs are public, so the function only answers callers that send a token you choose. Generate one and add it to `.env.local`:

```bash
echo "RESIZE_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `RESIZE_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`, that callers send as `Authorization: Bearer <token>`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Deploy

```bash
neon deploy --env .env.local
```

The deploy creates the bucket, uploads the function, and pulls `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, and `AWS_REGION` into `.env.local`.

## Try it

Upload an image to the bucket:

```bash
neon buckets object put images/photos/cat.jpg --file ./cat.jpg
```

Set `FUNCTION_URL` to the URL from `neon functions get resizeimages`. It ends in `/`, so the query string goes straight after it. Load `.env.local` so the token is in your shell, then ask for a 400 by 300 pixel copy:

```bash
neon functions get resizeimages
FUNCTION_URL=https://<function-host>/   # the printed URL, with its trailing /
set -a; source .env.local; set +a
curl -s -D - -o cat-400.webp \
  -H "authorization: Bearer $RESIZE_FUNCTION_TOKEN" \
  "${FUNCTION_URL}?key=photos/cat.jpg&w=400&h=300&fit=cover"
```

The first response has `x-cache: miss`. Run the same command again and the response has `x-cache: hit`, because the function returned the saved copy.

## Query parameters

| Parameter | Required | Meaning |
| --- | --- | --- |
| `key` | yes | The object key of the image in the bucket, for example `photos/cat.jpg`. |
| `w` | one of `w` or `h` | Width in pixels, from 1 to 4096. |
| `h` | one of `w` or `h` | Height in pixels, from 1 to 4096. |
| `fit` | no | `cover` (default), `contain`, `fill`, `inside`, or `outside`. See the [Sharp fit options](https://sharp.pixelplumbing.com/api-resize#resize). |
| `format` | no | `webp` (default), `jpeg`, `png`, or `avif`. |

Each combination of size, fit, and format gets its own copy under `resized/<key>/<width>x<height>-<fit>.<format>`. A size you leave out shows as `auto`, for example `resized/photos/cat.jpg/autox500-cover.avif`. Keys that start with `resized/` are rejected, so the cache never resizes itself. Each image keeps at most 20 cached sizes. Past that, the function still returns the resized image but doesn't store it, and the response has `x-cache: skip`. Change `MAX_CACHED_SIZES_PER_IMAGE` at the top of the module.

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/` and loads `.env.local`. Requests to the local function read from and write to the same bucket as the deployed one.

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` with no query | Anyone | Returns the route list and whether the token is set. |
| `GET /?key=...&w=...` | Token holders | Returns the resized image. Returns `400` for bad parameters or a key too long to cache, `401` without the token, `404` for a missing key, `413` for a file over 20 MB or an image over 50 megapixels, `422` for a file that is not an image, `502` when storage fails, and `503` until `RESIZE_FUNCTION_TOKEN` is set to at least 32 characters. |

</Operations>

## Notes

- The token is a shared secret. Keep it on your server, and have your server fetch resized images for the browser, or cache them behind your own CDN. Don't put the token in front-end code.
- Images over 50 megapixels are refused before they're decoded, which keeps a small file that claims huge dimensions from exhausting the function's memory. Change `MAX_INPUT_PIXELS` at the top of the module.

## Ways to adapt it

- "Only allow the sizes 320, 640, and 1280 pixels wide, so the cache cannot grow without limit."
- "Replace the bearer token with a Managed Better Auth session, so a signed-in user can request images from the browser."
- "Add a `fill` option that pads the image to the box with a background color."
