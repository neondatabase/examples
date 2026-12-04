# Upload profile photos as square avatars

This Neon Function lets a signed-in user upload a profile photo and get back a square avatar. The route checks the caller's [Managed Better Auth](https://neon.com/docs/auth/overview) JWT and returns a presigned upload URL that only writes under `avatars/<user-id>/`. A [storage trigger](https://neon.com/docs/compute/functions/triggers/overview) runs the function after each upload. The function crops the image to a 512 by 512 square, writes it to Object Storage, and saves the avatar on the user's row in a `user_avatars` table in Postgres.

Uploads go straight from the browser to [Neon Object Storage](https://neon.com/docs/storage/overview), so the image bytes never pass through your function. The crop uses [Sharp](https://sharp.pixelplumbing.com/), the image library most Node.js apps use. Sharp runs compiled code, so `neon.ts` lists it in `externalPackages`, which ships the Linux build that Neon Functions need.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new upload-user-avatar
```

The CLI writes `functions/uploaduseravatar/index.ts`, declares the function in `neon.ts`, and installs the template's dependencies.

Replace the `neon.ts` that the CLI created with this file. It keeps the `uploaduseravatar` function entry and adds Managed Better Auth, the `avatars` bucket, the trigger that runs the crop, and the Sharp setting:

```ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  auth: true,
  functions: {
    uploaduseravatar: {
      name: "Upload profile photos as square avatars",
      source: "./functions/uploaduseravatar/index.ts",
      externalPackages: ["sharp"],
    },
  },
  buckets: {
    avatars: { access: "private" },
  },
  triggers: {
    "crop-avatars": {
      type: "storage_object_created",
      function: "uploaduseravatar",
      bucket: "avatars",
      prefix: "avatars/",
      functionPath: "/object",
    },
  },
});
```

Object Storage is available in `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, and `aws-ap-southeast-1`. See [Object Storage](https://neon.com/docs/storage/overview).

## Deploy

```bash
neon deploy --env .env.local
```

The deploy enables Managed Better Auth on the branch, creates the `avatars` bucket, deploys the function, and creates the `crop-avatars` trigger. It also pulls `DATABASE_URL`, the `AWS_*` storage variables, and the `NEON_AUTH_*` variables into `.env.local`.

The function creates the `user_avatars` table the first time it runs, so there is no migration to run.

Set `FUNCTION_URL` to the URL from `neon functions get`, without its trailing slash, and load `.env.local` into your shell for the requests below:

```bash
neon functions get uploaduseravatar
FUNCTION_URL=https://<function-host>   # the printed URL, without the trailing /
set -a; source .env.local; set +a
```

## Try it

Get a JWT for a signed-in user. Managed Better Auth tokens last 15 minutes, so request a new one when you need it. In your app, with the [React SDK](https://neon.com/docs/auth/quick-start/react), call `authClient.token()` and use `data.token`.

To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a JWT. The commands use `jq`. Use a new email address each time you run them, because each address can sign up once:

```bash
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"avatar-test@example.com","password":"a-long-test-password","name":"Avatar Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
```

Ask for an upload URL. Send the file's type and its exact size in bytes. The URL is signed for that size, so the upload can't be a bigger file:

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

`neon dev` serves the function at `http://localhost:8787/`. Uploads to the bucket fire the deployed trigger, not the local function. To run a trigger delivery against the local function, post the delivery body that Neon sends. `neon dev` forwards the `x-neon-trigger-invocation-id` header that the deployed proxy strips from outside callers:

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
| `POST /avatar/upload` | Signed-in user | Takes `{ contentType, contentLength }` and returns `201` with a presigned PUT URL for `avatars/<user-id>/`, valid for 5 minutes and signed for that type and size. Accepts `image/jpeg`, `image/png`, and `image/webp` up to 10 MB. Each user can request 20 upload URLs a day. |
| `GET /avatar` | Signed-in user | Returns a fresh presigned URL for the caller's avatar, valid for 1 hour, or `404` if there is none yet. |
| `POST /object` | Neon trigger only | Crops the new upload to 512 by 512 pixels, writes a JPEG under `processed-avatars/<user-id>/`, updates the row in `user_avatars`, and deletes the original upload and the user's previous avatar. |

</Operations>

A missing or invalid JWT returns `401` and no upload URL. A body with an unsupported `contentType` or a missing or too large `contentLength` returns `400`, and the 21st upload URL in a day returns `429`. Both avatar routes return `503` until Managed Better Auth is on. The trigger returns `200` with `"status": "skipped"` and a reason when the object is not under `avatars/<user-id>/`, is empty, is larger than 10 MB or 50 megapixels, or isn't really a JPEG, PNG, or WebP image, whatever its content type says. A rejected upload is deleted.

## Notes

- The upload URL is signed for one file type and size, so storage refuses an upload with a different `content-length`. Each user can request 20 upload URLs a day (`DAILY_UPLOADS_PER_USER`), counted in `avatar_upload_usage`. Refused requests are counted too, so the count can go past 20.
- The function deletes the original upload once it's cropped, a rejected upload, and the user's previous avatar, so the bucket holds one avatar per user.
- Each upload gets its own output key, and the row only moves to a newer upload. Two uploads that finish out of order can't leave the older photo as the avatar.
- The row stores the object key, not a URL. `GET /avatar` presigns a fresh URL each time.
- The crop keeps the center of the image. To keep the most interesting part instead, such as a face, change `position: "centre"` to `position: sharp.strategy.attention`.
- Sharp's prebuilt Linux build doesn't read HEIC, the default format for iPhone photos. Ask your app to upload JPEG, or convert HEIC in the browser before the upload.
- The avatar is stored in `user_avatars`, keyed by the user's ID as text. To join it to `neon_auth.user`, compare `user_avatars.user_id` with `neon_auth.user.id::text`.
- The trigger doesn't check a user token. It trusts only deliveries that pass `parseTriggerDelivery`.

## Ways to adapt it

- "Add a `GET /avatar/:userId` route that returns another user's avatar URL, and only for users who share a workspace with the caller."
- "Crop to 256 by 256 and also write a 64 by 64 thumbnail, and save both keys on the `user_avatars` row."
- "Skip images smaller than 512 by 512 pixels in the trigger, and save the reason on the `user_avatars` row so the app can ask the user to try again."
