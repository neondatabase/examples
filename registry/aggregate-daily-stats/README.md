# Roll up daily stats in Postgres

This Neon Function runs on a schedule and rolls up each UTC day's orders into a `daily_stats` table. Your dashboard reads one row per day from `daily_stats` instead of scanning every order. `GET /stats` returns the rows for a date range. The function uses [Hono](https://hono.dev) and zod, and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new aggregate-daily-stats
```

The CLI writes `functions/aggregatedailystats/index.ts` and declares the function in `neon.ts`. It also adds `STATS_FUNCTION_TOKEN` to `.env.example` and installs the template's dependencies.

## Add the schedule

`neon functions new` copies the schedule from `functions/aggregatedailystats/index.neon.ts` into `neon.ts`. The schedule runs at 00:10 UTC, after the previous day has ended. To change the time, edit `cron` in that file before you deploy.

The cron has five fields and runs in UTC. Each run recomputes the previous UTC day from scratch, so a second run for the same day doesn't count an order twice. The schedule rolls up only yesterday. If an order arrives after its day was rolled up, `daily_stats` doesn't include it until you roll up that day again with `POST /rollup` and its `date`. To pick up late orders on every run, use the last prompt in [Ways to adapt it](#ways-to-adapt-it).

## Configure

Create a token for the routes that callers reach directly, and add it to `.env.local`:

```bash
echo "STATS_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `STATS_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`. Callers send it as `Authorization: Bearer <token>` to `GET /stats` and `POST /rollup`. Neon Function URLs are public, so the function requires the token.

</EnvironmentVariables>

The rollup reads an `orders` table with a `created_at` column of type `timestamptz` and an integer `total_cents` column. The function creates `daily_stats` on its first request. To create `orders`, open `psql` with the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`, and run:

```sql
create table orders (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  total_cents integer not null
);
```

If your table or columns differ, change `ROLLUP_SQL` at the top of `functions/aggregatedailystats/index.ts`. Keep the `day`, `orders`, `revenue_cents`, and `updated_at` columns in the `insert`, because `GET /stats` reads them from `daily_stats`.

Deploy the function and its schedule:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. The requests below read the token from `.env.local`, so load the file into your shell first with `set -a; source .env.local; set +a`.

Roll up one day with the token. Send no body to roll up yesterday in UTC, or `{"date": "YYYY-MM-DD"}` for another day. Any other body returns `400`:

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

A second rollup for the same day updates the same row. A day with no orders gets a row of zeros once it is rolled up. A day that was never rolled up, such as a day before you deployed, has no row, and `/stats` leaves it out.

## Routes

| Method | Path      | Auth                                   | Purpose                                                                                                                                                       |
| ------ | --------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/rollup` | Neon trigger delivery, or Bearer token | Recompute one UTC day. A trigger rolls up the day before its scheduled time. A token request takes an optional `date` as `YYYY-MM-DD` and defaults to yesterday |
| `GET`  | `/stats`  | Bearer `STATS_FUNCTION_TOKEN`          | Return the rows from `from` to `to`, both `YYYY-MM-DD`, for up to 366 days                                                                                    |
| `GET`  | `/`       | None                                   | The route list and the table name                                                                                                                             |

The function treats a request with the `x-neon-trigger-invocation-id` header as a trigger delivery. Neon strips `X-Neon-*` headers from public requests, so a caller can't send that header to skip the token.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The `/rollup` body has a key other than `date`, isn't a JSON object, or has a date that doesn't exist. `/stats` is missing `from` or `to`, has a bad date, has `from` after `to`, or covers more than 366 days. A trigger delivery doesn't match the trigger format. Dates run from `0001-01-01` to `9999-12-30`. |
| `401` | The token is missing or wrong. A trigger delivery's `invocation_id` doesn't match its header. |
| `404` | The path isn't `/`, `/rollup`, or `/stats`. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `503` | `STATS_FUNCTION_TOKEN` is shorter than 32 characters, or the query failed. For the token, set it in `.env.local` and run `neon deploy --env .env.local`. For a query, the logs have the cause. |

## Deploy

```bash
neon deploy --env .env.local
neon functions get aggregatedailystats
neon triggers list
```

The URL from `neon functions get` ends in `/`, so append the route to it, for example `https://br-example-123456-aggregatedailystats.compute.c-1.us-east-2.aws.neon.tech/stats`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/aggregatedailystats
```

If Function Triggers isn't enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy aggregatedailystats --src functions/aggregatedailystats/index.ts`. Create the trigger with `neon triggers create` after Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Add a daily row for signups from the users table, with a new_users column, and return it from GET /stats."
- "Roll up counts by country as well as by day, so the dashboard can filter by country."
- "Also roll up the previous seven days on every run, so late orders are picked up without a manual backfill."

## Notes

- Each rollup reads one day of orders. Once `orders` is large, add an index on `orders(created_at)`, or each run scans the whole table.
- The rollup runs in one transaction, so a failed run leaves the previous row in place. Neon retries a trigger delivery that gets an error response, and a retry recomputes the same day.
- `GET /stats` requires the token because it returns business totals. If a public dashboard needs the numbers, call `/stats` from your server and keep the token there.
