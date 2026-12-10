# Show live notifications with Realtime

This Neon Function inserts notifications into Postgres and pushes them to each user's open app with [Neon Realtime](https://neon.com/docs/realtime/overview). It uses [Hono](https://hono.dev) for routing, zod for validation, [jose](https://github.com/panva/jose) for JWT checks, and the Neon Realtime SDK for live queries. The app subscribes to a live SQL query for the signed-in user's unread notifications. A new row appears in the open app without a refresh, and a row the user marks as read leaves the list the same way.

Your backend, or any other function, calls `POST /notify` to create a notification. The browser signs in with [Managed Better Auth](https://neon.com/docs/auth/overview) and calls `POST /subscribe` for a sealed query. Then it subscribes to that query with the Realtime client. The function checks the user's JWT first, so each user sees only their own rows.

Realtime is in beta. It needs Postgres 18, and the tables it reads can't have row-level security.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new show-live-notifications
```

The CLI writes `functions/showlivenotification/index.ts`. It turns on Managed Better Auth and Realtime in `neon.ts`, declares the function there, and installs the template's dependencies.

## Turn on Realtime

Neon doesn't inject `NEON_REALTIME_SECRET` into functions, and the secret exists only after you turn Realtime on. Turn Realtime on with the origin your app runs on, then pull its variables before the first deploy. Leave Auth out of this pull, because Auth doesn't exist until the deploy:

```bash
neon realtime enable --allowed-origin http://localhost:5173
neon env pull --service postgres --service realtime
```

Add a token that your backend sends to `POST /notify`:

```bash
echo "NOTIFY_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

Keep `NEON_REALTIME_SECRET` on the server. Anyone with the secret can seal any query on the branch.

## Deploy

```bash
neon deploy --env .env.local
```

The deploy turns on Managed Better Auth, deploys the function, and adds the `NEON_AUTH_*` variables to `.env.local` next to the Realtime ones. The function creates the `notifications` table the first time a route uses it.

Set `FUNCTION_URL` to the URL from `neon functions get`, without its trailing slash. Then load `.env.local` into your shell for the requests below:

```bash
neon functions get showlivenotification
FUNCTION_URL=https://<function-host>   # the printed URL, without the trailing /
set -a; source .env.local; set +a
```

## Try it

A sign-up from the API needs an `Origin` that your Auth settings trust. Add one, sign up a test user, and exchange the session cookie for a JWT. The JWT lasts 15 minutes, and its `sub` claim is the user ID:

```bash
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"notify-test@example.com","password":"a-long-test-password","name":"Notify Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
USER_ID=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/get-session" -H 'origin: http://localhost:3000' | jq -r .user.id)
```

Insert a notification for that user:

```bash
curl -s "$FUNCTION_URL/notify" \
  -H "authorization: Bearer $NOTIFY_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"userId\":\"$USER_ID\",\"title\":\"Build finished\",\"body\":\"Deploy 42 is live\"}"
```

The response is a `201` with the new row's `id` and the ID of the transaction that wrote it, `txid`:

```json
{
  "id": "5b7c2e0a-6f3d-4a51-9d2e-0c1f8a7b3e21",
  "txid": "4417"
}
```

Get a sealed query for the signed-in user. In your app, get the JWT from the [Managed Better Auth SDK](https://neon.com/docs/auth/quick-start/react) with `authClient.token()`:

```bash
curl -s -X POST "$FUNCTION_URL/subscribe" \
  -H "authorization: Bearer $TOKEN"
```

The response is the sealed query, with `capability`, `expiresAt`, and `queryFingerprint`. Pass it to the Realtime client, as the next section shows.

## Use it in your app

The browser calls the function with the user's JWT, then subscribes to the sealed query with the Realtime client:

```ts
import { createRealtimeClient } from "@neon/realtime/client";

const realtime = createRealtimeClient({ url: import.meta.env.VITE_NEON_REALTIME_URL });

export async function watchNotifications(token: string, render: (rows: unknown[]) => void) {
  const sealed = await fetch(`${FUNCTION_URL}/subscribe`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  }).then((res) => res.json());

  const subscription = realtime.subscribe(sealed);
  subscription.onChange((snapshot) => render(snapshot.data ?? []));
  return subscription;
}

export async function markRead(token: string, id: string) {
  await fetch(`${FUNCTION_URL}/mark-read`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
}
```

`VITE_NEON_REALTIME_URL` is the `NEON_REALTIME_URL` value from `.env.local`. Expose only that URL to the browser. Never put `NEON_REALTIME_SECRET` in front-end code.

A sealed query expires after about 60 seconds. For a session that stays open longer, call `POST /subscribe` again before `expiresAt`, and pass the new sealed query to `subscription.renew()`.

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. It uses the Realtime values in `.env.local`, so the local function seals queries for the same branch.

## Routes

<Operations>

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /` | Anyone | Returns the route list and whether the Realtime secret is set. |
| `POST /notify` | Backend, with `NOTIFY_FUNCTION_TOKEN` | Takes `{ userId, title, body }` and inserts an unread notification. Returns `201` with the `id` and `txid`. |
| `POST /subscribe` | Signed-in user | Returns a sealed live query for the caller's 50 newest unread notifications. |
| `POST /mark-read` | Signed-in user | Takes `{ id }` and marks one of the caller's notifications as read. Returns the `id` and `txid`. |

</Operations>

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The body isn't a JSON object, `userId` isn't a Better Auth user ID, `title` is empty or longer than 200 characters, `body` is longer than 2,000 characters, or the `id` for `/mark-read` isn't a UUID. |
| `401` | `/notify` has a missing or wrong `NOTIFY_FUNCTION_TOKEN`. `/subscribe` or `/mark-read` has a missing, invalid, or expired JWT. |
| `404` | `/mark-read` got an ID that isn't the caller's, or a notification that is already read. Any unknown path also returns `404`, with the route list. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `413` | The body is larger than 16,000 bytes. |
| `502` | A query failed. The logs have the cause. |
| `503` | `NOTIFY_FUNCTION_TOKEN` is shorter than 32 characters, `NEON_REALTIME_SECRET` isn't set, or Managed Better Auth isn't set up. The message says what to change before you run `neon deploy`. |

## Notes

- Realtime authorizes the query, not the connection. The sealed query matches only rows where `user_id` is the caller. A user can't read another user's notifications, even with a valid sealed query.
- Each change to a row arrives as a batch. A row that is marked read leaves the list, because the query filters on `read_at IS NULL`.
- If your UI needs to wait until a change is visible, pass the `txid` from `/notify` or `/mark-read` to `awaitTxId()` on the Realtime subscription.
- The `notifications` table has a primary key and no row-level security, which Realtime requires.
- Render `title` and `body` as text, not HTML. Your backend writes them, but treat them as untrusted in the browser.
- `POST /notify` isn't idempotent. If your backend retries a call, the function inserts a second row. Send each notification once, or add a unique key column and `ON CONFLICT DO NOTHING`.
- Sign-up is open by default and doesn't require a verified email, so anyone can create an account and subscribe to their own empty list. Sealing is cheap, but each open subscription uses Realtime. To limit who can sign up, run `neon neon-auth config email-password update --require-email-verification`. If you invite users, use `--disable-sign-up`.
- Read notifications stay in the table. To delete old rows on a schedule, use the `delete-old-data` template.
- The function creates the table with `CREATE TABLE IF NOT EXISTS`, so a column you add later in the code doesn't reach a table that already exists. Change an existing table with a migration.

## Ways to adapt it

- "Add a `type` column to the notifications table, and filter `/subscribe` to show only `billing` notifications for users on a paid plan."
- "Send each new notification to a Slack webhook from `POST /notify` as well, and store the Slack message id on the row."
- "Show the unread count in the app header by adding a second live query with `SELECT count(*) ...` over the same table."
