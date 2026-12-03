# Durable Streams server

Run your own [Durable Streams](https://durablestreams.com/) server in a Neon Function with [`@neon/durable-streams`](https://github.com/neondatabase/neon-pkgs/tree/main/packages/durable-streams). Writers append to a URL; readers replay its history and follow new output from a saved offset. The same server works with any compatible client, including the Durable Streams AI SDK transports.

Postgres commits and orders new appends, Realtime carries committed payloads to live readers, and Object Storage holds sealed history. The template provides bearer-key authentication, authenticated health checks, and scheduled maintenance. It does not run a model or an agent.

> **Development prerequisite:** `@neon/durable-streams@0.0.1` is not published yet. The normal install command below requires that release and this template to be merged into the catalog. To test this branch, use `NEON_FUNCTION_REGISTRY_DIR=/path/to/examples/registry neon functions new durable-streams --slug durablestreams --no-install`, then install locally packed Durable Streams and Realtime packages from the same `neon-pkgs` checkout, following the library README. Do not merge this catalog entry before its pinned dependencies are available and tested.

## Scaffold

Use Node.js 24 and the latest Neon CLI. Choose a project with **Postgres 18** in a Functions region: `aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, or `aws-ap-southeast-1`.

Enabling Realtime turns on logical replication and restarts the branch's computes. Schedule that change appropriately on an existing project. Enable it and pull its credentials **before** scaffolding the function, so its required configuration is available on the first deploy:

```bash
npm install -g neon@latest
neon login
neon link
neon realtime enable
neon env pull --service postgres --service realtime
neon functions new durable-streams --slug durablestreams
```

The CLI writes `functions/durablestreams/index.ts`, installs the pinned dependencies, and declares the function in `neon.ts`. Check the maintenance trigger in the next step: some CLI releases do not scaffold template triggers, and an existing trigger with the same name is left unchanged.

Generate a server-side credential and add it to `.env.local` without replacing the values already there:

```bash
export DURABLE_STREAMS_TOKEN=$(openssl rand -hex 32)
echo "DURABLE_STREAMS_TOKEN=$DURABLE_STREAMS_TOKEN" >> .env.local
```

<EnvironmentVariables>

- `DURABLE_STREAMS_TOKEN`: A random token of 32–1024 characters. Trusted callers send it as `Authorization: Bearer <token>`. It grants every stream operation within the template's single tenant. Keep it on your backend and out of browsers.
- `NEON_REALTIME_URL`: The branch's Realtime URL, written to `.env.local` by `neon env pull --service realtime`.
- `NEON_REALTIME_SECRET`: The branch's backend Realtime secret, written by the same command. Keep it server-side and redeploy after rotating it.

</EnvironmentVariables>

Neon injects `DATABASE_URL`, `NEON_BRANCH_ID`, and the Object Storage `AWS_*` credentials into deployed Functions. Realtime configuration currently needs explicit forwarding: the generated function's `env` declares `NEON_REALTIME_URL` and `NEON_REALTIME_SECRET`, and `neon deploy --env .env.local` sends them. Do not copy management API keys into the Function.

## Configure services

Add Realtime and a private bucket to the generated `neon.ts`, keeping its existing `functions` and `triggers`:

```ts
preview: { realtime: true },
buckets: { 'durable-streams': { access: 'private' } },
```

The template expects a dedicated `durable_streams` schema and `durable-streams` bucket; choose unused names if adding it to an existing installation, and change the module and initialization command together.

Verify this trigger is present, including when using an older CLI that does not scaffold triggers:

```ts
triggers: {
  'durable-streams-maintenance': {
    type: 'schedule',
    function: 'durablestreams',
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

The handler will reject stream traffic until the next step initializes its schema. Deploying also pulls the declared services' credentials into `.env.local`; `neon env pull` refreshes them without removing your application token. Do not overwrite this file with `.env.example`.

## Initialize the database

Run this trusted deployment step from the scaffolded project's root. It uses the **direct** connection and the same branch, schema, and storage identity as the handler. Imports and ordinary requests never create tables.

```bash
node --env-file=.env.local --input-type=module <<'JS'
import { Pool } from 'pg';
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
  bucket: 'durable-streams',
});
try {
  await migrate(pool, {
    schema: 'durable_streams',
    environmentId: process.env.NEON_BRANCH_ID,
    storageIdentity: objects.identity,
  });
  console.log('Durable Streams initialized');
} finally {
  objects.close();
  await pool.end();
}
JS
```

Repeated initialization validates the existing baseline and preserves stream data. It does not reset or adopt an installation. Fresh branches cloned from an existing installation need the library's explicit [branch adoption and recovery procedure](https://github.com/neondatabase/neon-pkgs/blob/main/packages/durable-streams/docs/recovery.md).

## Run and deploy

```bash
neon dev
```

Use the local URL it prints; replace `http://localhost:8787` below if different. To call the deployed Function, get its URL with `neon functions get durablestreams`. The requests below work against either URL:

```bash
export FUNCTION_URL=http://localhost:8787
export STREAM_URL="$FUNCTION_URL/v1/stream/example"

curl --fail-with-body "$FUNCTION_URL/health" \
  -H "Authorization: Bearer $DURABLE_STREAMS_TOKEN"

# Create a stream with initial data.
curl --fail-with-body -i -X PUT "$STREAM_URL" \
  -H "Authorization: Bearer $DURABLE_STREAMS_TOKEN" \
  -H 'Content-Type: text/plain' --data-binary 'hello'

# Append more data.
curl --fail-with-body -i -X POST "$STREAM_URL" \
  -H "Authorization: Bearer $DURABLE_STREAMS_TOKEN" \
  -H 'Content-Type: text/plain' --data-binary ' world'

# Replay history. The response includes Stream-Next-Offset.
curl --fail-with-body -i "$STREAM_URL?offset=-1" \
  -H "Authorization: Bearer $DURABLE_STREAMS_TOKEN"
```

Save `Stream-Next-Offset`, append again, and read with `?offset=<saved-offset>` to receive only the new bytes. Offsets are opaque strings. Read further pages until `Stream-Up-To-Date: true`.

Follow future appends in one terminal, then append from another:

```bash
curl --fail-with-body -N "$STREAM_URL?offset=now&live=sse" \
  -H "Authorization: Bearer $DURABLE_STREAMS_TOKEN"
```

For reconnects, use a Durable Streams client and resume from its last complete checkpoint. SSE sends offsets in control events; save a checkpoint only after consuming its preceding data. `offset=now` is for a new tail subscription, not resuming missed output. A second reader can independently replay or follow the same stream.

## Maintenance and application integration

Successful mutations start bounded, coalesced background maintenance. The scheduled pass runs every minute to seal eligible chunks and recover interrupted work. Check it with `neon triggers list` and `neon logs query --source function --since 1h`. Small hot tails remain in Postgres until they reach a sealing threshold; sealing publishes verified immutable objects and removes the corresponding append rows.

`POST /_maintenance` accepts only a Neon schedule delivery named `durable-streams-maintenance`. It does not accept the application bearer token. This relies on Neon stripping client-supplied `x-neon-*` headers at deployed ingress; bind `neon dev` to a trusted local interface and do not expose this handler through another runtime without replacing trigger authentication.

The template's one key grants access to every stream in tenant `default`. For an application with multiple users, replace **both** `authenticate` and `authorize` with your application's verified identity and per-stream permissions. Derive the tenant from verified credentials. Browser access also needs an explicit `allowedOrigins` policy and suitable short-lived credentials. Keep storage and Realtime secrets on the server.

Durable subscriptions/webhooks require a persistent subscription keyring and separate initialization; this basic template leaves them disabled. Physical object collection stays disabled by default. Follow the library's operator and recovery guides before enabling deletion or restoring a branch.

Durable Streams preserves committed output; it does not restart a crashed agent or model call. You can add an AI producer independently using the [Vercel AI SDK](https://durablestreams.com/vercel-ai-sdk) or [TanStack AI](https://durablestreams.com/tanstack-ai) transport. Reader disconnects should not cancel that producer.

Redeploy changes with `neon deploy --env .env.local`. Size database pools, live-reader limits, and maintenance capacity for your workload. See the [library README](https://github.com/neondatabase/neon-pkgs/tree/main/packages/durable-streams) for configuration and operational guidance.
