# Agent messaging with message-layer and Durable Streams

Run [`message-layer`](https://www.npmjs.com/package/message-layer) in a Neon Function with [`@neon/durable-streams`](https://www.npmjs.com/package/@neon/durable-streams). Callers manage orgs, actors, channels, threads, messages, permissions, and artifacts over `/v1/*`, while stream events are mirrored to `/v1/stream/streams/<streamId>` for resumable replay and live SSE delivery.

Lakebase Postgres stores the canonical `message-layer` tables and the Durable Streams hot log, Neon Realtime delivers live stream updates, and Neon Object Storage holds sealed stream chunks and uploaded message artifacts.

## Scaffold

Use Node.js 24 and the latest Neon CLI. Choose a project with **Postgres 18** in a Functions region: `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, or `aws-ap-southeast-1`.

Enabling Realtime turns on logical replication and restarts the branch's computes. Schedule that change appropriately on an existing project. Enable it and pull its credentials **before** scaffolding the function, so its required configuration is available on the first deploy:

```bash
npm install -g neon@latest
neon login
neon link
neon realtime enable
neon env pull --service postgres --service realtime
neon functions new message-layer --slug messagelayer
```

The CLI writes `functions/messagelayer/index.ts`, installs the pinned dependencies, and declares the function in `neon.ts`. Check the maintenance trigger in the next step: some CLI releases do not scaffold template triggers, and an existing trigger with the same name is left unchanged.

Generate a server-side API key and add it to `.env.local` without replacing the values already there:

```bash
export MESSAGE_LAYER_API_KEY=$(openssl rand -hex 32)
echo "MESSAGE_LAYER_API_KEY=$MESSAGE_LAYER_API_KEY" >> .env.local
```

<EnvironmentVariables>

- `MESSAGE_LAYER_API_KEY`: A random token of 32-1024 characters. Trusted callers send it as `Authorization: Bearer <token>` or `x-api-key: <token>`. It authorizes callers to assert `x-principal` headers across all orgs and actors. Keep it on your backend and out of browsers.
- `NEON_REALTIME_URL`: The branch's Realtime URL, written to `.env.local` by `neon env pull --service realtime`.
- `NEON_REALTIME_SECRET`: The branch's backend Realtime secret, written by the same command. Keep it server-side and redeploy after rotating it.

</EnvironmentVariables>

Neon injects `DATABASE_URL`, `NEON_BRANCH_ID`, and the Object Storage `AWS_*` credentials into deployed Functions. Realtime configuration currently needs explicit forwarding: the generated function's `env` declares `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`, and `neon deploy --env .env.local` sends them. Do not copy management API keys into the Function.

## Configure services

Add Realtime and two private buckets to the generated `neon.ts`, keeping its existing `functions` and `triggers`:

```ts
preview: { realtime: true },
buckets: {
  'message-layer-streams': { access: 'private' },
  'message-layer-artifacts': { access: 'private' },
},
```

`message-layer` creates its core tables (`organizations`, `actors`, `channels`, `messages`, `artifacts`, and related tables) in the database's `public` schema, and Durable Streams uses a dedicated `message_layer_streams` schema plus the `message-layer-streams` bucket. Use a dedicated Neon database or project when adding this template to an existing application to avoid table name collisions.

Verify this trigger is present, including when using an older CLI that does not scaffold triggers:

```ts
triggers: {
  'message-layer-maintenance': {
    type: 'schedule',
    function: 'messagelayer',
    cron: '* * * * *',
    functionPath: '/_maintenance',
  },
},
```

Provision the services and deploy the handler:

```bash
neon deploy --env .env.local
neon env pull
```

The handler returns HTTP 503 on `/health` until the next step initializes both the `message-layer` core tables and the `message_layer_streams` schema.

Deploying also pulls the declared services' credentials into `.env.local`; `neon env pull` refreshes them without removing your API key. Do not overwrite this file with `.env.example`.

## Initialize the database

Run this trusted deployment step from the scaffolded project's root. It uses the **direct** connection (`DATABASE_URL_UNPOOLED`) and the same branch, schema, and storage identity as the handler. Imports and ordinary requests never create tables.

```bash
node --env-file=.env.local --input-type=module <<'JS'
import { Pool } from 'pg';
import { createPostgresDatabaseFromPool } from 'message-layer';
import { migrate } from '@neon/durable-streams/migrations';
import { createS3ChunkStorage } from '@neon/durable-streams/s3';

for (const name of ['DATABASE_URL_UNPOOLED', 'NEON_BRANCH_ID', 'AWS_ENDPOINT_URL_S3', 'AWS_REGION']) {
  if (!process.env[name]) throw new Error(`Missing initialization configuration: ${name}`);
}
const databaseUrl = new URL(process.env.DATABASE_URL_UNPOOLED);
databaseUrl.searchParams.set('sslmode', 'verify-full');
const pool = new Pool({ connectionString: databaseUrl.href, max: 1 });
const objects = createS3ChunkStorage({
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  region: process.env.AWS_REGION,
  bucket: 'message-layer-streams',
});
try {
  await createPostgresDatabaseFromPool(pool, { closePool: false, initializeSchema: true });
  await migrate(pool, {
    schema: 'message_layer_streams',
    environmentId: process.env.NEON_BRANCH_ID,
    storageIdentity: objects.identity,
  });
  console.log('message-layer and Durable Streams initialized');
} finally {
  objects.close();
  await pool.end();
}
JS
```

Repeated initialization validates the existing baseline and preserves existing data. Fresh branches cloned from an existing installation need the Durable Streams [branch adoption and recovery procedure](https://github.com/neondatabase/neon-pkgs/blob/main/packages/durable-streams/docs/recovery.md).

## Run and deploy

```bash
neon dev
```

Use the local URL it prints; replace `http://localhost:8787` below if different. To call the deployed Function, get its URL with `neon functions get messagelayer`. That URL includes a trailing slash; the example strips it so appending `/health` or `/v1/...` does not produce a double slash. The requests below work against either URL:

```bash
export FUNCTION_URL=http://localhost:8787
export FUNCTION_URL="${FUNCTION_URL%/}"

curl --fail-with-body "$FUNCTION_URL/health" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY"

# Create an organization and an actor.
ORG_ID=$(curl --fail-with-body -s -X POST "$FUNCTION_URL/v1/orgs" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"acme"}' | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).orgId)')

ACTOR_ID=$(curl --fail-with-body -s -X POST "$FUNCTION_URL/v1/actors" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"orgId\":\"$ORG_ID\",\"actorType\":\"agent\",\"displayName\":\"coordinator\"}" \
  | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).actorId)')

export PRINCIPAL="{\"orgId\":\"$ORG_ID\",\"actorId\":\"$ACTOR_ID\",\"scopes\":[\"channel:create\",\"thread:create\",\"message:append\",\"stream:read\",\"cursor:write\",\"artifact:create\",\"artifact:read\"],\"provider\":\"api-key\"}"

# Create a channel and post a message.
CHANNEL_ID=$(curl --fail-with-body -s -X POST "$FUNCTION_URL/v1/channels" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H "x-principal: $PRINCIPAL" \
  -H 'Content-Type: application/json' \
  -d '{"name":"ops","visibility":"private"}' \
  | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).channelId)')

curl --fail-with-body -X POST "$FUNCTION_URL/v1/messages" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H "x-principal: $PRINCIPAL" \
  -H 'Content-Type: application/json' \
  -d "{\"streamId\":\"$CHANNEL_ID\",\"streamType\":\"channel\",\"idempotencyKey\":\"msg-1\",\"parts\":[{\"type\":\"text\",\"payload\":{\"text\":\"deployment started\"}}]}"

# Replay mirrored channel events (channel.created, membership.updated, message.appended).
# The response includes Stream-Next-Offset.
curl --fail-with-body -i "$FUNCTION_URL/v1/stream/streams/$CHANNEL_ID?offset=-1" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H "x-principal: $PRINCIPAL"
```

Save `Stream-Next-Offset` and read with `?offset=<saved-offset>` to receive only new frames. Offsets are opaque strings. Read further pages until `Stream-Up-To-Date: true`. Event frames carry metadata such as `messageId` and `streamSeq`; fetch full message parts from `/v1/messages`, and upload or download binary attachments through `/v1/artifacts` and `/v1/artifacts/<artifactId>/content`.

Follow future events in one terminal, then post another message with a new `idempotencyKey` (for example `msg-2`) from another:

```bash
curl --fail-with-body -N "$FUNCTION_URL/v1/stream/streams/$CHANNEL_ID?offset=now&live=sse" \
  -H "Authorization: Bearer $MESSAGE_LAYER_API_KEY" \
  -H "x-principal: $PRINCIPAL"
```

Live SSE sessions close after roughly 30 seconds (`maxLiveSessionMs`) to fit Function invocation budgets. Reconnect with the last checkpoint offset received in an SSE control event rather than `offset=now` so missed events are replayed.

The handler also accepts `x-api-key: <token>` in place of `Authorization: Bearer <token>`, so `MessageLayerClient` from `message-layer/sdk` works directly against `FUNCTION_URL`.

## Maintenance, consistency, and security

Postgres (`/v1/messages`) is the canonical source of truth. Mirroring from `message-layer` to Durable Streams runs through `InProcessEventBus`: successful mutations wait briefly for `transport.flush()` and retain the flush via `waitUntil`, so replay usually reflects writes immediately, but mirror failures are best-effort and do not roll back committed messages. If an isolate exits before a mirror completes, read canonical history from `/v1/messages`.

Successful mutations also start bounded, coalesced background maintenance. The scheduled pass runs every minute to seal eligible Durable Streams chunks into Object Storage and recover interrupted work. Check it with `neon triggers list` and `neon logs query --source function --since 1h`.

`POST /_maintenance` accepts only a Neon schedule delivery named `message-layer-maintenance`. It does not accept `MESSAGE_LAYER_API_KEY`. This relies on Neon stripping client-supplied `x-neon-*` headers at deployed ingress; bind `neon dev` to a trusted local interface and do not expose this handler through another runtime without replacing trigger authentication.

`MESSAGE_LAYER_API_KEY` is a server-side credential that lets the caller supply any `x-principal` header. Durable Streams read authorization still checks `service.assertCanReadStream(principal, streamId)` for the asserted principal, so actors without channel access receive HTTP 403. For multi-user or browser-facing deployments, replace the static API key check with verified user authentication (for example Managed Better Auth JWTs), derive the principal server-side from the verified token, configure `allowedOrigins` if browsers connect directly, and keep storage and Realtime secrets on the server.

Redeploy changes with `neon deploy --env .env.local`. See the [`message-layer` repository](https://github.com/neon-solutions/message-layer) and the [`@neon/durable-streams` README](https://github.com/neondatabase/neon-pkgs/tree/main/packages/durable-streams) for configuration and operational guidance.
