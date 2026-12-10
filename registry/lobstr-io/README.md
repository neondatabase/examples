# lobstr.io web data

This Neon Function gets structured data from websites through [lobstr.io](https://www.lobstr.io/). It covers places and reviews on Google Maps, hotels on Booking.com, homes on Airbnb and realtor.com, products, news, posts and profiles on X, the contacts on a company's website, and more. Each call returns one page of records as JSON. The records of one operation always have the same fields, and each call costs the operation's fixed price in credits.

<Operations>

| Route | Recommended | What it does |
| --- | --- | --- |
| `POST /run-operation` | yes | Takes `{ source, operation, options, fields?, limit? }`, runs one operation, and returns one page of records with `cost`, `balance`, and `next`. Send `next` as it is to get the following page. |
| `POST /find-operations` | yes | Takes `{ query, source? }` and returns the operations that fit what you need, the best first, each with its price. |
| `POST /get-operation` | no | Takes `{ operation }` as `source/resource/verb` and returns the operation's options, the fields of its records, its errors, and its price. |
| `POST /balance` | no | Takes `{}` and returns the credits the key's account can spend, and its plan. |

</Operations>

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new lobstr-io
```

The CLI asks which routes to include. Pass `--all-operations` to include every route. It writes the modules and a router `index.ts` to `functions/lobstrio/`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure lobstr.io

Copy your API key from [app.lobstr.io/dashboard/api](https://app.lobstr.io/dashboard/api). A new account starts on the Free plan, with 100 credits a month. Function URLs are public, so every route also requires a bearer token you choose. Add both to `.env.local`, after the Neon values `neon link` wrote there:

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

Call the URL that `neon dev` prints. The default is `http://localhost:8787/`. Find the operation you need:

```bash
curl -s http://localhost:8787/find-operations \
  -H "authorization: Bearer $LOBSTR_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query":"bakeries in a city on google maps"}'
```

Then run it. This call returns 5 places for 1 credit:

```bash
curl -s http://localhost:8787/run-operation \
  -H "authorization: Bearer $LOBSTR_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"source":"google_maps","operation":"places/search","options":{"query":"bakeries in Austin, TX"},"limit":5}'
```

The records are in `results`. When `has_more` is `true`, POST the answer's `next` to `/run-operation` as it is to get the following page. After the last page, `next` is `null`. Each page is a separate call at the operation's price. The [lobstr.io catalog](https://api.lobstr.io/v2/catalog.md) lists every operation and its options.

To retry a call without paying twice, send the same `Idempotency-Key` header. lobstr.io returns the first answer and charges it once.

## Deploy

```bash
neon deploy --env .env.local
neon functions get lobstrio
```

`neon functions get` prints the function's public URL. Call it the same way as locally, with the bearer token. The printed URL ends in `/`, so drop that slash before you add a route. The router doesn't match `//find-operations`:

```bash
FUNCTION_URL=https://<function-host>
curl -s "$FUNCTION_URL/find-operations" \
  -H "authorization: Bearer $LOBSTR_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query":"hotels in Lisbon on booking.com"}'
```

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body isn't JSON or fails validation. |
| `401` | The bearer token is missing or wrong. |
| `402` | The lobstr.io account has fewer credits than the call costs. Nothing was charged. |
| `404` | lobstr.io has no such operation. `/find-operations` lists them. A path that isn't a route also returns `404`, with the list of routes. |
| `405` | The method isn't `POST`. |
| `422` | An option doesn't fit the operation's contract. `error.param` names it. |
| `429` | The account's plan runs fewer calls at a time. Retry after the number of seconds in `error.retry_after` and the `Retry-After` header. |
| `502` | lobstr.io rejected `LOBSTR_API_KEY`, or lobstr.io didn't answer. |
| `503` | `LOBSTR_API_KEY` isn't set, or `LOBSTR_FUNCTION_TOKEN` isn't set or is shorter than 32 characters. |

lobstr.io's errors come back with their `code`, a `message` that says what to do, and `retryable`. A failed call costs nothing. See [docs.lobstr.io/errors](https://docs.lobstr.io/errors).
