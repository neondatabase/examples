# Send a daily database report

This Neon Function runs a few read-only SQL queries on a schedule and sends a summary of the last 24 hours to Slack, by email with Resend, or both. Unlike the sql-alerts template, which posts only when a check crosses a threshold, this template sends the same kind of digest on every run, whatever the numbers are. It's built on [Hono](https://hono.dev) and zod, and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new send-daily-report
```

The CLI writes `functions/senddailyreport/index.ts`, declares the function in `neon.ts`, adds the environment variables to `.env.example`, and installs the template's dependencies.

## Add the schedule

`neon functions new` adds the schedule to `neon.ts`, from `functions/senddailyreport/index.neon.ts`. This one sends the report every day at 08:00 UTC. To change the time, edit `cron` in that file before you deploy.

The cron uses five fields in UTC. Each report covers the 24 hours that end at the scheduled time, so the 08:00 report covers 08:00 the day before through 08:00 today.

## Configure

Choose a channel, or set up both. Slack needs an [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel that should get the report. Email needs a [Resend](https://resend.com) API key and a sender address on a domain you have verified in Resend.

Add the values to `.env.local`, keeping the Neon values already there:

```bash
echo "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/XXXX" >> .env.local
echo "RESEND_API_KEY=re_XXXX" >> .env.local
echo "REPORT_EMAIL_TO=team@example.com" >> .env.local
echo "REPORT_FROM_EMAIL=reports@example.com" >> .env.local
echo "REPORT_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `SLACK_WEBHOOK_URL`: Slack incoming webhook URL for the channel that gets the report. Set this, or set `RESEND_API_KEY`, `REPORT_EMAIL_TO`, and `REPORT_FROM_EMAIL`, or both.
- `RESEND_API_KEY`: Resend API key with permission to send email. Used together with `REPORT_EMAIL_TO` and `REPORT_FROM_EMAIL`.
- `REPORT_EMAIL_TO`: Recipient address for the report. Separate several addresses with commas.
- `REPORT_FROM_EMAIL`: Sender address for the report. Use an address on a domain you have verified in Resend.
- `REPORT_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`, that callers send as `Authorization: Bearer <token>` to `GET /preview`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

The template reads these tables. Each one needs a `created_at` column of type `timestamptz`, and `orders` also needs `total_cents`. If your schema differs, change the `SECTIONS` list at the top of `functions/senddailyreport/index.ts`. Until the tables exist, `/preview` and `/send` return `502`. Run the SQL with `psql` and the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`.

```sql
create table signups (id bigserial primary key, created_at timestamptz not null default now());
create table orders (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  total_cents integer not null
);
create table app_errors (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  message text
);
```

Deploy so the function and its schedule are live:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. The requests below read the token from `.env.local`, so load it into your shell first with `set -a; source .env.local; set +a`. `GET /` lists the sections and the channels that are configured. It never returns the values of your secrets.

Get the report as JSON. This needs the token from `.env.local`:

```bash
curl -s http://localhost:8787/preview \
  -H "authorization: Bearer $REPORT_FUNCTION_TOKEN"
```

```json
{
	"window": {
		"start": "2026-11-27T08:00:00.000Z",
		"end": "2026-11-28T08:00:00.000Z"
	},
	"sections": [
		{ "id": "signups", "title": "Signups", "metrics": { "new_users": 12 } },
		{ "id": "orders", "title": "Orders", "metrics": { "orders": 48, "revenue_cents": 182400 } },
		{ "id": "errors", "title": "Errors", "metrics": { "errors": 3 } }
	]
}
```

To send a report locally, call `POST /send` the way the schedule does. `neon dev` serves only Functions, so send the trigger delivery yourself. The request posts to every configured channel for real, so use a test Slack channel or inbox. With the placeholder values from this README, it returns `502`:

```bash
curl -s -X POST http://localhost:8787/send \
  -H 'content-type: application/json' \
  -H 'x-neon-trigger-invocation-id: local-dev' \
  -d '{
    "version": 1,
    "invocation_id": "local-dev",
    "trigger": { "type": "schedule", "id": "trigger-local", "name": "send-report" },
    "data": { "scheduled_at": "2026-11-28T08:00:00Z" }
  }'
```

Without the header, `POST /send` returns `401`. A body that does not match the trigger format returns `400`.

## Routes

| Method | Path       | Auth                           | Purpose                                                                             |
| ------ | ---------- | ------------------------------ | ----------------------------------------------------------------------------------- |
| `POST` | `/send`    | Neon trigger delivery only     | Run the queries, send the report to each configured channel, and return the figures |
| `GET`  | `/preview` | Bearer `REPORT_FUNCTION_TOKEN` | Return the figures for the last 24 hours as JSON, without sending anything          |
| `GET`  | `/`        | None                           | The section list, the configured channels, and the route list                       |

`POST /send` checks the `x-neon-trigger-invocation-id` header against `invocation_id` in the body. Neon strips `X-Neon-*` headers from requests that callers send, so a request that carries the header came from a trigger.

## Deploy

```bash
neon deploy --env .env.local
neon functions get senddailyreport
neon triggers list
```

The URL from `neon functions get` already ends in `/`, so add the route to it, for example `https://br-example-123456-senddailyreport.compute.c-1.us-east-2.aws.neon.tech/preview`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/senddailyreport
```

Until Function Triggers is enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy senddailyreport --src functions/senddailyreport/index.ts`, then create the trigger with `neon triggers create` once Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Add a section to the daily report that counts failed payments from the payments table, and include the total amount."
- "Send the report every Monday at 09:00 Eastern time and cover the previous seven days instead of one."
- "Post the report to Slack only when the error count is above zero, and keep the email as a full digest."

## Notes

- A failed query fails the whole report, so nothing is sent with missing figures. The route returns `502`, and the error goes to the logs. Neon retries a delivery that gets a non-`2xx` response, so fix a broken query quickly or disable the trigger until you do.
- Each query runs in a read-only transaction with a 15-second `statement_timeout`. A query that writes fails instead of changing data.
- A retry after a partial failure can post to Slack twice, because Slack webhooks do not accept an idempotency key. Email is safe to retry, because the Resend request uses a key that is unique to each trigger invocation.
- The window is the last 24 hours in UTC. Change `WINDOW_HOURS` at the top of `functions/senddailyreport/index.ts` to report on a different span.
