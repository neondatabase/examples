# Recover a stock forecast with Postgres and Primitive

A caller wants to know how often a store will run out of stock in 30 days. The Neon Function saves the request and hands off the simulation. The caller can disconnect and come back with the same ID, even if the first response was lost.

Use this pattern for calculations that outlast a request. The small, repeatable simulation below illustrates recovery. For a quick calculation you can simply run it in the function.

## Set up the function

Use Node 24.20+ on the 24.x line and a linked Neon project.

```sh
neon functions new primitive-forecast --slug primitiveforecast
```

Run this migration once on the branch your function uses. Grant the function's database role access to select, insert and update these rows.

```sql
CREATE TABLE stock_forecasts (
  id uuid PRIMARY KEY,
  stock integer NOT NULL CHECK (stock BETWEEN 0 AND 600),
  submission_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  run_id text UNIQUE
);
```

## Prepare the worker

In a separate Node project with `@primitivesystemsdev/sdk@0.2.0`, save this as `jobs/inventory.ts` alongside the [inventory.json manifest](https://github.com/primitivesystemsdev/examples/blob/fa68a26c596e38ab9a9980e2cb2f872dc4eb26fa/jobs/inventory.json). The worker accepts a fixed seed and trial count and samples daily demand from 0 to 20 units. It receives only three numbers. The database connection stays in the function.

```ts
import { defineJob } from '@primitivesystemsdev/sdk';

export default defineJob({
  name: 'inventory',
  timeoutSeconds: 120,
  maxAttempts: 2,
  input: {
    parse(value: unknown) {
      if (
        !value || typeof value !== 'object' ||
        !('stock' in value) || typeof value.stock !== 'number' ||
        !Number.isInteger(value.stock) || value.stock < 0 || value.stock > 600 ||
        !('seed' in value) || value.seed !== 41 ||
        !('trials' in value) || value.trials !== 100000
      ) throw Error('Expected stock from 0 to 600, seed 41 and 100000 trials.');
      return { stock: value.stock, seed: value.seed, trials: value.trials };
    },
  },
  async run({ stock, seed, trials }, { signal }) {
    let state: number = seed;
    let stockouts = 0;
    for (let month = 0; month < trials; month++) {
      if (month % 1000 === 0) signal.throwIfAborted();
      let demand = 0;
      for (let day = 0; day < 30; day++) {
        state = (state * 48271) % 2147483647;
        demand += Math.floor((state * 21) / 2147483647);
      }
      if (demand > stock) stockouts++;
    }
    return { trials, stockouts };
  },
});
```

Use the [Primitive CLI](https://primitivesystems.dev/docs/install) in a dedicated development project to validate the worker and review its deployment plan before activating it. Keep deployment credentials out of Neon. Submitting a forecast can consume project credit.

```sh
primitivectl validate jobs/inventory.ts --json
primitivectl deploy --dry-run jobs/inventory.ts --json
```

## Configure the function

Add these values to your function project's private `.env.local`. Keep the `DATABASE_URL` supplied by Neon.

<EnvironmentVariables>

- `FORECAST_TOKEN` is a private bearer token of at least 32 characters shared with one trusted server. Generate it with `openssl rand -hex 32`.
- `JOBS_API_URL` is the trusted API origin `https://primitivesystems.dev`.
- `JOBS_API_KEY` is a separate read and run key for the project containing the active `inventory` job.

</EnvironmentVariables>

This is a single-caller API. Anyone with the bearer token can submit work and read any known forecast ID. Keep it out of browsers. For multiple users, authenticate each caller and scope every database operation to the authenticated owner.

## Submit once and read later

Run `neon dev --source functions/primitiveforecast/index.ts --port 8787`. Even with a local function, the calls below use the configured database and job service. In a second shell with only the caller's `FORECAST_TOKEN`, generate and save one lowercase UUID per request.

```sh
id=$(node -p 'crypto.randomUUID()')
url="http://localhost:8787/forecasts/$id"
curl -i -H "Authorization: Bearer $FORECAST_TOKEN" -H 'Content-Type: application/json' \
  -d '{"stock":300}' "$url"
curl -i -H "Authorization: Bearer $FORECAST_TOKEN" "$url"
```

<Operations>

- `POST /forecasts/<id>` accepts an integer stock level from 0 to 600. It returns HTTP 202 with `id` and `runId`. Changing the stock for an existing ID returns 409.
- `GET /forecasts/<id>` only reads. Repeat it later for the run status and, on success, `output`. With 300 units expect 49,415 stockouts in 100,000 trials.

</Operations>

If the first response goes missing, try GET first. A 404 means no row was found. HTTP 202 with `unconfirmed` means the key was saved but no receipt was recorded. The job may already be running. Repeat the original POST with the **same ID and stock** only if a late start is acceptable.

Concurrent POSTs can reach the provider more than once. Recovery relies on its idempotency guarantee for the saved key. Keep the same project and worker version while recovering. Reconcile old requests or copied branches before retrying. Postgres stores the request and run ID. Save the output separately if you need it beyond the provider's retention period.
