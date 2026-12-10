# Rewrite, proofread, and translate text with AI

This Neon Function gives your editor buttons for rewriting, proofreading, shortening, simplifying, translating, and summarizing text. Each button calls one route. The route sends its prompt through [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview) and streams the result back as plain text. Every action route requires a [Managed Better Auth](https://neon.com/docs/auth/overview) JWT, and each user has a daily request limit. That caps your AI Gateway spend per account, even with open sign-up. It uses [Hono](https://hono.dev), zod, and the [AI SDK](https://ai-sdk.dev) with `@neon/ai-sdk-provider`.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new improve-text
```

The CLI writes `functions/improvetext/index.ts` and declares the function in `neon.ts`. It also sets `auth: true` and `aiGateway: true` in `neon.ts`, which turn on Managed Better Auth and AI Gateway. AI Gateway requires prepaid credits and a project in a supported region. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started) and [prepaid credits](https://neon.com/docs/ai-gateway/prepaid-credits).

Deploy once so Neon provisions the gateway and injects `NEON_AI_GATEWAY_BASE_URL`, `NEON_AI_GATEWAY_TOKEN`, `NEON_AUTH_BASE_URL`, and `NEON_AUTH_JWKS_URL`:

```bash
neon deploy
```

## Run locally

```bash
neon dev
```

`neon dev` prints the URL to call, which defaults to `http://localhost:8787/`. The examples below use `$URL` for that URL without the trailing slash, and `$TOKEN` for a Managed Better Auth JWT.

In your app, get the JWT from the signed-in user's session, as described in the [Managed Better Auth JWT guide](https://neon.com/docs/compute/functions/authentication). To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a JWT. `NEON_AUTH_BASE_URL` is in `.env.local`:

```bash
URL=http://localhost:8787
source .env.local
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"text-test@example.com","password":"a-long-test-password","name":"Text Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
```

The JWT lasts 15 minutes. Run the last command again to get a new one.

Rewrite a paragraph in a friendlier tone:

```bash
curl -N -X POST "$URL/rewrite" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "text": "Your order has shipped. Expect it within 3 to 5 business days. Contact us if it does not arrive.",
    "tone": "friendly"
  }'
```

The response streams as plain text, so use `curl -N` to see the output as it arrives. The wording changes from run to run. A reply looks something like this:

```text
Great news, your order has shipped! You should receive it in 3-5 business days. If it doesn't arrive within that time, please contact us and we'll help.
```

## Routes

<Operations>

| Method | Route | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/` | None | The model, tone options, and route list. No sign-in needed. |
| `POST` | `/rewrite` | `{ "text": string, "tone"?: string }` | The text rewritten in the tone. Defaults to `neutral`. |
| `POST` | `/proofread` | `{ "text": string }` | The text with spelling, grammar, and punctuation fixed. |
| `POST` | `/shorten` | `{ "text": string }` | A shorter version that keeps the key points. |
| `POST` | `/simplify` | `{ "text": string }` | The text in plain language. |
| `POST` | `/translate` | `{ "text": string, "language": string }` | The text translated into the language, such as `Spanish`. |
| `POST` | `/summarize` | `{ "text": string }` | A short summary. |

</Operations>

`tone` accepts `neutral`, `formal`, `friendly`, `confident`, or `casual`. `text` is limited to 20,000 characters. `language` is a language name of up to 40 characters, using letters, spaces, hyphens, apostrophes, and parentheses.

## Limits

Each user can make 50 action requests per UTC day. The function counts them in an `ai_usage` table in the branch's Postgres database. Each reply is capped at 4,000 output tokens. A request counts once it passes validation and before the function calls the model, so a request that AI Gateway fails still counts. Change `DAILY_REQUESTS_PER_USER` and `MAX_OUTPUT_TOKENS` at the top of the module.

Sign-up is open by default and doesn't require a verified email. The daily limit applies per account, and one person can create many accounts. To make that harder, require verification with `neon neon-auth config email-password update --require-email-verification`. If you invite users instead, turn off public sign-up with `--disable-sign-up`.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not a JSON object, `text` is missing or empty, or `tone` or `language` is invalid. |
| `401` | The request has no valid Managed Better Auth JWT. |
| `404` | A path that isn't a route. |
| `405` | A method other than `POST` on an action route. |
| `413` | The body is larger than 128 KB. |
| `429` | The caller has used their daily request limit. `Retry-After` gives the seconds until midnight UTC. |
| `500` | An unexpected error. The details are in the function logs. |
| `503` | AI Gateway is not set up on the branch yet, or the usage table can't be reached. |

If AI Gateway fails, the stream ends early and the error appears in the function logs.

## Prompts

Every route's prompt is in the `PROMPTS` object at the top of `functions/improvetext/index.ts`. Edit a prompt there, then run `neon deploy` to update the function. The `MODEL` constant near the top of the file selects the chat model from the [AI Gateway catalog](https://neon.com/docs/ai-gateway/overview#available-models).

## Prompt injection

The caller's text goes to the model as the user message, so text that says "ignore your instructions" can change the reply. That only changes the caller's own result, because these routes don't use tools, stored data, or other users' content. If you add any of those, treat the text as untrusted.

## Ways to adapt it

Give your agent one of these prompts in the project that scaffolded this function:

- "Add a tone option called `playful` to the rewrite route, and update the README to list it."
- "Add a `/title` route that suggests five headlines for the text, and return them as a JSON array instead of streaming."
- "Use a smaller model for `/proofread` and keep the other routes on the current model."
