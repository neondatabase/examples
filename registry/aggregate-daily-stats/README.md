# Roll up daily stats in Postgres

This Neon Function rolls up each UTC day's orders into a `daily_stats` table on a schedule. Your dashboard reads one row per day from `daily_stats` instead of scanning every order. A `GET /stats` route returns the rows for any date range. It's built on [Hono](https://hono.dev) and zod, and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new aggregate-daily-stats
```

The CLI writes `functions/aggregatedailystats/index.ts`, declares the function in `neon.ts`, adds `STATS_FUNCTION_TOKEN` to `.env.example`, and installs the template's dependencies.

## Add the schedule

`neon functions new` adds the schedule to `neon.ts`, from `functions/aggregatedailystats/index.neon.ts`. This one runs at 00:10 UTC, so the previous day has finished. To change the time, edit `cron` in that file before you deploy.

The cron uses five fields in UTC. Each run recomputes the previous UTC day from scratch, so rerunning a day never double-counts. The schedule only rolls up yesterday, though. An order that arrives after its day was rolled up isn't counted until you roll that day up again with `POST /rollup` and its `date`, or adapt the schedule to cover more days (see the last prompt in [Ways to adapt it](#ways-to-adapt-it)).

## Configure

Create a token for the routes that callers reach directly, and add it to `.env.local`:

```bash
echo "STATS_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `STATS_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`, that callers send as `Authorization: Bearer <token>` to `GET /stats` and `POST /rollup`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

The rollup reads an `orders` table with a `created_at` column of type `timestamptz` and a `total_cents` integer column. The function creates `daily_stats` the first time it runs. Run the SQL with `psql` and the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`.

```sql
create table orders (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  total_cents integer not null
);
```

If your table or columns differ, change `ROLLUP_SQL` at the top of `functions/aggregatedailystats/index.ts`. Keep the `day`, `orders`, `revenue_cents`, and `updated_at` columns in the `insert` so the `daily_stats` table matches the rest of the template.

Deploy so the function and its schedule are live:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. The requests below read the token from `.env.local`, so load it into your shell first with `set -a; source .env.local; set +a`. Roll up one day by hand with the token. Send no body to roll up yesterday in UTC, or `{"date": "YYYY-MM-DD"}` for another day. Any other body returns `400`:

```bash
curl -s -X POST http://localhost:8787/rollup \
  -H "authorization: Bearer $STATS_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"date": "2026-01-31"}'
```

```json
{ "ok": true, "day": "2026-01-31", "orders": 48, "revenue_cents": 182400 }
```

Read a range back:

```bash
curl -s "http://localhost:8787/stats?from=2026-01-01&to=2026-01-31" \
  -H "authorization: Bearer $STATS_FUNCTION_TOKEN"
```

```json
{
	"from": "2026-01-01",
	"to": "2026-01-31",
	"days": [{ "day": "2026-01-31", "orders": 48, "revenue_cents": 182400 }]
}
```

Running the rollup again for the same day updates the same row. A day that has been rolled up with no orders gets a row of zeros. Days that were never rolled up, such as days before you deployed, have no row, so `/stats` skips them.

## Routes

| Method | Path      | Auth                                   | Purpose                                                                                                                                                           |
| ------ | --------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/rollup` | Neon trigger delivery, or Bearer token | Recompute one UTC day. A trigger rolls up the day before its scheduled time. A token request takes an optional `date` (`YYYY-MM-DD`), which defaults to yesterday |
| `GET`  | `/stats`  | Bearer `STATS_FUNCTION_TOKEN`          | Return the rows from `from` to `to`, both `YYYY-MM-DD`, up to 366 days                                                                                            |
| `GET`  | `/`       | None                                   | The route list and the table name                                                                                                                                 |

A request that carries the `x-neon-trigger-invocation-id` header is checked as a trigger delivery. Neon strips `X-Neon-*` headers from public requests, so a caller cannot send one to skip the token.

## Deploy

```bash
neon deploy --env .env.local
neon functions get aggregatedailystats
neon triggers list
```

The URL from `neon functions get` already ends in `/`, so add the route to it, for example `https://br-example-123456-aggregatedailystats.compute.c-1.us-east-2.aws.neon.tech/stats`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/aggregatedailystats
```

Until Function Triggers is enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy aggregatedailystats --src functions/aggregatedailystats/index.ts`, then create the trigger with `neon triggers create` once Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Add a daily row for signups from the users table, with a new_users column, and return it from GET /stats."
- "Roll up counts by country as well as by day, so the dashboard can filter by country."
- "Also roll up the previous seven days on every run, so late orders are picked up without a manual backfill."

## Notes

- Each rollup reads the orders for one day. Add an index on `orders(created_at)` once the table is large, or each run scans the whole table.
- The rollup runs in one transaction, so a failed run leaves the previous row in place.
- `GET /stats` is protected because it returns business totals. If a public dashboard needs the numbers, call it from your server and keep the token there.
