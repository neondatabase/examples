# Export a user's rows as CSV

This Neon Function lets a signed-in user download their own rows as CSV. It checks a Managed Better Auth JWT, filters every query on that user's id, and returns the file. Small exports come back in the response. Large exports are written to a Neon Object Storage bucket, and the response is a link that expires after an hour. It's built on [Hono](https://hono.dev), with the token check in a Hono middleware.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new export-csv
```

The CLI writes `functions/exportcsv/index.ts`, declares the function in `neon.ts`, adds Auth and the bucket from `functions/exportcsv/index.neon.ts`, and installs the template's dependencies.

## Turn on Auth and add the bucket

`neon functions new` turns on Managed Better Auth and adds the `exports` bucket to `neon.ts`, from `functions/exportcsv/index.neon.ts`. Deploy creates both.

Neon injects `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL` into the function when Auth is on. The function reads them to check tokens, so you do not set them yourself.

Create the table the template reads, for example with `psql` and the `DATABASE_URL` in `.env.local`. `user_id` holds the Neon Auth user id, which is the `sub` claim in the token. Until the table exists, `/export` returns `503`:

```sql
create table orders (
  id bigserial primary key,
  user_id text not null,
  created_at timestamptz not null default now(),
  status text not null,
  total_cents integer not null
);
```

If your table differs, change `TABLE`, `USER_COLUMN`, `KEY_COLUMN`, and `COLUMNS` at the top of `functions/exportcsv/index.ts`. `KEY_COLUMN` must be an integer column, because the template pages through the table with it.

Deploy the function, the bucket, and Auth:

```bash
neon deploy --env .env.local
neon functions get exportcsv
```

## Run locally

```bash
neon dev
```

`neon dev` serves the function at `http://localhost:8787/`. `GET /` reports whether Auth is enabled. The export route needs a token from a signed-in user. In your app, get it from the user's session. To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a token:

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

For the deployed function, use the URL from `neon functions get exportcsv`. It already ends in `/`, so add `export` to it.

Locally, the function reads the Auth variables from `.env.local`, so run `neon env pull` after you enable Auth. Without a token, `GET /export` returns `401`.

The response depends on how many rows the user has:

| Rows              | Response                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| 5,000 or fewer    | `200` with `text/csv`, sent as an attachment named `orders.csv`                                       |
| More than 5,000   | `200` with JSON that holds a `downloadUrl`, a `key`, the `rows` count, and `expiresIn` (3600 seconds) |
| More than 500,000 | `413`, so one request cannot build an export that is too large to hold in memory                      |

Each user can export 20 times a day (UTC). After that, `/export` returns `429`. Change `DAILY_EXPORTS_PER_USER` at the top of the module.

Download the file from the link like this:

```bash
curl -s -o orders.csv "<downloadUrl>"
```

## Routes

| Method | Path      | Auth                                  | Purpose                                                                          |
| ------ | --------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| `GET`  | `/export` | Bearer token from Managed Better Auth | The signed-in user's rows as CSV, or a link to the file when there are many rows |
| `GET`  | `/`       | None                                  | The table, the columns, and whether Auth is enabled                              |

A token that is missing, malformed, or expired returns `401`. A user never sees another user's rows, because every query filters on the `sub` claim from the verified token.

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

- Values that start with `=`, `+`, `-`, `@`, a tab, or a carriage return get a leading apostrophe in the CSV, so spreadsheet programs show them as text. Numbers are not changed.
- Both paths build the whole CSV in memory before they return or upload it. The large path reads the table in pages of 1,000 rows, and `MAX_EXPORT_ROWS` caps the total, so keep that at a size the function can hold.
- Exported files stay in the `exports` bucket until the user's next export, which deletes their files whose links have expired. To remove files sooner, delete them on a schedule, or with `neon buckets object delete`.
- A download link is a bearer credential for one hour. Anyone who has the link can download the file until it expires, so send it only to the user who asked for it.
- Managed Better Auth tokens expire after 15 minutes. Your app should fetch a fresh token before it calls this route.
