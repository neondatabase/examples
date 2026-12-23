# Get a web page as Markdown with FastAPI

This Python Neon Function fetches a web page, finds the article in it, and returns the title, main image, and body as Markdown. It drops navigation, ads, and footers. It can also save the result to Postgres so your app can read it later. `/scrape` and `/pages` require a [Managed Better Auth](https://neon.com/docs/auth/overview) JWT, because the function fetches any public URL it's given. It's the Python version of the [`scrape-web-page`](../scrape-web-page) template, built with [FastAPI](https://fastapi.tiangolo.com/), [aiohttp](https://docs.aiohttp.org/), [readability-lxml](https://github.com/buriy/python-readability), and [markdownify](https://github.com/matthewwithanm/python-markdownify).

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new scrape-web-page-python --slug scrapewebpage
```

The CLI writes `functions/scrapewebpage/pyproject.toml` and `functions/scrapewebpage/main.py`, locks the project's dependencies with `uv lock`, and declares the function in `neon.ts` with `runtime: "python314"`.

A Python template can't turn on services for you yet, so turn on Managed Better Auth yourself:

```bash
neon config add auth
```

Deploy so Neon turns on Auth and pulls `DATABASE_URL`, `NEON_AUTH_BASE_URL`, and `NEON_AUTH_JWKS_URL` into `.env.local`:

```bash
neon deploy
neon functions get scrapewebpage
```

The function creates its `scraped_pages` and `scrape_usage` tables on the first request that needs them.

## Call it

`neon functions get` prints the function's public URL. The examples below use `$URL` for that URL without the trailing slash, and `$TOKEN` for a Managed Better Auth JWT. Right after the first deploy, a request can still reach the deployment from before Auth was on and return `401` for a valid token. Wait a minute and try again.

In your app, get the JWT from the signed-in user's session, as described in the [authentication guide](https://neon.com/docs/compute/functions/authentication). To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a JWT. `NEON_AUTH_BASE_URL` is in `.env.local`:

```bash
URL=<function-url-without-trailing-slash>
source .env.local
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"scrape-test@example.com","password":"a-long-test-password","name":"Scrape Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
```

The JWT lasts 15 minutes. Run the last command again to get a new one.

Get the main content of an article:

```bash
curl -s -X POST "$URL/scrape" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url": "https://en.wikipedia.org/wiki/Serverless_computing"}'
```

The response looks like this, with the body shortened:

```json
{
  "url": "https://en.wikipedia.org/wiki/Serverless_computing",
  "finalUrl": "https://en.wikipedia.org/wiki/Serverless_computing",
  "title": "Serverless computing",
  "byline": null,
  "excerpt": null,
  "image": null,
  "markdown": "**Serverless computing** is \"a cloud service category ...\n\n..."
}
```

Add `"save": true` to the body to store the page in Postgres. The response then includes a `savedId`, and `GET /pages` lists your 20 most recent saved pages:

```bash
curl -s "$URL/pages" -H "authorization: Bearer $TOKEN"
```

## Routes

| Method | Route | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/` | None | The function name and route list. No sign-in needed. |
| `POST` | `/scrape` | `{ "url": string, "save"?: boolean }` | The page's title, byline, excerpt, main image, and Markdown body, plus `savedId` when `save` is `true`. |
| `GET` | `/pages` | None | Your 20 most recently saved pages, without their Markdown. |

Send the body as `application/json`, up to 128 KB. Other content types get a `400`.

The response's `url` is the URL you sent, and `finalUrl` is where the page was after any redirects.

## How it works

The function fetches the page with aiohttp, with a 10-second limit, and follows up to five redirects. It checks the address of every hop twice. The first check runs before the request. The second runs in a custom aiohttp resolver when the connection opens, against the exact addresses DNS returned for that connection. A URL, a redirect, or a DNS answer that changes in between therefore can't reach loopback, private network, link-local, or cloud metadata addresses. The check also covers IPv6 forms that carry an IPv4 address, such as NAT64 and 6to4. The function accepts only `http` and `https` URLs without credentials, on ports 80 and 443.

It reads up to 2 MB of HTML and decodes it with the charset from the page's `content-type`, or UTF-8 when there is none. It then extracts the article with [readability-lxml](https://github.com/buriy/python-readability), a Python port of Arc90's Readability, the algorithm behind reader views. The function makes the article's links and images absolute and removes links other than `http`, `https`, and `mailto`. [markdownify](https://github.com/matthewwithanm/python-markdownify) converts the result to Markdown. The main image is the page's `og:image`, resolved against the final URL. It's `null` unless it's an `http` or `https` URL. `byline` comes from the page's `author` or `article:author` meta tag, and `excerpt` from its `description` or `og:description` meta tag. Each is `null` when the page has no such tag.

Readability can fall back to most of the page when it can't find an article. The function treats a result with fewer than 200 characters of text as no article, and returns `422` for it. Pages that are mostly short, such as landing pages, can hit this limit.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not a JSON object, `url` is missing or invalid, `save` is not a boolean, the host doesn't resolve, or the URL points at a private or local address or a port other than 80 or 443. |
| `401` | The request has no valid Managed Better Auth JWT. |
| `404` | The path does not match a route. |
| `405` | The method is not allowed for that path. |
| `409` | The caller already has 500 saved pages, and `save` is `true`. |
| `413` | The body is larger than 128 KB. |
| `422` | The URL is not an HTML page, or the page has no readable article. |
| `429` | The caller has made 100 scrapes this UTC day. `Retry-After` gives the seconds until midnight UTC. |
| `502` | The page returned an error status, took longer than 10 seconds, was larger than 2 MB, redirected too many times or to an invalid URL, or could not be reached. |
| `503` | The database query failed, or another unexpected error occurred. The details are in the function logs. |

## Notes

- **JavaScript-rendered pages.** The function reads the HTML the server sends. A page that builds its content in the browser can come back empty or as a `422`.
- **Limits.** Each user can scrape 100 pages per UTC day and save 500. The function counts both in Postgres. A scrape counts once the body is valid and before the function fetches the page, so a scrape that fails still counts. Change `DAILY_SCRAPES_PER_USER` and `MAX_SAVED_PAGES_PER_USER` at the top of `main.py`.
- **Who can call it.** Sign-up is open by default and doesn't require a verified email, so anyone can create an account and call `/scrape`. To limit that, require verification with `neon neon-auth config email-password update --require-email-verification`. If you invite users instead, turn off public sign-up with `--disable-sign-up`.
- **User-Agent.** Some sites, such as Wikipedia, reject crawlers whose User-Agent has no contact URL. Set `USER_AGENT` at the top of `main.py` to name your app and its URL.
- **Respect the site.** Each request fetches one page. Check the site's terms and `robots.txt` before you call the route in a loop.
- **Untrusted content.** The Markdown is the page's own text. If you pass it to an AI model, treat it as untrusted input, because a page can contain instructions aimed at the model.

## Ways to adapt it

Give your agent one of these prompts in the project that scaffolded this function:

- "Add a `summary` field to the `/scrape` response that holds the first 300 characters of the Markdown, and return it on `/pages` too."
- "Save each page's full HTML in Object Storage and store only the object key in `scraped_pages`."
- "Add a `GET /pages/{id}` route that returns one saved page with its Markdown."

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/scrapewebpage`, with the branch's variables from `.env.local`:

```bash
cd functions/scrapewebpage
uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload
```

Then send the same requests to `http://127.0.0.1:8000`.
