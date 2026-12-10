# Delete old rows on a schedule

This Neon Function runs on a schedule and deletes rows older than a retention period. It works through each table in batches of 1,000 rows, and each batch is one transaction. With archiving on, the function writes each batch to a Neon Object Storage bucket as JSON Lines before it deletes the rows. If the write fails, the function deletes nothing from that batch. The function uses [Hono](https://hono.dev), and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new delete-old-data
```

The CLI writes `functions/deleteolddata/index.ts` and declares the function in `neon.ts`. It also adds the environment variables to `.env.example` and installs the template's dependencies.

## Add the schedule and the bucket

`neon functions new` copies the schedule and the `archives` bucket from `functions/deleteolddata/index.neon.ts` into `neon.ts`. The schedule purges every night at 03:00 UTC. To change the time, edit `cron` in that file before you deploy.

The cron has five fields and runs in UTC. Each run deletes at most 100,000 rows per table, and the next run continues with the rest.

If you don't want archives, leave `ARCHIVE_BEFORE_DELETE` empty or set it to `false`. The bucket then stays empty.

## Configure

Add the values to `.env.local`, and keep the Neon values already in the file:

```bash
echo "PURGE_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
echo "RETENTION_DAYS=30" >> .env.local
echo "ARCHIVE_BEFORE_DELETE=true" >> .env.local
```

<EnvironmentVariables>

- `PURGE_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`. Callers send it as `Authorization: Bearer <token>` to `POST /purge`. Neon Function URLs are public, so the function requires the token.
- `RETENTION_DAYS`: How many days of rows to keep. The function deletes rows older than this. A whole number from 1 to 3650. Defaults to 30 when empty.
- `ARCHIVE_BEFORE_DELETE`: Set to `true` to write each batch to the `archives` bucket as JSON Lines before the function deletes it. Leave empty or set to `false` to delete without archiving.

</EnvironmentVariables>

The template purges the `sessions` table by its `created_at` column, which must be a `timestamptz`. To create a `sessions` table for a test, open `psql` with the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`, and run:

```sql
create table sessions (
  id bigserial primary key,
  user_id text,
  created_at timestamptz not null default now()
);
```

To purge other tables, change `TARGETS` at the top of `functions/deleteolddata/index.ts`. Each target needs a table name and a `timestamptz` column, both written as plain lowercase identifiers. A target can be a partitioned table.

Deploy the function, the trigger, and the bucket:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. `GET /` lists the targets and the default retention. `neon dev` uses your branch's database, so a purge you run locally deletes real rows. Try it on a [branch](https://neon.com/docs/introduction/branching) you can throw away.

The request below reads the token from `.env.local`, so load the file into your shell first with `set -a; source .env.local; set +a`. Run a purge with the token:

```bash
curl -s -X POST http://localhost:8787/purge \
  -H "authorization: Bearer $PURGE_FUNCTION_TOKEN"
```

```json
{
	"ok": true,
	"cutoff": "2026-10-29T08:00:00.000Z",
	"retention_days": 30,
	"archive": { "bucket": "archives", "run_id": "2f0c1b7e-..." },
	"results": [
		{
			"table": "sessions",
			"deleted": 2501,
			"archived": [
				"sessions/2f0c1b7e-.../0001.jsonl",
				"sessions/2f0c1b7e-.../0002.jsonl",
				"sessions/2f0c1b7e-.../0003.jsonl"
			],
			"has_more": false
		}
	]
}
```

Each archive file holds up to 1,000 rows, one JSON object per line. `has_more` is `true` when the run stopped at its limit of 100,000 rows, and the next run continues.

## Routes

| Method | Path     | Auth                                                    | Purpose                                                                         |
| ------ | -------- | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `POST` | `/purge` | Neon trigger delivery, or Bearer `PURGE_FUNCTION_TOKEN` | Delete rows past the cutoff in batches, archiving each batch first when enabled |
| `GET`  | `/`      | None                                                    | The targets, the default retention, and the route list                          |

The function treats a request with the `x-neon-trigger-invocation-id` header as a trigger delivery. Neon strips `X-Neon-*` headers from public requests, so a caller can't send that header to skip the token. A purge with the token ignores any body and always uses `RETENTION_DAYS`.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | A trigger delivery doesn't match the trigger format, or its `scheduled_at` isn't a date. |
| `401` | The token is missing or wrong. A trigger delivery's `invocation_id` doesn't match its header. |
| `404` | The path isn't `/` or `/purge`. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `502` | A batch failed, for example because the archive upload failed. The function rolled that batch back, so its rows are still in the table. Batches that finished earlier stay deleted. The logs have the cause. |
| `503` | `PURGE_FUNCTION_TOKEN` is shorter than 32 characters, `RETENTION_DAYS` isn't a whole number from 1 to 3650, or a name in `TARGETS` isn't a plain lowercase identifier. Fix the value and run `neon deploy --env .env.local`. |

## Deploy

```bash
neon deploy --env .env.local
neon functions get deleteolddata
neon triggers list
```

The URL from `neon functions get` ends in `/`, so append the route to it, for example `https://br-example-123456-deleteolddata.compute.c-1.us-east-2.aws.neon.tech/purge`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/deleteolddata
```

If Function Triggers isn't enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy deleteolddata --src functions/deleteolddata/index.ts`. Create the trigger with `neon triggers create` after Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Purge the `audit_logs` table after 90 days, and keep the `created_at` timestamp as the cutoff column."
- "Soft-delete the `comments` rows older than a year instead of removing them, and skip rows where `pinned` is true."
- "Before the purge, count the rows that will be deleted and post the count to my Slack channel."

## Notes

- To restore from an archive, load the JSON Lines back into the table. Each line is the row as it was, so the `id` values stay the same.
- Archives stay in the bucket until you delete them. The template doesn't remove them, because your team decides how long to keep archives. To remove old archive folders, add a lifecycle rule or a second scheduled job.
- This template deletes rows. It doesn't replace Neon's backups or point-in-time restore. Use it to keep a table small, not as a backup.
- Neon retries a trigger delivery that gets an error response. Each attempt has a new run ID, so a retry writes new archive files and never overwrites earlier ones. If an upload succeeds and the commit then fails, the next run archives those rows again, so an archive can hold a row twice.
