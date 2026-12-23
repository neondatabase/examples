# Fact-checking agent with Google ADK for Python

This Python Neon Function runs an agent built with the [Google Agent Development Kit (ADK) for Python](https://google.github.io/adk-docs/) to fact-check claims using Google Search. It returns a verdict, a supporting explanation, and the sources used to reach its conclusion. All model calls are routed through [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview). The gateway passes the `google_search` tool through to Gemini, so the agent grounds its answers in Google Search results. It's the Python version of the [`google-adk`](../google-adk) template, served by [FastAPI](https://fastapi.tiangolo.com/).

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new google-adk-python --slug factcheck
```

The CLI writes `functions/factcheck/pyproject.toml` and `functions/factcheck/main.py`, locks the project's dependencies with `uv lock`, declares the function in `neon.ts` with `runtime: "python314"`, and adds `FACT_CHECK_FUNCTION_TOKEN` to `.env.example`.

A Python template can't turn on services for you yet, so enable AI Gateway for the project yourself:

```bash
neon config add ai-gateway
```

This sets `aiGateway: true` in `neon.ts`.

AI Gateway requires prepaid credits (available on any Neon plan, including the Free plan) and a project in a supported region. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started).

## Set the function token

Neon Function URLs are public, and every request spends AI Gateway credits. The function requires a bearer token that you choose. Create one and add it to `.env.local`, which `neon link` created:

```bash
export FACT_CHECK_FUNCTION_TOKEN=$(openssl rand -hex 32)
echo "FACT_CHECK_FUNCTION_TOKEN=$FACT_CHECK_FUNCTION_TOKEN" >> .env.local
```

<EnvironmentVariables>

- `FACT_CHECK_FUNCTION_TOKEN` is a random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Neon Function URLs are public, so the function requires it.

</EnvironmentVariables>

## Deploy

`neon.ts` requires `FACT_CHECK_FUNCTION_TOKEN`, so pass the file that holds it. The deploy also provisions the gateway and pulls `NEON_AI_GATEWAY_BASE_URL` and `NEON_AI_GATEWAY_TOKEN` into `.env.local`:

```bash
neon deploy --env .env.local
```

`neon functions get factcheck` prints the deployed function's public URL. Right after the first deploy, a request can still reach the deployment from before AI Gateway was on and return `503`. Wait a minute and try again. Call it:

```bash
curl -X POST "<function-url>" \
  -H "Authorization: Bearer $FACT_CHECK_FUNCTION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"claim":"The Eiffel Tower is 330 meters tall."}'
```

> Replace `<function-url>` with the URL from `neon functions get factcheck`.

Example response:

```json
{
  "reply": "TRUE\n\nAs of March 15, 2022, the Eiffel Tower is 330 meters (1,083 feet) tall, including the digital radio antenna added at the summit that day. The iron structure itself is about 300 meters.",
  "verdict": "TRUE",
  "queries": [
    "current height of Eiffel Tower",
    "Eiffel Tower height 330 meters"
  ],
  "sources": [
    {
      "uri": "https://vertexaisearch.cloud.google.com/grounding-api-redirect/...",
      "title": "eiffeltowertravel.com"
    }
  ],
  "searchEntryPoint": {
    "renderedContent": "<div class=\"container\">…</div>"
  },
  "model": "gemini-3-flash"
}
```

`verdict` is present when the first line of `reply` is one of the four verdicts. `searchEntryPoint` is present when Google returns Search suggestions. Both fields are omitted otherwise.

## Request format

Send `POST /` with the bearer token and a JSON body holding one `claim` string of 1-2000 characters:

```json
{ "claim": "The Eiffel Tower is 330 meters tall." }
```

| Status | Meaning |
| --- | --- |
| `400` | The body is not JSON, or `claim` is missing, empty, or longer than 2000 characters. |
| `401` | The bearer token is missing or wrong. |
| `404` | The path is not `/`. |
| `405` | The method is not `POST`. |
| `429` | AI Gateway rate limit or credit limit reached. The prepaid balance can also block requests when it drops below $2. |
| `502` | The model request failed, the agent returned no answer, or AI Gateway rejected the credentials. |
| `503` | `FACT_CHECK_FUNCTION_TOKEN` is unset or shorter than 32 characters, or AI Gateway is not enabled. |

The reply is plain text, so the first line is the agent's verdict and the rest is its explanation. Use `verdict` when it is set; otherwise read the first line of `reply`. Show `sources` as citations. The model decides whether to search. A claim it answers from memory comes back with an empty `sources` list.

`sources[].title` is the page or site name (often just the domain), so use it for display. `sources[].uri` is a Google redirect URL, not the site's address; follow it server-side if you need the real link.

When `searchEntryPoint` is present, it holds the HTML/CSS for Google Search suggestions.

## How it works

`main.py` checks the bearer token, then defines an `LlmAgent` with the built-in `google_search` tool and runs it with `InMemoryRunner`. Each request gets its own session, which the function deletes when the request ends. Search runs inside the model call on Google's side, and the agent's grounding metadata comes back with the search queries, source chunks, and Search suggestions Google returned.

ADK's `Gemini` model accepts a `google-genai` client, so `main.py` builds one that points at `${NEON_AI_GATEWAY_BASE_URL}/gemini` with API version `v1beta` and sends the gateway token as `Authorization: Bearer`. That is the same Gemini endpoint the [`google-genai` SDK uses through the gateway](https://neon.com/docs/ai-gateway/gemini).

## Customize

- **Model.** `MODEL` in `main.py` is `gemini-3-flash`. Any Gemini model on the [AI Gateway catalog](https://neon.com/docs/ai-gateway/overview#available-models) that supports search grounding works.
- **Prompt.** `INSTRUCTION` sets the verdict format. Change it to ask for the fields or tone your app needs.
- **More tools.** Add tools to the agent's `tools` list next to `google_search`. Check the [ADK tools docs](https://google.github.io/adk-docs/tools/) for which tools a built-in tool can be combined with.
- **Structured verdicts.** For a typed response, give the agent an `output_schema` (a Pydantic model) and parse `reply` as JSON. ADK implements this with a `set_model_response` tool, so check that your model still returns grounding metadata in this mode; if it doesn't, `sources` stays empty.
- **Sessions.** The function deletes each session after its request. For multi-turn conversations, use `Runner` with ADK's `DatabaseSessionService` pointed at `DATABASE_URL`. It needs the `db` extra: `uv add "google-adk[db]==2.17.1"` and a Postgres driver.

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/factcheck`, with the gateway credentials and token from `.env.local`:

```bash
cd functions/factcheck
uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload
```

Then send the same request to `http://127.0.0.1:8000/`.
