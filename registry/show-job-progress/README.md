# Show job progress with Realtime

This Neon Function runs a long job and writes its progress to a Postgres row as it works. The app subscribes to that row with [Neon Realtime](https://neon.com/docs/realtime/overview), so the progress bar moves as each step finishes, without polling and without a refresh.

It's built on [Hono](https://hono.dev) and zod for routing and validation, with the Neon Realtime SDK for live queries. The job starts with `POST /jobs`, which returns `202` right away. The job keeps running after the response, using [`waitUntil`](https://neon.com/docs/compute/functions/reference/runtime-limits), and updates the `jobs` table after each step. Your backend calls `POST /jobs/subscribe` for a sealed query on that job's row, and passes the sealed query to the browser.

The template's job is a simulated loop of steps. Replace `doStep` in `functions/showjobprogress/index.ts` with your crawl, import, or document processing, and the rest of the template stays the same.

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

Neon doesn't inject `NEON_REALTIME_SECRET` into functions, and the secret exists only once Realtime is on. So turn Realtime on with the origin your app runs on, then pull its variables before the first deploy:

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

The function creates the `jobs` table the first time a route uses it, so there is no migration to run.

Set `FUNCTION_URL` to the URL from `neon functions get`, without its trailing slash, and load `.env.local` into your shell for the requests below:

```bash
neon functions get showjobprogress
FUNCTION_URL=https://<function-host>   # the printed URL, without the trailing /
set -a; source .env.local; set +a
```

## Try it

Start a job. Send your own `id` if you want to subscribe before the job starts. Otherwise the function generates one and returns it:

```bash
JOB_ID=$(uuidgen | tr 'A-Z' 'a-z')

curl -s "$FUNCTION_URL/jobs" \
  -H "authorization: Bearer $JOBS_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"id\":\"$JOB_ID\",\"kind\":\"import\",\"steps\":20,\"delayMs\":250}"
```

The response is a `202` straight away, before the job finishes:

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

A subscription that connects after the job has started gets the job's current row, so the bar still ends at 100, but it misses the steps before it connected. To show every step, start the job only after the browser's subscription is live (`subscription.getState().status === "live"`), for example by having the browser call your backend to start it.

Sealed queries expire after about 60 seconds. A job that runs longer than that needs a new sealed query. Call `POST /jobs/subscribe` again with the same `id`, and pass the result to `subscription.renew()`.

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
| `POST /jobs` | Backend, with `JOBS_FUNCTION_TOKEN` | Takes `{ id, kind, steps, delayMs }`, all optional, and returns `202` while the job runs. Writes `queued`, `running`, `done`, or `failed` to the `jobs` row. Returns `409` if the `id` already exists. |
| `POST /jobs/subscribe` | Backend, with `JOBS_FUNCTION_TOKEN` | Takes `{ id }` and returns a sealed live query for that job's row. |

</Operations>

A missing or wrong token returns `401`. The function returns `503` until `JOBS_FUNCTION_TOKEN` is at least 32 characters. Values outside the limits, such as more than 200 steps or a `delayMs` above 5000, return `400`.

## Notes

- `progress` stays at 99 until the job finishes, and then becomes 100 with `status` set to `done`. The app can treat `done` as the end of the bar.
- The job runs after the `202` response. The function stays alive until the job finishes, up to the 15-minute `waitUntil` limit, so `POST /jobs` rejects a job whose `steps` times `delayMs` is over 14 minutes. If the platform stops a job anyway, its row stays `running` with an old `updated_at`. Treat a `running` row that hasn't updated for a few minutes as failed. For longer work, split it into steps and start the next one from a schedule or another request.
- Jobs have no owner. Any holder of `JOBS_FUNCTION_TOKEN` can seal any job, and a sealed query lets its holder read that job's status for about a minute. Your backend must check that the signed-in user owns a job before it returns the sealed query to their browser.
- `POST /jobs` takes no body (all defaults) or a JSON object. Anything else returns `400`.
- Each progress update commits as its own transaction, so the app sees each change as it happens.
- The `jobs` table has a primary key and no row-level security, which Realtime requires.

## Ways to adapt it

- "Replace `doStep` with a crawl of the URLs in a `pages` table, and write the number of pages crawled to `message`."
- "Add a `POST /jobs/cancel` route that sets `status` to `cancelled`, and check that status in `runJob` before each step."
- "Store the job's final result in a `result jsonb` column, and return it from `POST /jobs/subscribe` so the app can show it when the bar reaches 100."
