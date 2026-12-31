# Call models from many providers with Hopscotch

This Neon Function calls [Hopscotch](https://hopscotchlabs.ai/), an OpenAI-compatible LLM router, at `https://api.hopscotchlabs.ai/v1`. One API key reaches models from many providers. Model ids are pinned as `provider/model`, such as `z-ai/glm-5.3`, `anthropic/claude-sonnet-5-5`, or `google-aistudio/gemini-4-neon`; a bare id such as `glm-5.3` is rejected.

<Operations>

| Route | Default | What it does |
| --- | --- | --- |
| `POST /chat` | yes | `{ messages, model?, temperature?, top_p?, max_tokens? }` runs a non-streaming chat completion. `model` defaults to `z-ai/glm-5.3`. |
| `POST /embeddings` | no | `{ input, model? }` returns one embedding vector per input string (up to 96). `model` defaults to `cohere/embed-english-v3.0`, which returns 1024 dimensions. |
| `GET /models` | yes | Lists the `provider/model` ids your key can call, from `/v1/models`, at zero token cost. It also checks that `HOPSCOTCH_API_KEY` works. |
| `GET /usage` | no | Shows the key's spend today, this week, and this month, and its limit if one is set, from `/v1/key/usage`. |

</Operations>

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new hopscotch
```

The CLI asks which routes to include, and `--all-operations` includes every route. It writes the modules and a router `index.ts` to `functions/hopscotch/`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure Hopscotch

Create an API key at [platform.hopscotchlabs.ai/keys](https://platform.hopscotchlabs.ai/keys).

Neon Function URLs are public, so every route also requires a bearer token you choose. Open `.env.local` in your editor and add both variables below the Neon values already there:

```bash
HOPSCOTCH_API_KEY=<your Hopscotch API key>
HOPSCOTCH_FUNCTION_TOKEN=<output of openssl rand -hex 32>
```

Export the token in your shell for the requests below:

```bash
export HOPSCOTCH_FUNCTION_TOKEN=<the same token>
```

<EnvironmentVariables>

- `HOPSCOTCH_API_KEY`: Your Hopscotch API key. Keep it server-side.
- `HOPSCOTCH_FUNCTION_TOKEN`: A random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Generate one with `openssl rand -hex 32`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Call the URL that `neon dev` prints, which defaults to `http://localhost:8787/`. Check your key and list the models it can call:

```bash
curl -s http://localhost:8787/models -H "authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN"
```

Run a chat completion on the default model, `z-ai/glm-5.3`:

```bash
curl -s http://localhost:8787/chat \
  -H "authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "messages": [
      { "role": "user", "content": "Write a Postgres query that counts orders per day for the last 7 days." }
    ],
    "max_tokens": 2048
  }'
```

The response has `content`, the model's `reasoning` when it returns any, `finish_reason`, token `usage`, and `served_by`, the model that answered. Reasoning models such as GLM-5.3 count their reasoning toward `max_tokens`, so a small limit can end the answer early with `finish_reason: "length"`.

Pass `model` to use another provider:

```bash
curl -s http://localhost:8787/chat \
  -H "authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "model": "google-aistudio/gemini-4-neon",
    "messages": [{ "role": "user", "content": "Explain Postgres row-level security in two sentences." }]
  }'
```

Create embeddings if you scaffolded `/embeddings`:

```bash
curl -s http://localhost:8787/embeddings \
  -H "authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{ "input": ["Neon branches are copy-on-write.", "Postgres supports pgvector."] }'
```

The response has `embeddings` (one array of numbers per input, in input order), `dimensions`, `model`, `served_by`, and `usage`. To store them in Postgres with [pgvector](https://neon.com/docs/extensions/pgvector), use a column whose size matches `dimensions`, such as `vector(1024)` for the default model. Other embedding models, such as `deepinfra/bge-m3`, are listed by `GET /models`.

Show the key's spend if you scaffolded `/usage`:

```bash
curl -s http://localhost:8787/usage -H "authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN"
```

## Deploy

```bash
neon deploy --env .env.local
neon functions get hopscotch
```

`neon functions get` prints the function's public URL. Call each route the same way as locally, with `Authorization: Bearer $HOPSCOTCH_FUNCTION_TOKEN`.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not valid JSON, fails schema validation, or names a model id that is not pinned as `provider/model`. |
| `401` | The `HOPSCOTCH_FUNCTION_TOKEN` bearer header is missing or wrong. |
| `404` | Hopscotch does not serve that `provider/model` on that route (`code: model_not_found`, or `model_not_available` for a chat model sent to `/embeddings`); `GET /models` lists the ids your key can call. Other Hopscotch 4xx errors are passed through with their message and code. |
| `405` | The HTTP method is not allowed for the route (`Allow` lists the expected method). |
| `413` | The request body exceeds 512 KiB. |
| `429` | Rate limit reached; `Retry-After` is forwarded when present. |
| `502` | Hopscotch rejected `HOPSCOTCH_API_KEY`, returned an unexpected payload, or could not be reached. |
| `503` | `HOPSCOTCH_API_KEY` is unset, or `HOPSCOTCH_FUNCTION_TOKEN` is unset or shorter than 32 characters. |

See [docs.hopscotchlabs.ai](https://docs.hopscotchlabs.ai/integrations/overview) for the API.
