# Export a user's rows as CSV with FastAPI

This Python Neon Function lets a signed-in user download their own rows as CSV. It checks a Managed Better Auth JWT and filters every query on that user's ID. Small exports come back in the response. The function writes large exports to a Neon Object Storage bucket and returns a link that expires after an hour. It's the Python version of the [`export-csv`](../export-csv) template, built with [FastAPI](https://fastapi.tiangolo.com/), [psycopg](https://www.psycopg.org/psycopg3/), [PyJWT](https://pyjwt.readthedocs.io/), and [boto3](https://boto3.amazonaws.com/v1/documentation/api/latest/index.html).

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new export-csv-python --slug exportcsv
```

The CLI writes `functions/exportcsv/pyproject.toml` and `functions/exportcsv/main.py`, locks the project's dependencies with `uv lock`, and declares the function in `neon.ts` with `runtime: "python314"`.

## Turn on Auth and add the bucket

A Python template can't turn on services for you yet, so add Managed Better Auth and the `exports` bucket to `neon.ts` yourself:

```bash
neon config add auth
neon config add bucket exports
```

These set `auth: true` and add `exports: { access: "private" }` under `buckets`. `neon deploy` creates both. Neon then injects the bucket's `AWS_*` credentials and endpoint, which boto3 reads with no setup.

Once Auth is on, Neon injects `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL` into the function. The function reads them to check tokens, so you don't set them yourself.

Create the table the template reads. Open `psql` with the `DATABASE_URL` in `.env.local`, for example `source .env.local && psql "$DATABASE_URL"`, and run the SQL below. `user_id` holds the Neon Auth user ID, which is the `sub` claim in the token. Until the table exists, `/export` returns `503`.

```sql
create table orders (
  id bigserial primary key,
  user_id text not null,
  created_at timestamptz not null default now(),
  status text not null,
  total_cents integer not null
);
```

If your table differs, change `TABLE`, `USER_COLUMN`, `KEY_COLUMN`, and `COLUMNS` at the top of `functions/exportcsv/main.py`. `KEY_COLUMN` must be an integer column, because the function reads the table in pages ordered by it.

Deploy the function, the bucket, and Auth:

```bash
neon deploy
neon functions get exportcsv
```

`neon deploy` also pulls `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL` into `.env.local`. `neon functions get` prints the function's public URL, and `GET /` on it reports whether Auth is enabled. Right after the first deploy, a request can still reach the deployment from before Auth was on and report `"auth": "not enabled"`. Wait a minute and try again.

## Call it

The export route needs a token from a signed-in user. In your app, get the token from the user's session. To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a token:

```bash
source .env.local
URL=<function-url>
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"export-test@example.com","password":"a-long-test-password","name":"Export Test"}'
ACCESS_TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)

curl -s -o orders.csv "${URL%/}/export" \
  -H "authorization: Bearer $ACCESS_TOKEN"
```

The response depends on how many rows the user has:

| Rows              | Response                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| 5,000 or fewer    | `200` with `text/csv`, sent as an attachment named `orders.csv`                                       |
| More than 5,000   | `200` with JSON that holds a `downloadUrl`, a `key`, the `rows` count, and `expiresIn` (3600 seconds) |
| More than 500,000 | `413`, because the function builds the whole file in memory                                           |

Each user can export 20 times a day in UTC. After that, `/export` returns `429`. To change the limit, edit `DAILY_EXPORTS_PER_USER` at the top of `functions/exportcsv/main.py`.

Download the file from the link:

```bash
curl -s -o orders.csv "<downloadUrl>"
```

## Routes

| Method | Path      | Auth                                  | Purpose                                                                          |
| ------ | --------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| `GET`  | `/export` | Bearer token from Managed Better Auth | The signed-in user's rows as CSV, or a link to the file when there are many rows |
| `GET`  | `/`       | None                                  | The table, the columns, and whether Auth is enabled                              |

A user never sees another user's rows, because every query filters on the `sub` claim from the verified token.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `401` | The token is missing, malformed, expired, or signed with the wrong key. |
| `404` | The path isn't `/` or `/export`. |
| `405` | The request used a method other than `GET`. The `Allow` header says `GET`. |
| `413` | The user has more than 500,000 rows. |
| `429` | The user has used their 20 exports for the day. |
| `502` | The function couldn't write a large export to the bucket. |
| `503` | Managed Better Auth isn't set up, so run `neon config add auth` and `neon deploy`. Or the query failed, for example because the table doesn't exist. The logs have the cause. |

## Logs

Errors the function logs, such as a failed query or a failed upload, appear with their traceback:

```bash
neon logs query --source function --service-name neon-function/exportcsv
```

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/exportcsv`, with the branch's variables from `.env.local`:

```bash
cd functions/exportcsv
uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload
```

Then call `http://127.0.0.1:8000/export` with the same token. `.env.local` holds the branch's Auth and bucket variables after `neon deploy`, so the local app checks tokens and writes large exports to the same bucket as the deployed function.

## Ways to adapt it

Give your agent one of these prompts:

- "Let users export only the orders from the last 90 days, with a `from` and `to` query parameter that default to the last 90 days."
- "Add a `GET /export.json` route that returns the same rows as JSON, and keep the same token check."
- "Include the user's `email` from `neon_auth.user` in the export, and leave out the `user_id` column."

## Notes

- A text value that starts with `=`, `+`, `-`, `@`, a tab, or a carriage return gets a leading apostrophe in the CSV, so spreadsheet programs show it as text. Number columns aren't changed, because psycopg returns `integer`, `bigint`, and `numeric` values as Python numbers. Timestamps are written in UTC, such as `2026-12-23T11:24:31.346Z`.
- The function reads the count and every page in one repeatable-read transaction, so the file matches the `rows` count even while rows change.
- The function builds the whole CSV in memory before it returns or uploads it. It reads the table in pages of 1,000 rows, and `MAX_EXPORT_ROWS` caps the total. Keep the cap at a size the function can hold.
- Exported files stay in the `exports` bucket until the user's next export, which deletes their files whose links have expired. To remove files sooner, delete them on a schedule, or with `neon buckets object delete`.
- Anyone who has a download link can download the file until the link expires an hour later. Send the link only to the user who asked for it.
- Managed Better Auth tokens expire after 15 minutes, so have your app fetch a fresh token before it calls this route.
