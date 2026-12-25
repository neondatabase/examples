# Gainflow web and brand data

This Neon Function reads web pages and PDFs as Markdown and looks up a company's brand from its domain through [Gainflow](https://gainflow.ai/).

<Operations>

| Route | Recommended | What it does |
| --- | --- | --- |
| `POST /web-scrape` | yes | Takes `{ url, maxAgeSec? }` and returns the page or PDF as Markdown, with its title. Pages that need JavaScript are rendered first. |
| `POST /brand-lookup` | yes | Takes `{ domain }` and returns the company's name, logos, colors, fonts, and social links. |

</Operations>

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new gainflow
```

The CLI asks which routes to include. It writes the modules and a router `index.ts` to `functions/gainflow/`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure Gainflow

Create an API key at [app.gainflow.ai/api-keys](https://app.gainflow.ai/api-keys). A new account gets 1,000 free credits a month. Function URLs are public, so every route also requires a bearer token you choose. Add both to `.env.local`, after the Neon values `neon link` wrote there:

```bash
echo "GAINFLOW_API_KEY=..." >> .env.local
export GAINFLOW_FUNCTION_TOKEN=$(openssl rand -hex 32)
echo "GAINFLOW_FUNCTION_TOKEN=$GAINFLOW_FUNCTION_TOKEN" >> .env.local
```

<EnvironmentVariables>

- `GAINFLOW_API_KEY` is your Gainflow API key. Each call spends the account's credits, so keep it on the server.
- `GAINFLOW_FUNCTION_TOKEN` is a random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Call the URL that `neon dev` prints. The default is `http://localhost:8787/`. To read a page as Markdown:

```bash
curl -s http://localhost:8787/web-scrape \
  -H "authorization: Bearer $GAINFLOW_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url":"https://neon.com/docs/introduction"}'
```

The answer is `{ url, title, markdown, isTruncated, fetchedAt, request_id }`. `url` is the address after redirects, and `isTruncated` is `true` when the page was longer than about 20,000 tokens. The page can come from a copy up to 24 hours old. Send `"maxAgeSec": 0` to read it now.

To look up a brand:

```bash
curl -s http://localhost:8787/brand-lookup \
  -H "authorization: Bearer $GAINFLOW_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"domain":"neon.com"}'
```

The answer has `name`, `description`, `logos`, `colors`, `fonts`, `styleguide`, `social_links`, and more. If you show logos from `img.gainflow.ai` on Gainflow's free plan, [add a visible link to Gainflow](https://docs.gainflow.ai/features/logo-attribution).

A page costs 1 credit, or 2 when it needs a full browser session. A brand lookup costs 5. See [what each request costs](https://docs.gainflow.ai/credits).

## Deploy

```bash
neon deploy --env .env.local
neon functions get gainflow
```

`neon functions get` prints the function's public URL. Call it the same way as locally, with the bearer token. The printed URL ends in `/`, so drop that slash before you add a route:

```bash
FUNCTION_URL=https://<function-host>
curl -s "$FUNCTION_URL/brand-lookup" \
  -H "authorization: Bearer $GAINFLOW_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"domain":"neon.com"}'
```

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body isn't a JSON object or fails validation. |
| `401` | The bearer token is missing or wrong. |
| `402` | The Gainflow account is out of credits. |
| `404` | The path isn't a route. The answer lists the routes. |
| `405` | The method isn't `POST`. |
| `422` | Gainflow could not read or render the site. |
| `429` | The account reached its rate limit. When Gainflow says how long to wait, the answer has `retry_after` in seconds and a `Retry-After` header. |
| `502` | Gainflow rejected `GAINFLOW_API_KEY`, the page has no readable content (`outcome` says why), or Gainflow didn't answer. |
| `503` | `GAINFLOW_API_KEY` isn't set, or `GAINFLOW_FUNCTION_TOKEN` isn't set or is shorter than 32 characters. |

Gainflow's other errors come back with their status, `code`, and `request_id`. See [the list of error codes](https://docs.gainflow.ai/errors).
