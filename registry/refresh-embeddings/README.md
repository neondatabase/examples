# Refresh embeddings on a schedule

This Neon Function runs every 15 minutes and embeds the rows in your `documents` table that are new or changed since the last run. It stores the vectors in a `document_embeddings` table in the same Postgres database, so your app's writes and your vector search read from one place, with no export step or separate vector store. The function uses [Hono](https://hono.dev), zod, and the AI SDK with `@neon/ai-sdk-provider`, and it calls an embedding model through AI Gateway.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new refresh-embeddings --install
```

The CLI writes `functions/refreshembeddings/index.ts` and declares the function in `neon.ts`. From `functions/refreshembeddings/index.neon.ts`, it also turns on AI Gateway and adds the schedule. It adds `EMBEDDINGS_FUNCTION_TOKEN` to `.env.example` and installs the template's dependencies.

## How it finds changed rows

Each run selects the documents that have no embedding yet, or whose `updated_at` is later than the `updated_at` stored with their embedding. It embeds them in batches of 32 and commits each batch, so every batch is a checkpoint. If a run stops partway, because it hits a timeout, the model call fails, or the function restarts, it loses only the batch in progress, and the next run starts from the first row that isn't embedded yet. There's no separate "last run" timestamp to fall behind or to reset.

- When a row's `updated_at` changed but the text the model sees didn't, the function records the new `updated_at` without calling the model.
- When a document is deleted, its embedding is deleted with it through a foreign key.
- When a document's content is empty or only whitespace, it has no embedding.
- When a batch fails, the function embeds its rows one at a time, so one row the model rejects can't hold back the rest. A rejected row has no embedding, and `document_embeddings.last_error` has the reason. It's retried on each later run, never twice in one run. After 3 failed runs, `GET /status` counts it as `failed`, and it's retried once a day, or as soon as its content changes. When every row in a batch fails, AI Gateway itself is most likely failing, so the run records the failures and stops with `503`.
- Each model call times out after 30 seconds. A run handles up to 1,000 rows or about 60 seconds of work, whichever comes first. When rows are left over, the response says `"more": true`, and the next run continues.
- Two runs never overlap. A run that starts while another is in progress returns `"skipped"` and does nothing. If the function stops in the middle of a run, Postgres releases the lock when the connection closes.

The schedule runs every 15 minutes, in UTC. To change it, edit `cron` under `triggers` in `neon.ts` and deploy again.

## Configure

Create a token for the routes that callers reach directly, and add it to `.env.local`:

```bash
echo "EMBEDDINGS_FUNCTION_TOKEN=$(openssl rand -hex 32)" >> .env.local
```

<EnvironmentVariables>

- `EMBEDDINGS_FUNCTION_TOKEN`: A random token of at least 32 characters, for example from `openssl rand -hex 32`. Callers send it as `Authorization: Bearer <token>` to `POST /refresh`, `GET /status`, and `POST /search`. Neon Function URLs are public, so the function requires the token.

</EnvironmentVariables>

The function reads a `documents` table with a `bigint` primary key `id`, a `content` text column, and an `updated_at` column of type `timestamptz`. It creates `document_embeddings` and its HNSW index on its first request, and turns on the `vector` extension. To create `documents`, open `psql` with the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`, and run:

```sql
create table documents (
  id bigserial primary key,
  content text not null,
  updated_at timestamptz not null default now()
);

create function documents_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

create trigger documents_touch before update on documents
  for each row execute function documents_touch();
```

The trigger sets `updated_at` on every update, so your app doesn't have to. It uses `clock_timestamp()`, the time of the update, and not `now()`, the time its transaction started. With `now()`, an update in a long transaction can be stamped earlier than an embedding made in the meantime, and the function would miss it. If you use an existing table, give it an `updated_at` column that changes on every update, or the function never sees the change.

If your table or columns differ, change the SQL at the top of `functions/refreshembeddings/index.ts`. `document_embeddings.document_id` references `documents(id)`, so change its type there too if your `id` isn't a `bigint`.

Deploy the function and its schedule:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. The requests below read the token from `.env.local`, so load the file into your shell first with `set -a; source .env.local; set +a`.

Add a few documents in `psql`:

```sql
insert into documents (content) values
  ('Branching gives every pull request its own copy of the database.'),
  ('Scale to zero suspends a compute when it has no connections.'),
  ('Point-in-time restore rewinds a branch to an earlier moment.');
```

Run a refresh without waiting for the schedule:

```bash
curl -s -X POST http://localhost:8787/refresh \
  -H "authorization: Bearer $EMBEDDINGS_FUNCTION_TOKEN"
```

```json
{ "ok": true, "embedded": 3, "unchanged": 0, "failed": 0, "cleared": 0, "more": false }
```

Search the embeddings:

