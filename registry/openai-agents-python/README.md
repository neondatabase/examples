# OpenAI Agents SDK starter for Python

This template is an [OpenAI Agents SDK for Python](https://openai.github.io/openai-agents-python/) starter that runs on Neon Functions and [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview). AI Gateway is OpenAI-compatible, so the template uses the branch's gateway credentials instead of an OpenAI API key. It's the Python version of the [`openai-agents`](../openai-agents) template, with all three routes in one [FastAPI](https://fastapi.tiangolo.com/) app.

| Route | What it does |
| --- | --- |
| `POST /chat` | Streams a reply from an agent with a `roll_dice` tool as plain text. |
| `POST /triage` | Hands a support request to a billing or technical agent and reports which one answered. |
| `POST /extract` | Returns typed JSON from an agent with a Pydantic `output_type`. |

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new openai-agents-python --slug openaiagents
```

The CLI writes `functions/openaiagents/pyproject.toml` and `functions/openaiagents/main.py`, locks the project's dependencies with `uv lock`, and declares the function in `neon.ts` with `runtime: "python314"`.

A Python template can't turn on services for you yet, so enable AI Gateway on the linked branch yourself:

```bash
neon config add ai-gateway
```

This sets `aiGateway: true` in `neon.ts`. AI Gateway requires prepaid credits and a project in a supported region. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started) and [prepaid credits](https://neon.com/docs/ai-gateway/prepaid-credits).

## Deploy

Deploy so Neon provisions the gateway and pulls `NEON_AI_GATEWAY_BASE_URL` and `NEON_AI_GATEWAY_TOKEN` into `.env.local`:

```bash
neon deploy --env .env.local
neon functions get openaiagents
```

`neon functions get` prints the function's public URL. The examples below use `$URL` for that URL without the trailing slash. Right after the first deploy, a request can still reach the deployment from before AI Gateway was on and return `503`. Wait a minute and try again.

### Chat

```bash
curl -N -X POST "$URL/chat" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Roll 3 dice and tell me the total."}]}'
```

The response is a plain-text stream, such as `Rolled 3 dice: 2, 2, 6. Total: 10.` Send earlier turns with the `assistant` role and instructions with the `system` role to continue a conversation.

### Triage

```bash
curl -X POST "$URL/triage" \
  -H "Content-Type: application/json" \
  -d '{"message":"I was charged twice for my subscription."}'
```

The response looks like this:

```json
{
  "agent": "billing",
  "reply": "I can help with that. Please send the charge dates, the amounts, ..."
}
```

### Extract

```bash
curl -X POST "$URL/extract" \
  -H "Content-Type: application/json" \
  -d '{"text":"Ada Lovelace has user ID 12345, and signed up with ada@example.com. She has been a member since 2026-01-04."}'
```

The response looks like this:

```json
{
  "data": {
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "joinedAt": "2026-01-04"
  },
  "model": "gpt-5-4-mini"
}
```

Change the `Contact` model in `main.py` to extract the fields your app needs.

## Authentication

Function URLs are public, and this template doesn't add authentication, so anyone with the URL can call these routes and spend AI Gateway credits. Before you expose the function, check a bearer token in each route or use [Managed Better Auth](https://neon.com/docs/auth/overview).

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not JSON or fails validation. |
| `404` | The path does not match a route. |
| `405` | The method is not `POST`. |
| `502` | The model request failed. |
| `503` | AI Gateway is not enabled. |

`/chat` returns `200` as soon as the stream starts. A model error after that truncates the stream, and the function logs the error.

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/openaiagents`, with the gateway credentials from `.env.local`:

```bash
cd functions/openaiagents
uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload
```

Then send the same requests to `http://127.0.0.1:8000`.

## Customize

- **Model.** `MODEL` in `main.py` is `gpt-5-4-mini`. You can use any tool-calling model from the [AI Gateway catalog](https://neon.com/docs/ai-gateway/overview#available-models).
- **Chat tool.** Edit `roll_dice`, or replace it with a `@function_tool` that reads your own data.
- **Triage agents.** Edit the instructions and `handoffs` on `triage_agent`.
- **Structured output.** Edit the `Contact` model. The agent passes it as `output_type`, so the SDK validates the final output before it reaches your code.
- **Responses API.** `run_config()` uses `OpenAIChatCompletionsModel`, which keeps every route on Chat Completions and works with the whole catalog. For Responses-only features, see [OpenAI Responses on AI Gateway](https://neon.com/docs/ai-gateway/openai-responses). Point the client at `/openai/v1`, use `OpenAIResponsesModel`, and check that your model supports the Responses API.
