# Show job progress with Realtime

This Neon Function runs a long job and writes the job's progress to a Postgres row after each step. The app subscribes to that row with [Neon Realtime](https://neon.com/docs/realtime/overview), so the progress bar moves as each step finishes, without polling or a refresh.

The function uses [Hono](https://hono.dev) for routing, zod for validation, and the Neon Realtime SDK for live queries. `POST /jobs` starts a job and returns `202` right away. The job keeps running after the response with [`waitUntil`](https://neon.com/docs/compute/functions/reference/runtime-limits), and it updates the `jobs` table after each step. Your backend calls `POST /jobs/subscribe` for a sealed query on that job's row, and passes the sealed query to the browser.

The template's job is a loop of timed steps. To run real work, replace `doStep` in `functions/showjobprogress/index.ts` with your crawl, import, or document processing. The rest of the template stays the same.

Realtime is in beta. It needs Postgres 18, and the tables it reads can't have row-level security.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new show-job-progress
```

The CLI writes `functions/showjobprogress/index.ts`, turns on Realtime in `neon.ts`, declares the function there, and installs the template's dependencies.

## Turn on Realtime

Neon doesn't inject `NEON_REALTIME_SECRET` into functions, and the secret exists only after you turn Realtime on. Turn Realtime on with the origin your app runs on, then pull its variables before the first deploy:

```bash
neon realtime enable --allowed-origin http://localhost:5173
neon env pull --service postgres --service realtime
```

Add a token that your backend sends with every request to the function:

```bash
echo "JOBS_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

Keep `NEON_REALTIME_SECRET` on the server. Anyone with the secret can seal any query on the branch.

## Deploy

```bash
neon deploy --env .env.local
```

The function creates the `jobs` table the first time a route uses it, so you don't run a migration.

Set `FUNCTION_URL` to the URL from `neon functions get`, without its trailing slash. Then load `.env.local` into your shell for the requests below:

```bash
neon functions get showjobprogress
FUNCTION_URL=https://<function-host>   # the printed URL, without the trailing /
set -a; source .env.local; set +a
```

## Try it

Start a job. To subscribe before the job starts, send your own `id`. Otherwise the function generates one and returns it:

```bash
JOB_ID=$(uuidgen | tr 'A-Z' 'a-z')

curl -s "$FUNCTION_URL/jobs" \
  -H "authorization: Bearer $JOBS_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"id\":\"$JOB_ID\",\"kind\":\"import\",\"steps\":20,\"delayMs\":250}"
```

The response is a `202`, sent before the job finishes:

```json
{
  "id": "5b7c2e0a-6f3d-4a51-9d2e-0c1f8a7b3e21",
  "status": "running",
  "steps": 20
}
```

Get a sealed query for the job, and subscribe to it with the Realtime client:

```bash
curl -s "$FUNCTION_URL/jobs/subscribe" \
  -H "authorization: Bearer $JOBS_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"id\":\"$JOB_ID\"}"
```

## Use it in your app

Your backend starts the job and returns the sealed query to the browser. The browser subscribes and renders each change:

```ts
import { createRealtimeClient } from "@neon/realtime/client";

const realtime = createRealtimeClient({ url: import.meta.env.VITE_NEON_REALTIME_URL });

// Runs in your backend, where JOBS_FUNCTION_TOKEN is available.
export async function startImport(sealedOut: (sealed: unknown) => void) {
  const id = crypto.randomUUID();
  const sealed = await fetch(`${FUNCTION_URL}/jobs/subscribe`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JOBS_FUNCTION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ id }),
  }).then((res) => res.json());
  sealedOut({ id, sealed });

  await fetch(`${FUNCTION_URL}/jobs`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JOBS_FUNCTION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ id, kind: "import", steps: 20, delayMs: 250 }),
  });
}

// Runs in the browser with the sealed query that the backend returned.
export function renderProgress(sealed: unknown, bar: HTMLProgressElement) {
  const subscription = realtime.subscribe(sealed as never);
  subscription.onChange((snapshot) => {
    const job = snapshot.data?.[0];
    if (job) bar.value = job.progress;
  });
  return subscription;
}
```

`VITE_NEON_REALTIME_URL` is the `NEON_REALTIME_URL` value from `.env.local`. Keep `JOBS_FUNCTION_TOKEN` on the server, and never put `NEON_REALTIME_SECRET` in front-end code.

A subscription that connects after the job has started gets the job's current row, so the bar still ends at 100. It misses the steps before it connected. To show every step, start the job only after `subscription.getState().status` is `"live"`, for example by having the browser call your backend to start it.

A sealed query expires after about 60 seconds, so a longer job needs a new one. Call `POST /jobs/subscribe` again with the same `id`, and pass the result to `subscription.renew()`.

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
| `POST /jobs` | Backend, with `JOBS_FUNCTION_TOKEN` | Takes `{ id, kind, steps, delayMs }`, all optional, and returns `202` while the job runs. Sets the row's `status` to `running`, then `done` or `failed`. |
| `POST /jobs/subscribe` | Backend, with `JOBS_FUNCTION_TOKEN` | Takes `{ id }` and returns a sealed live query for that job's row. |

</Operations>

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The body isn't a JSON object, or a field is out of range: `id` isn't a UUID, `kind` is empty or longer than 40 characters, `steps` isn't a whole number from 1 to 200, `delayMs` isn't a whole number from 0 to 5000, or `steps` times `delayMs` is over 14 minutes. `POST /jobs` also accepts no body, which uses the defaults. |
| `401` | The token is missing or wrong. |
| `404` | The path isn't one of the routes. The response lists the routes. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `409` | A job with that `id` already exists. |
| `502` | A query failed. The logs have the cause. |
| `503` | `JOBS_FUNCTION_TOKEN` is shorter than 32 characters, or `NEON_REALTIME_SECRET` isn't set. Set the value in `.env.local` and run `neon deploy --env .env.local`. |

## Notes

- `progress` stays at 99 until the job finishes. Then it becomes 100, and `status` becomes `done`. The app can treat `done` as the end of the bar.
- If a step throws, the function sets `status` to `failed` and keeps the last `progress`. The logs have the error.
- The job runs after the `202` response. The function stays alive until the job finishes, up to the 15-minute `waitUntil` limit, so `POST /jobs` rejects a job whose `steps` times `delayMs` is over 14 minutes. If the platform stops a job anyway, its row stays `running` with an old `updated_at`. Treat a `running` row that hasn't updated for a few minutes as failed. For longer work, split it into steps, and start the next step from a schedule or another request.
- Jobs have no owner. Any holder of `JOBS_FUNCTION_TOKEN` can seal any job, and a sealed query lets its holder read that job's status for about a minute. Your backend must check that the signed-in user owns a job before it returns the sealed query to their browser.
- Each progress update commits as its own transaction, so the app sees each change as it happens.
- The `jobs` table has a primary key and no row-level security, which Realtime requires.

## Ways to adapt it

- "Replace `doStep` with a crawl of the URLs in a `pages` table, and write the number of pages crawled to `message`."
- "Add a `POST /jobs/cancel` route that sets `status` to `cancelled`, and check that status in `runJob` before each step."
- "Store the job's final result in a `result jsonb` column, and return it from `POST /jobs/subscribe` so the app can show it when the bar reaches 100."
