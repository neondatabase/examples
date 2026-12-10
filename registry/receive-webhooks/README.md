# Receive webhooks and store them in Postgres

This Neon Function receives webhooks from another service, checks each delivery's signature, and stores it in Postgres once. Duplicate deliveries are ignored, and a stored event can be processed again later. It's built on [Hono](https://hono.dev) for routing and body limits, and zod for the replay body.

The template uses GitHub's signature format by default. Other senders sign their requests differently, so change the sender settings at the top of the module for them: the header names, the signature prefix, and whether the signature is hex or base64.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new receive-webhooks
```

The CLI writes `functions/receivewebhooks/index.ts`, declares the function in `neon.ts`, and adds `WEBHOOK_SECRET` and `WEBHOOK_REPLAY_TOKEN` to `.env.example`.

## Configure

Copy the signing secret from your sender into `.env.local`, and create a replay token. Keep the Neon values already in that file.

```bash
export WEBHOOK_REPLAY_TOKEN=$(openssl rand -hex 32)
cat >> .env.local <<EOF_ENV
WEBHOOK_SECRET=your-signing-secret
WEBHOOK_REPLAY_TOKEN=$WEBHOOK_REPLAY_TOKEN
EOF_ENV
```

<EnvironmentVariables>

- `WEBHOOK_SECRET`: The signing secret from the sender. The function checks each delivery's `X-Hub-Signature-256` header against it.
- `WEBHOOK_REPLAY_TOKEN`: A random token of at least 32 characters. Callers send it as `Authorization: Bearer <token>` to `POST /replay`.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Sign a test payload with the same secret and send it twice. The first delivery is stored, and the second is reported as a duplicate. `neon dev` uses the same branch database as your deployed function, so change the delivery ID and the body before you repeat the test against the deployed URL:

```bash
set -a; source .env.local; set +a
BODY='{"action":"opened","number":1}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')"
for i in 1 2; do
  curl -s -X POST http://localhost:8787/webhook \
    -H 'content-type: application/json' \
    -H "x-hub-signature-256: $SIG" \
    -H 'x-github-event: pull_request' \
    -H 'x-github-delivery: test-delivery-1' \
    -d "$BODY"
  echo
done
```

```json
{ "received": true, "duplicate": false }
{ "received": true, "duplicate": true }
```

A request with a wrong signature gets `401` and is not stored.

## Deploy

```bash
neon deploy --env .env.local
neon functions get receivewebhooks
```

Point the sender at the URL from `neon functions get` with `webhook` added. That URL already ends in `/`, so the result looks like `https://br-example-123456-receivewebhooks.compute.c-1.us-east-2.aws.neon.tech/webhook`. Most senders let you choose which events to send, and they send a test delivery when you save the endpoint.

## Routes

<Operations>

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /webhook` | Sender signature | Verifies the signature, stores the delivery once, and returns `200`. Processing runs after the response. |
| `POST /replay` | `Authorization: Bearer <WEBHOOK_REPLAY_TOKEN>` | Processes one stored delivery with `{"deliveryId": "..."}`, or every unprocessed delivery (up to 50) with `{"pending": true}`. |
| `GET /` | None | The function name and route list. |

</Operations>

`POST /replay` returns each delivery's status: `processed`, `failed` with the error, or `in_progress` when another run holds its claim.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | `/webhook` got a body that isn't JSON, or `/replay` got a body other than `{"deliveryId": "..."}` or `{"pending": true}`. |
| `401` | `/webhook` has a missing or wrong signature, or `/replay` has a missing or wrong token. |
| `404` | `/replay` named a `deliveryId` that isn't stored, or the path does not match a route. |
| `405` | A method other than `POST` on `/webhook` or `/replay`. |
| `413` | The body is larger than 1 MB on `/webhook`, or 10,000 bytes on `/replay`. |
| `503` | `WEBHOOK_SECRET` is not set, `WEBHOOK_REPLAY_TOKEN` is unset or shorter than 32 characters, or the database query failed. |

## How it works

Each delivery goes through these steps in order:

1. The function computes `HMAC-SHA256(WEBHOOK_SECRET, raw body)` over the bytes as received and compares it with the signature header in constant time. A mismatch returns `401` before anything is parsed, and before the database is touched, so unsigned requests don't wake a suspended compute.
2. The delivery ID comes from the `X-GitHub-Delivery` header. If the sender does not send one, the function uses a SHA-256 hash of the body.
3. The function inserts the event into `webhook_events` with `ON CONFLICT DO NOTHING`, keyed on both the delivery ID and a hash of the body. A repeated delivery, or the same signed body resent with a new delivery ID, does nothing and returns `duplicate: true`.
4. For a new event, `waitUntil` runs `handleEvent` after the `200` response is sent. Before it runs, the function claims the row for 15 minutes, so a `POST /replay` at the same time can't run `handleEvent` for that delivery a second time. On success the row gets `processed_at`; on failure the error goes in `last_error`. Either way the claim is released.

Because the insert and the signature check happen before anything else, a sender that retries after a timeout does not create a second row.

Deduplicating on the body hash also means that two deliveries with byte-identical bodies count as one, and the second is dropped for good. That rarely matters when payloads include an event ID or a timestamp, but a sender that posts the same body for separate events, such as a status check that sends `{"status":"up"}` each time, needs a different key. For that sender, drop `UNIQUE` from `body_hash` in the table and rely on its delivery ID.

## Ways to adapt it

Give your agent one of these prompts:

- "Change the `handleEvent` function in receive-webhooks to update my `orders` table when a `payment_succeeded` event arrives."
- "Change the sender settings in receive-webhooks for Shopify: the signature is in `X-Shopify-Hmac-Sha256` as base64 with no prefix, and the delivery ID is in `X-Shopify-Webhook-Id`."
- "Add a `GET /events?limit=20` route to receive-webhooks that lists the most recent stored events with their status."

## Notes

- `handleEvent` runs in `waitUntil`, so it can take up to 15 minutes. Keep it to the work that has to happen after the response, and use `POST /replay` to retry anything that fails.
- The table keeps every payload. Add a retention job if the volume is high.
- Neon strips `X-Neon-*` headers from requests to functions, so do not rely on them to identify a sender. Use the sender's signature.
