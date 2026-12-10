# Export a user's rows as CSV

This Neon Function lets a signed-in user download their own rows as CSV. It checks a Managed Better Auth JWT and filters every query on that user's ID. Small exports come back in the response. The function writes large exports to a Neon Object Storage bucket and returns a link that expires after an hour. It uses [Hono](https://hono.dev), and a Hono middleware checks the token.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new export-csv
```

The CLI writes `functions/exportcsv/index.ts` and declares the function in `neon.ts`. It also installs the template's dependencies.

## Turn on Auth and add the bucket

`neon functions new` copies `auth: true` and the `exports` bucket from `functions/exportcsv/index.neon.ts` into `neon.ts`. `neon deploy` creates both.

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

If your table differs, change `TABLE`, `USER_COLUMN`, `KEY_COLUMN`, and `COLUMNS` at the top of `functions/exportcsv/index.ts`. `KEY_COLUMN` must be an integer column, because the function reads the table in pages ordered by it.

Deploy the function, the bucket, and Auth:

```bash
neon deploy --env .env.local
neon functions get exportcsv
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. `GET /` reports whether Auth is enabled. After `neon deploy` has turned on Auth, `neon dev` supplies the Auth variables from your branch.

The export route needs a token from a signed-in user. In your app, get the token from the user's session. To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a token:

```bash
source .env.local
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"export-test@example.com","password":"a-long-test-password","name":"Export Test"}'
ACCESS_TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)

curl -s -o orders.csv http://localhost:8787/export \
  -H "authorization: Bearer $ACCESS_TOKEN"
```

For the deployed function, use the URL from `neon functions get exportcsv`. The URL ends in `/`, so append `export` to it.

The response depends on how many rows the user has:

| Rows              | Response                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| 5,000 or fewer    | `200` with `text/csv`, sent as an attachment named `orders.csv`                                       |
| More than 5,000   | `200` with JSON that holds a `downloadUrl`, a `key`, the `rows` count, and `expiresIn` (3600 seconds) |
| More than 500,000 | `413`, because the function builds the whole file in memory                                           |

Each user can export 20 times a day in UTC. After that, `/export` returns `429`. To change the limit, edit `DAILY_EXPORTS_PER_USER` at the top of `functions/exportcsv/index.ts`.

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
| `503` | Managed Better Auth isn't set up, so run `neon deploy`. Or the query failed, for example because the table doesn't exist. The logs have the cause. |

## Deploy

```bash
neon deploy --env .env.local
neon functions get exportcsv
```

Each request appears in the logs as an `invoke begin` and `invoke end` pair:

```bash
neon logs query --source function --service-name neon-function/exportcsv
```

## Ways to adapt it

Give your agent one of these prompts:

- "Let users export only the orders from the last 90 days, with a `from` and `to` query parameter that default to the last 90 days."
- "Add a `GET /export.json` route that returns the same rows as JSON, and keep the same token check."
- "Include the user's `email` from `neon_auth.user` in the export, and leave out the `user_id` column."

## Notes

- A text value that starts with `=`, `+`, `-`, `@`, a tab, or a carriage return gets a leading apostrophe in the CSV, so spreadsheet programs show it as text. Integer columns aren't changed. Postgres `bigint` and `numeric` values arrive as text, so a negative value in those columns gets the apostrophe too.
- The function reads the count and every page in one repeatable-read transaction, so the file matches the `rows` count even while rows change.
- The function builds the whole CSV in memory before it returns or uploads it. It reads the table in pages of 1,000 rows, and `MAX_EXPORT_ROWS` caps the total. Keep the cap at a size the function can hold.
- Exported files stay in the `exports` bucket until the user's next export, which deletes their files whose links have expired. To remove files sooner, delete them on a schedule, or with `neon buckets object delete`.
- Anyone who has a download link can download the file until the link expires an hour later. Send the link only to the user who asked for it.
- Managed Better Auth tokens expire after 15 minutes, so have your app fetch a fresh token before it calls this route.
