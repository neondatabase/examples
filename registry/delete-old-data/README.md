# Delete old rows on a schedule

This Neon Function deletes rows older than a retention period on a schedule. It works through each table in batches, and each batch is one transaction. If you turn on archiving, each batch is written to a Neon Object Storage bucket as JSON Lines before it is deleted, so a batch that fails to archive is never deleted. It's built on [Hono](https://hono.dev), and it checks each schedule delivery with `parseTrigger` from `@neon/functions/hono`.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new delete-old-data
```

The CLI writes `functions/deleteolddata/index.ts`, declares the function in `neon.ts`, adds the environment variables to `.env.example`, and installs the template's dependencies.

## Add the schedule and the bucket

`neon functions new` adds the schedule and the `archives` bucket to `neon.ts`, from `functions/deleteolddata/index.neon.ts`. This one purges every night at 03:00 UTC. To change the time, edit `cron` in that file before you deploy.

The cron uses five fields in UTC. Each run deletes at most 100,000 rows per table. A bigger backlog continues on the next run.

If you do not want archives, keep `ARCHIVE_BEFORE_DELETE` empty or set it to `false`. The bucket stays empty.

## Configure

Add the values to `.env.local`, keeping the Neon values already there:

```bash
echo "PURGE_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
echo "RETENTION_DAYS=30" >> .env.local
echo "ARCHIVE_BEFORE_DELETE=true" >> .env.local
```

<EnvironmentVariables>

- `PURGE_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`, that callers send as `Authorization: Bearer <token>` to `POST /purge`. Neon Function URLs are public, so the function requires it.
- `RETENTION_DAYS`: How many days of rows to keep. Rows older than this are deleted. A whole number from 1 to 3650. Defaults to 30 when empty.
- `ARCHIVE_BEFORE_DELETE`: Set to `true` to write each batch to the `archives` bucket as JSON Lines before it is deleted. Leave empty or set to `false` to delete without archiving.

</EnvironmentVariables>

The template purges the `sessions` table by its `created_at` column, which must be a `timestamptz`. The table is created like this for a quick test. Run the SQL with `psql` and the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`.

```sql
create table sessions (
  id bigserial primary key,
  user_id text,
  created_at timestamptz not null default now()
);
```

To purge other tables, change `TARGETS` at the top of `functions/deleteolddata/index.ts`. Each target needs a table name and a timestamptz column, both written as plain lowercase identifiers.

Deploy so the function, trigger, and bucket are live:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. `GET /` lists the targets and the retention setting. `neon dev` uses your branch's real database, so a purge you run locally deletes real rows. Try it on a [branch](https://neon.com/docs/introduction/branching) you can throw away. The request reads the token from `.env.local`, so load it into your shell first with `set -a; source .env.local; set +a`. Run a purge by hand with the token:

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
			"hasMore": false
		}
	]
}
```

Each archive file holds up to 1,000 rows, one JSON object per line. `hasMore` is `true` when the run stopped at its batch limit. The next run continues the work.

## Routes

| Method | Path     | Auth                                                    | Purpose                                                                         |
| ------ | -------- | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `POST` | `/purge` | Neon trigger delivery, or Bearer `PURGE_FUNCTION_TOKEN` | Delete rows past the cutoff in batches, archiving each batch first when enabled |
| `GET`  | `/`      | None                                                    | The targets, the default retention, and the route list                          |

A request that carries the `x-neon-trigger-invocation-id` header is checked as a trigger delivery. Neon strips `X-Neon-*` headers from public requests, so a caller cannot send one to skip the token.

## Deploy

```bash
neon deploy --env .env.local
neon functions get deleteolddata
neon triggers list
```

The URL from `neon functions get` already ends in `/`, so add the route to it, for example `https://br-example-123456-deleteolddata.compute.c-1.us-east-2.aws.neon.tech/purge`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/deleteolddata
```

Until Function Triggers is enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy deleteolddata --src functions/deleteolddata/index.ts`, then create the trigger with `neon triggers create` once Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Purge the `audit_logs` table after 90 days, and keep the `created_at` timestamp as the cutoff column."
- "Soft-delete the `comments` rows older than a year instead of removing them, and skip rows where `pinned` is true."
- "Before the purge, count the rows that will be deleted and post the count to my Slack channel."

## Notes

- Restoring from an archive means loading the JSON Lines back into the table. The archive keeps each row as it was, so the `id` values stay the same.
- Archives stay in the bucket until you delete them. Add a lifecycle rule or a second scheduled job to remove old archive folders. The template does not remove them, because the retention for archives is a decision for your team.
- This template deletes rows and does not replace Neon's backups or point-in-time restore. Use it to keep a table small, not as a backup.
- A retry after a failure starts a new run id, so the archive files from the earlier attempt are kept and never overwritten.
