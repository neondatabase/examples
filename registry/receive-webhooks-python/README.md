# Receive webhooks with FastAPI and Postgres

This Python Neon Function receives webhooks from another service, checks each delivery's signature, and stores it in Postgres once. The function ignores duplicate deliveries, and you can process a stored event again later. It's the Python version of the [`receive-webhooks`](../receive-webhooks) template, built with [FastAPI](https://fastapi.tiangolo.com/) and [psycopg](https://www.psycopg.org/psycopg3/).

The template uses GitHub's signature format by default. Other senders sign their requests differently. For another sender, change the sender settings at the top of `main.py`. They set the header names, the signature prefix, and whether the signature is hex or base64.

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new receive-webhooks-python --slug webhooks
```

The CLI writes `functions/webhooks/pyproject.toml` and `functions/webhooks/main.py`, locks the project's dependencies with `uv lock`, declares the function in `neon.ts` with `runtime: "python314"`, and adds `WEBHOOK_SECRET` and `WEBHOOK_REPLAY_TOKEN` to `.env.example`.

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

## Deploy

`neon.ts` requires both variables, so pass the file that holds them:

```bash
neon deploy --env .env.local
neon functions get webhooks
```

`neon functions get` prints the function's public URL. Sign a test payload with the same secret and send it twice. The function stores the first delivery and reports the second as a duplicate:

```bash
set -a; source .env.local; set +a
URL=<function-url>
BODY='{"action":"opened","number":1}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')"
for i in 1 2; do
  curl -s -X POST "${URL%/}/webhook" \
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

A request with a wrong signature gets `401`, and the function doesn't store it.

Point the sender at the function URL with `webhook` added. That URL already ends in `/`, so the result looks like `https://br-example-123456-webhooks.compute.c-1.us-east-2.aws.neon.tech/webhook`. Most senders let you choose which events to send, and they send a test delivery when you save the endpoint.

## Routes

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /webhook` | Sender signature | Verifies the signature, stores the delivery once, and returns `200`. Processing runs after the response. |
| `POST /replay` | `Authorization: Bearer <WEBHOOK_REPLAY_TOKEN>` | Processes one stored delivery with `{"deliveryId": "..."}`, or up to 50 unprocessed deliveries with `{"pending": true}`. |
| `GET /` | None | The function name and route list. |

`POST /replay` returns one of these statuses for each delivery:

- `processed`
- `failed`, with the error
- `in_progress`, when another run is still processing it

## Errors

| Status | Meaning |
| --- | --- |
| `400` | `/webhook` got a body that isn't JSON, or `/replay` got a body other than `{"deliveryId": "..."}` or `{"pending": true}`. |
| `401` | `/webhook` has a missing or wrong signature, or `/replay` has a missing or wrong token. |
| `404` | `/replay` named a `deliveryId` that isn't stored, or the path does not match a route. |
| `405` | A method other than `POST` on `/webhook` or `/replay`, or other than `GET` on `/`. |
| `413` | The body is larger than 1 MB on `/webhook`, or 10,000 bytes on `/replay`. |
| `503` | `WEBHOOK_SECRET` is not set, `WEBHOOK_REPLAY_TOKEN` is unset or shorter than 32 characters, or the database query failed. |

## How it works

Each delivery goes through these steps in order:

1. The function computes `HMAC-SHA256(WEBHOOK_SECRET, raw body)` over the bytes as received and compares it with the signature header in constant time. A mismatch returns `401` before the function parses the body or queries the database, so unsigned requests don't start a suspended compute.
2. The delivery ID comes from the `X-GitHub-Delivery` header. If the sender does not send one, the function uses a SHA-256 hash of the body.
3. The function inserts the event into `webhook_events` with `ON CONFLICT DO NOTHING`, keyed on both the delivery ID and a hash of the body. A repeated delivery, or the same signed body resent with a new delivery ID, does nothing and returns `duplicate: true`.
4. For a new event, a FastAPI background task runs `handle_event` after the function sends the `200` response. Neon keeps background tasks running after the response. Before `handle_event` runs, the function claims the row for 15 minutes, so a `POST /replay` at the same time can't run `handle_event` for that delivery a second time. On success the function sets `processed_at`. On failure it saves the error in `last_error`. Either way it releases the claim.

The signature check and the insert run before anything else, so a sender that retries after a timeout doesn't create a second row.

Because the function also deduplicates on the body hash, two deliveries with byte-identical bodies count as one, and the function drops the second for good. That rarely matters when payloads include an event ID or a timestamp. A sender that posts the same body for separate events, such as a status check that sends `{"status":"up"}` each time, needs a different key. For that sender, drop `UNIQUE` from `body_hash` in the table and rely on its delivery ID.

## Ways to adapt it

Give your agent one of these prompts:

- "Change `handle_event` in my webhooks function to update my `orders` table when a `payment_succeeded` event arrives."
- "Change the sender settings in my webhooks function for Shopify: the signature is in `X-Shopify-Hmac-Sha256` as base64 with no prefix, and the delivery ID is in `X-Shopify-Webhook-Id`."
- "Add a `GET /events?limit=20` route to my webhooks function that lists the most recent stored events with their status."

## Notes

- `handle_event` runs as a background task after the response, so it can take up to 15 minutes. Put only the work that has to happen after the response in it, and use `POST /replay` to retry anything that fails.
- The table keeps every payload. Add a retention job if the volume is high.
- `neon dev` doesn't run Python functions yet. To run the app locally, start it with uvicorn from `functions/webhooks`: `uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload`, then send the same requests to `http://127.0.0.1:8000`. It uses the same branch database as the deployed function, so change the delivery ID and the body between runs.
- Neon strips `X-Neon-*` headers from requests to functions, so do not rely on them to identify a sender. Use the sender's signature.