```bash
curl -s -X POST http://localhost:8787/search \
  -H "authorization: Bearer $EMBEDDINGS_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query": "how do I undo a bad migration?", "limit": 2}'
```

```json
{
	"query": "how do I undo a bad migration?",
	"results": [
		{ "id": "3", "snippet": "Point-in-time restore rewinds a branch to an earlier moment.", "score": 0.51, "stale": false },
		{ "id": "1", "snippet": "Branching gives every pull request its own copy of the database.", "score": 0.4, "stale": false }
	]
}
```

Update a row and refresh again. Only that row is embedded:

```sql
update documents set content = 'Scale to zero suspends a compute after 5 minutes without connections.' where id = 2;
```

A result has `stale: true` when its document changed after its embedding was made, so the snippet is newer than the text that matched. The next run fixes it.

Your app can also search `document_embeddings` with SQL directly. Embed the query with the same model and the same `QUERY_INSTRUCTION` prefix that `index.ts` adds, or results rank worse. Then order by cosine distance, as `SEARCH_SQL` does.

## Routes

| Method | Path       | Auth                                   | Purpose                                                                                         |
| ------ | ---------- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST` | `/refresh` | Neon trigger delivery, or Bearer token | Embed new and changed documents. Returns `embedded`, `unchanged`, `failed`, `cleared`, and `more`         |
| `GET`  | `/status`  | Bearer `EMBEDDINGS_FUNCTION_TOKEN`     | Return counts of `documents`, `embedded`, `pending`, and `failed` rows                                    |
| `POST` | `/search`  | Bearer `EMBEDDINGS_FUNCTION_TOKEN`     | Take `query` (up to 2,000 characters) and an optional `limit` (1 to 20, default 5), and return the closest documents with a 300-character `snippet`, a `score`, and `stale` |
| `GET`  | `/`        | None                                   | The route list, table names, and model                                                          |

The function treats a request with the `x-neon-trigger-invocation-id` header as a trigger delivery. Neon strips `X-Neon-*` headers from public requests, so a caller can't send that header to skip the token.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The `/search` body isn't a JSON object, `query` is empty or longer than 2,000 characters, or `limit` isn't a whole number from 1 to 20. A trigger delivery doesn't match the trigger format. |
| `401` | The token is missing or wrong. A trigger delivery's `invocation_id` doesn't match its header. |
| `404` | The path isn't `/`, `/refresh`, `/status`, or `/search`. |
| `405` | The request used the wrong method. The `Allow` header names the right one. |
| `413` | The body is larger than 16 KB. |
| `503` | `EMBEDDINGS_FUNCTION_TOKEN` is shorter than 32 characters, the `documents` table or one of its columns is missing, or AI Gateway or a query failed. For the token, set it in `.env.local` and run `neon deploy --env .env.local`. For anything else, the logs have the cause. A failed refresh keeps the batches it already committed. Neon retries a trigger delivery that gets an error response, and the next scheduled run tries again. |

## Deploy

```bash
neon deploy --env .env.local
neon functions get refreshembeddings
neon triggers list
```

The URL from `neon functions get` ends in `/`, so append the route to it, for example `https://br-example-123456-refreshembeddings.compute.c-1.us-east-2.aws.neon.tech/status`.

`neon triggers list` shows the next run in `Next Run At`. Each run appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/refreshembeddings
```

If Function Triggers isn't enabled for the project, `neon deploy` returns `404` with `function triggers not available for this project`. Deploy the function alone with `neon functions deploy refreshembeddings --src functions/refreshembeddings/index.ts`, and call `POST /refresh` yourself until Function Triggers is enabled.

## Ways to adapt it

Give your agent one of these prompts:

- "Split long documents into chunks of about 1,000 characters and store one embedding per chunk, so search can match a passage in a long document."
- "Embed the title and body columns of my articles table instead of documents.content, and search it from my Next.js app with SQL."
- "Run the refresh right after each write instead of on a schedule, by calling POST /refresh from my app after it saves a document."

## Notes

- Embeddings come from `qwen3-embedding-0-6b` with 1,024 dimensions. The function embeds the first 8,000 characters of each document, so an edit after character 8,000 doesn't call the model. If you change the model, the dimensions, `MAX_EMBED_CHARS`, or `QUERY_INSTRUCTION`, drop `document_embeddings` so the next run embeds every document again.
- Each run wakes the database compute, so a schedule every 15 minutes keeps it from scaling to zero for long. Run it less often if fresh search results can wait.
- Each run compares every document with its embedding to find the changed ones. On a table of 100,000 short documents with nothing to embed, that took about 60 ms and the whole run about 0.5 seconds. For a much larger table, measure the run and consider a narrower query.
- AI Gateway usage is billed per token. A run that finds nothing to embed makes no model call. `POST /search` calls the model once per request and has no rate limit of its own, so keep the token on your server.
