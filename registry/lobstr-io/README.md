# lobstr.io web data

This Neon Function gets structured data from websites through [lobstr.io](https://www.lobstr.io/): places and reviews on Google Maps, hotels on Booking.com, homes on Airbnb and realtor.com, products, news, posts and profiles on X, the contacts on a company's website, and more. Each call answers one page of records as JSON, with the same fields every time, at the operation's fixed price in credits.

<Operations>

| Route | Default | What it does |
| --- | --- | --- |
| `POST /run-operation` | yes | `{ source, operation, options, fields?, limit? }` runs one operation and returns one page of records, with `cost`, `balance` and `next`. Send `next` as it is for the following page. |
| `POST /find-operations` | yes | `{ query, source? }` returns the operations that fit what you need, the best first, each with its price. |
| `POST /get-operation` | no | `{ operation }` as `source/resource/verb` returns the operation's options, the fields of its records, its errors and its price. |
| `POST /balance` | no | `{}` returns the credits the key's account can spend, and its plan. |

</Operations>

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new lobstr-io
```

The CLI asks which routes to include, and `--all-operations` includes every route. It writes the modules and a router `index.ts` to `functions/lobstrio/`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure lobstr.io

Copy your API key from [app.lobstr.io/dashboard/api](https://app.lobstr.io/dashboard/api). A new account starts on the Free plan, with 100 credits a month. Function URLs are public, so every route also requires a bearer token you choose. Add both to `.env.local` without replacing the Neon values already there:

```bash
echo "LOBSTR_API_KEY=..." >> .env.local
export LOBSTR_FUNCTION_TOKEN=$(openssl rand -hex 32)
echo "LOBSTR_FUNCTION_TOKEN=$LOBSTR_FUNCTION_TOKEN" >> .env.local
```

<EnvironmentVariables>

- `LOBSTR_API_KEY` is your lobstr.io API key. Each call spends the operation's credits, so keep it on the server.
- `LOBSTR_FUNCTION_TOKEN` is a random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Call the URL that `neon dev` prints, which defaults to `http://localhost:8787/`. To find the operation you need:

```bash
curl -s http://localhost:8787/find-operations \
  -H "authorization: Bearer $LOBSTR_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query":"bakeries in a city on google maps"}'
```

To run it, here a page of 20 places for 1 credit:

```bash
curl -s http://localhost:8787/run-operation \
  -H "authorization: Bearer $LOBSTR_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"source":"google_maps","operation":"places/search","options":{"query":"bakeries in Austin, TX"},"limit":5}'
```

The records are in `results`. When `has_more` is `true`, POST the answer's `next` to `/run-operation` as it is to get the following page; it is `null` after the last one. Each page is a call at the operation's price. Every operation and its options: [api.lobstr.io/v2/catalog.md](https://api.lobstr.io/v2/catalog.md).

## Deploy

```bash
neon deploy --env .env.local
neon functions get lobstrio
```

`neon functions get` prints the function's public URL. Call it the same way as locally, with the bearer token.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not JSON or fails validation. |
| `401` | The bearer token is missing or wrong, or the lobstr.io key is. |
| `402` | The lobstr.io account has fewer credits than the call costs. Nothing was charged. |
| `404` | No such operation: `/find-operations` lists them. |
| `405` | The method is not `POST`. |
| `422` | An option does not fit the operation's contract; `error.param` names it. |
| `429` | The account's plan runs fewer calls at a time; retry after `retry_after`. |
| `503` | `LOBSTR_API_KEY` or `LOBSTR_FUNCTION_TOKEN` is not set. |

lobstr.io's errors come back with their `code`, a `message` that says what to do, and `retryable`. A failed call costs nothing: [docs.lobstr.io/errors](https://docs.lobstr.io/errors).
