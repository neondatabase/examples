# Run zero-data-retention AI with Nodecode

This Neon Function calls [Nodecode](https://nodecode.ai/) over its OpenAI-compatible inference API (`https://api.nodecode.ai/v1`). Nodecode is operated by Foresight Labs in the Netherlands (EU) with memory-only zero data retention (ZDR) and serves `nodecode-cyber-v1` (1M context coding and security model), `nodecode-decide-v1` (fast classifier and router), and `nodecode-image-v1` (image generation).

<Operations>

| Route | Default | What it does |
| --- | --- | --- |
| `POST /chat` | yes | `{ messages, model?, temperature?, top_p?, max_tokens?, reasoning_effort? }` runs a non-streaming completion on `nodecode-cyber-v1` (default) or `nodecode-decide-v1`. |
| `POST /decide` | yes | `{ prompt, system?, choices?, max_tokens? }` runs a deterministic (`temperature: 0`) classification or routing decision on `nodecode-decide-v1`. With `choices`, `decision` is always one of the labels; labels cannot contain commas or line breaks. |
| `GET /models` | yes | Lists live Nodecode models, context limits, and pricing from `/v1/models` while validating `NODECODE_API_KEY` at zero token cost. |
| `POST /generate-image` | no | `{ prompt, size?, n?, response_format? }` generates an image with `nodecode-image-v1`. |

</Operations>

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new nodecode
```

The CLI asks which routes to include, and `--all-operations` includes every route. It writes the modules and a router `index.ts` to `functions/nodecode/`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure Nodecode

Create a pay-as-you-go API key at [nodecode.ai/dashboard](https://nodecode.ai/dashboard).

Neon Function URLs are public, so every route also requires a bearer token you choose. Open `.env.local` in your editor and add both variables below the Neon values already there:

```bash
NODECODE_API_KEY=<your Nodecode API key>
NODECODE_FUNCTION_TOKEN=<output of openssl rand -hex 32>
```

Export the token in your shell for the requests below:

```bash
export NODECODE_FUNCTION_TOKEN=<the same token>
```

<EnvironmentVariables>

- `NODECODE_API_KEY`: Your Nodecode API key. Keep it server-side.
- `NODECODE_FUNCTION_TOKEN`: A random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Generate one with `openssl rand -hex 32`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Call the URL that `neon dev` prints, which defaults to `http://localhost:8787/`. Verify your key and inspect live model pricing:

```bash
curl -s http://localhost:8787/models -H "authorization: Bearer $NODECODE_FUNCTION_TOKEN"
```

Run a chat completion on `nodecode-cyber-v1`:

```bash
curl -s http://localhost:8787/chat \
  -H "authorization: Bearer $NODECODE_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "messages": [
      { "role": "user", "content": "Review this SQL query for injection risks: SELECT * FROM users WHERE id = $1" }
    ],
    "max_tokens": 512
  }'
```

Classify or route an input with `nodecode-decide-v1`:

```bash
curl -s http://localhost:8787/decide \
  -H "authorization: Bearer $NODECODE_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "prompt": "User reports HTTP 500 when uploading a CSV invoice.",
    "choices": ["bug", "billing", "feature"]
  }'
```

Generate an image if you scaffolded `/generate-image`:

```bash
curl -s http://localhost:8787/generate-image \
  -H "authorization: Bearer $NODECODE_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "prompt": "Minimal white architectural diagram of a serverless database",
    "size": "1024x1024",
    "response_format": "b64_json"
  }'
```

## Deploy

```bash
neon deploy --env .env.local
neon functions get nodecode
```

`neon functions get` prints the function's public URL. Call each route the same way as locally, with `Authorization: Bearer $NODECODE_FUNCTION_TOKEN`.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not valid JSON or fails schema validation. |
| `401` | The `NODECODE_FUNCTION_TOKEN` bearer header is missing or wrong. |
| `402` | Your Nodecode balance is empty. Top it up at [nodecode.ai/dashboard](https://nodecode.ai/dashboard). |
| `405` | The HTTP method is not allowed for the route (`Allow` lists the expected method). |
| `413` | The request body exceeds the route's size limit. |
| `429` | Rate limit reached; `Retry-After` is forwarded when present. |
| `502` | Nodecode rejected `NODECODE_API_KEY`, returned an unexpected payload or a `/decide` label outside `choices`, or could not be reached. |
| `503` | `NODECODE_API_KEY` is unset, or `NODECODE_FUNCTION_TOKEN` is unset or shorter than 32 characters. |

See [nodecode.ai/docs/cyber](https://nodecode.ai/docs/cyber) for API details and [nodecode.ai/zero-data-retention](https://nodecode.ai/zero-data-retention) for the memory-only retention architecture.
