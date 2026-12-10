# Upload profile photos as square avatars

This Neon Function lets a signed-in user upload a profile photo and get back a square avatar. The upload route checks the caller's [Managed Better Auth](https://neon.com/docs/auth/overview) JWT and returns a presigned upload URL that only writes under `avatars/<user-id>/`. A [storage trigger](https://neon.com/docs/compute/functions/triggers/overview) runs the function after each upload. The function crops the image to a 512 by 512 square, writes it to Object Storage, and saves the avatar's key on the user's row in a `user_avatars` table in Postgres.

The browser uploads straight to [Neon Object Storage](https://neon.com/docs/storage/overview), so the image bytes never pass through your function. The function uses [Hono](https://hono.dev), zod, [jose](https://github.com/panva/jose) for JWT checks, and [Sharp](https://sharp.pixelplumbing.com/) for the crop.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new upload-user-avatar
```

The CLI writes `functions/uploaduseravatar/index.ts` and installs the template's dependencies. It also adds the function, the `avatars` bucket, and the `crop-avatars` trigger to `neon.ts`, and sets `auth: true` to turn on Managed Better Auth.

Sharp ships a compiled binary. `externalPackages` copies its Linux build into the deploy instead of bundling it. The CLI doesn't copy this setting from the template, so add it to the `uploaduseravatar` entry in `neon.ts`:

```ts
externalPackages: ["sharp"],
```

Object Storage and Functions are available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy turns on Managed Better Auth for the branch, creates the `avatars` bucket, deploys the function, and creates the `crop-avatars` trigger. It then pulls `DATABASE_URL`, the `AWS_*` storage variables, and the `NEON_AUTH_*` variables into `.env.local`. The function creates its tables the first time it runs, so you don't need a migration.

Set `FUNCTION_URL` to the URL that `neon functions get` prints, without its trailing slash. Then load `.env.local` into your shell for the requests below:

```bash
neon functions get uploaduseravatar
FUNCTION_URL=https://<function-host>
set -a; source .env.local; set +a
```

## Try it

Get a JWT for a signed-in user. Managed Better Auth tokens last 15 minutes, so request a new one when yours expires. In your app, call `authClient.token()` from the [React SDK](https://neon.com/docs/auth/quick-start/react) and use `data.token`.

To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a JWT. The commands use `jq`. Each email address can sign up once, so use a new one each time:

```bash
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"avatar-test@example.com","password":"a-long-test-password","name":"Avatar Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
```

Ask for an upload URL. Send the file's type and its exact size in bytes:

```bash
SIZE=$(wc -c < ./photo.jpg | tr -d ' ')
curl -s "$FUNCTION_URL/avatar/upload" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"contentType\":\"image/jpeg\",\"contentLength\":$SIZE}"
```

The response is a `201` with a presigned URL that expires in 5 minutes:

```json
{
  "key": "avatars/860dc360-609f-4b7d-9e70-ec93fe6414d3/6f0d7a1e-3c2b-4e1a-9a4d-2b8f1c0d9e7a.jpg",
  "uploadUrl": "https://br-....storage...",
  "method": "PUT",
  "headers": { "content-type": "image/jpeg", "content-length": "48213" },
  "expiresIn": 300
}
```

Upload the image to the presigned URL. `curl --data-binary` sends the file's size as `content-length`, which must match the size you asked for:

```bash
curl -X PUT "<uploadUrl>" \
  -H 'content-type: image/jpeg' \
  --data-binary @./photo.jpg
```

The trigger calls the function a few seconds later. Read the avatar back with the same token:

```bash
curl -s "$FUNCTION_URL/avatar" -H "authorization: Bearer $TOKEN"
```

```json
{
  "avatarUrl": "https://br-....storage...",
  "expiresIn": 3600,
  "updatedAt": "2026-11-28T12:00:00.000Z"
}
```

Open `avatarUrl` in a browser to see the square image.

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. Uploads fire the deployed trigger, not the local function. To send a trigger delivery to the local function, post the body that Neon sends. The deployed function never sees an `x-neon-trigger-invocation-id` header from outside callers, but `neon dev` passes it through:

```bash
curl -X POST http://localhost:8787/object \
  -H 'content-type: application/json' \
  -H 'x-neon-trigger-invocation-id: local-dev' \
  -d '{"version":1,"invocation_id":"local-dev","trigger":{"type":"storage_object_created","id":"trigger-local","name":"crop-avatars"},"data":{"bucket_name":"avatars","object_key":"avatars/<user-id>/photo.jpg"}}'
```

The object must exist in the bucket for the function to read it.

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` | Anyone | Returns the route list and the setup steps. |
| `POST /avatar/upload` | Signed-in user | Takes `{ contentType, contentLength }` and returns `201` with a presigned PUT URL under `avatars/<user-id>/`. The URL is valid for 5 minutes and signed for that type and size. Accepts `image/jpeg`, `image/png`, and `image/webp` up to 10 MB. |
| `GET /avatar` | Signed-in user | Returns a fresh presigned URL for the caller's avatar, valid for 1 hour. |
| `POST /object` | Neon trigger only | Crops the new upload to 512 by 512 pixels and writes a JPEG under `processed-avatars/<user-id>/`. It then updates the row in `user_avatars` and deletes the original upload and the user's previous avatar. |

</Operations>

The trigger returns `200` with `"status": "skipped"` and a `reason` when it doesn't crop the object. That happens when the object:

- isn't under `avatars/<user-id>/`.
- is empty, larger than 10 MB, or larger than 50 megapixels.
- isn't really a JPEG, PNG, or WebP image, whatever its content type says, or can't be read.
- was deleted before the function read it.
- is older than the avatar already on the user's row.

The function deletes each rejected upload. Neon doesn't retry a `200`.

## Errors

| Status | When |
| --- | --- |
| `400` | The upload body isn't JSON, `contentType` isn't `image/jpeg`, `image/png`, or `image/webp`, or `contentLength` is missing, not an integer, or over 10 MB. On `POST /object`, the trigger payload is invalid. |
| `401` | The JWT is missing, expired, or invalid. On `POST /object`, the `x-neon-trigger-invocation-id` header is missing or doesn't match the payload. |
| `404` | `GET /avatar` before the user has an avatar, or a path that isn't a route. |
| `405` | The method isn't allowed on the route. The `Allow` header names the method to use. |
| `429` | The user already requested 20 upload URLs today, in UTC. |
| `502` | Object Storage or Postgres failed. On `POST /object`, Neon retries the delivery. |
| `503` | Managed Better Auth isn't set up on the branch. Set `auth: true` in `neon.ts`, then run `neon deploy`. |

## Notes

- Storage refuses an upload whose `content-length` or `content-type` differs from the ones the URL was signed for.
- Each user can request 20 upload URLs a day. `DAILY_UPLOADS_PER_USER` sets the limit, and the `avatar_upload_usage` table holds the count. Refused requests count too, so the count can go past 20.
- The function deletes the original upload once it's cropped, each rejected upload, and the user's previous avatar, so the bucket holds one avatar per user.
- Each upload gets its own output key, and the row only moves to a newer upload. "Newer" uses the upload's `LastModified` time, which has one-second resolution, so of two uploads in the same second, the one processed last wins.
- The row stores the object key, not a URL. `GET /avatar` presigns a fresh URL each time.
- The function applies the EXIF orientation, so a photo taken sideways gets an upright avatar.
- The crop keeps the center of the image. To keep the most interesting part instead, such as a face, change `position: "centre"` to `position: sharp.strategy.attention`.
- Sharp's prebuilt Linux build doesn't read HEIC, the default format for iPhone photos. Have your app upload JPEG, or convert HEIC in the browser before the upload.
- `user_avatars` is keyed by the user's ID as text. To join it to `neon_auth.user`, compare `user_avatars.user_id` with `neon_auth.user.id::text`.
- The trigger route doesn't check a user token. It only accepts deliveries that pass `parseTriggerDelivery`.

## Ways to adapt it

- "Add a `GET /avatar/:userId` route that returns another user's avatar URL, and only for users who share a workspace with the caller."
- "Crop to 256 by 256 and also write a 64 by 64 thumbnail, and save both keys on the `user_avatars` row."
- "Skip images smaller than 512 by 512 pixels in the trigger, and save the reason on the `user_avatars` row so the app can ask the user to try again."
