# Send a daily database report

This Neon Function runs a few read-only SQL queries on a schedule. It sends a summary of the last 24 hours to Slack, by email with Resend, or both. The `sql-alerts` template posts only when a check crosses a threshold. This template sends the report on every run, whatever the numbers are. It uses [Hono](https://hono.dev) and zod, and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new send-daily-report
```

The CLI writes `functions/senddailyreport/index.ts` and declares the function in `neon.ts`. It also adds the environment variables to `.env.example` and installs the template's dependencies.

## Add the schedule

`neon functions new` copies the schedule from `functions/senddailyreport/index.neon.ts` into `neon.ts`. The function sends the report every day at 08:00 UTC. To change the time, edit `cron` in that file before you deploy.

The cron has five fields and runs in UTC. Each report covers the 24 hours that end at the scheduled time. The 08:00 report covers 08:00 the day before through 08:00 today.

## Configure

Set up Slack, email, or both. Slack needs an [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel that gets the report. Email needs a [Resend](https://resend.com) API key and a sender address on a domain you have verified in Resend.

Add the values to `.env.local`, and keep the Neon values already in the file:

```bash
echo "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/XXXX" >> .env.local
echo "RESEND_API_KEY=re_XXXX" >> .env.local
echo "REPORT_EMAIL_TO=team@example.com" >> .env.local
echo "REPORT_FROM_EMAIL=reports@example.com" >> .env.local
echo "REPORT_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `SLACK_WEBHOOK_URL`: Slack incoming webhook URL for the channel that gets the report. Set this, or set `RESEND_API_KEY`, `REPORT_EMAIL_TO`, and `REPORT_FROM_EMAIL`, or set all four.
- `RESEND_API_KEY`: Resend API key with permission to send email. The function sends email only when `REPORT_EMAIL_TO` and `REPORT_FROM_EMAIL` are also set.
- `REPORT_EMAIL_TO`: Recipient address for the report. Separate several addresses with commas.
- `REPORT_FROM_EMAIL`: Sender address for the report. Use an address on a domain you have verified in Resend.
- `REPORT_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`. Callers send it as `Authorization: Bearer <token>` to `GET /preview`. Neon Function URLs are public, so the function requires the token.

</EnvironmentVariables>

The template reads the tables below. Each table needs a `created_at` column of type `timestamptz`, and `orders` also needs `total_cents`. If your schema differs, change the `SECTIONS` list at the top of `functions/senddailyreport/index.ts`. Until the tables exist, `/preview` and `/send` return `502`. To create them, open `psql` with the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`, and run:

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

Deploy the function and its schedule:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. The requests below read the token from `.env.local`, so load the file into your shell first with `set -a; source .env.local; set +a`. `GET /` lists the sections and the configured channels. It doesn't return any secret values.

Get the report as JSON:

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

To send a report locally, call `POST /send` with the request the schedule sends. `neon dev` serves only Functions and doesn't run the schedule, so you send the trigger delivery yourself. The function posts to every configured channel, so use a test Slack channel or inbox. With the placeholder values from this README, the request returns `502`:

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

## Routes

| Method | Path       | Auth                           | Purpose                                                                             |
| ------ | ---------- | ------------------------------ | ----------------------------------------------------------------------------------- |
| `POST` | `/send`    | Neon trigger delivery only     | Run the queries, send the report to each configured channel, and return the figures |
| `GET`  | `/preview` | Bearer `REPORT_FUNCTION_TOKEN` | Return the figures for the last 24 hours as JSON, without sending anything          |
| `GET`  | `/`        | None                           | The section list, the configured channels, and the route list                       |

`POST /send` compares the `x-neon-trigger-invocation-id` header with `invocation_id` in the body. Neon strips `X-Neon-*` headers from public requests, so only a trigger delivery can carry that header.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The `/send` body isn't a schedule trigger delivery, or `scheduled_at` isn't a date. |
| `401` | The `/send` request has no `x-neon-trigger-invocation-id` header, or the header doesn't match `invocation_id`. A `/preview` request has a missing or wrong token. |
| `404` | The path isn't `/`, `/send`, or `/preview`. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `502` | A query failed, `REPORT_FROM_EMAIL` is missing while email is configured, or Slack or Resend rejected the report. The logs have the cause. |
| `503` | No channel is configured, or `REPORT_FUNCTION_TOKEN` is shorter than 32 characters. Set the values in `.env.local`, then run `neon deploy --env .env.local`. |

## Deploy

```bash
neon deploy --env .env.local
neon functions get senddailyreport
neon triggers list
```

The URL from `neon functions get` ends in `/`, so append the route to it, for example `https://br-example-123456-senddailyreport.compute.c-1.us-east-2.aws.neon.tech/preview`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/senddailyreport
```

If Function Triggers isn't enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy senddailyreport --src functions/senddailyreport/index.ts`. Create the trigger with `neon triggers create` after Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Add a section to the daily report that counts failed payments from the payments table, and include the total amount."
- "Send the report every Monday at 09:00 Eastern time and cover the previous seven days instead of one."
- "Post the report to Slack only when the error count is above zero, and keep the email as a full digest."

## Notes

- If any query fails, the function sends nothing and returns `502`, and the error goes to the logs. Neon retries a delivery that gets an error response, so fix the query or disable the trigger.
- Each query runs in a read-only transaction with a 15-second `statement_timeout`. A query that writes fails and changes nothing.
- The function sends the email first and posts to Slack second. If Resend fails, the function stops before Slack, and the retry sends both. Resend drops a repeated email, because each request carries an idempotency key built from the trigger invocation ID. Slack webhooks don't accept an idempotency key, so the function posts to Slack only after the email succeeds, and a retry posts again only if the Slack post itself failed.
- The window is the last 24 hours in UTC. To report on a different span, change `WINDOW_HOURS` at the top of `functions/senddailyreport/index.ts`.
