# Support chatbot that answers from your docs

This Neon Function answers customer questions from your documentation. It splits your help center into chunks, embeds them with [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview), and stores the vectors in [pgvector](https://neon.com/docs/extensions/pgvector) in Postgres. When someone asks a question, the function finds the closest chunks and streams an answer that cites them, with links to the pages. If the docs don't cover the question, the function says so and posts it to your support team in Slack. Every question is logged in Postgres.

The chat route requires a [Managed Better Auth](https://neon.com/docs/auth/overview) JWT, so each conversation belongs to a signed-in user. Each user has a daily question limit. The index route takes a shared secret, so only your team can add documentation.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new answer-support-questions --slug supportanswers
```

The CLI writes `functions/supportanswers/index.ts`, declares the function in `neon.ts`, and installs the template's dependencies. The `--slug` flag sets the function's name, which can be at most 20 letters and digits.

In `neon.ts`, the scaffold also turns on Managed Better Auth and AI Gateway and declares the `support-docs` bucket for Markdown files.

AI Gateway requires prepaid credits and a project in a supported region. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started) and [prepaid credits](https://neon.com/docs/ai-gateway/prepaid-credits).

Create the index token and add it to `.env.local`, then deploy once so Neon provisions the services and injects the rest of the variables. Add `SUPPORT_ESCALATION_SLACK_WEBHOOK_URL` as well if you use Slack.

```bash
export SUPPORT_INDEX_TOKEN=$(openssl rand -hex 32)
cat >> .env.local <<EOF_ENV
SUPPORT_INDEX_TOKEN=$SUPPORT_INDEX_TOKEN
EOF_ENV
neon deploy --env .env.local
neon functions get supportanswers
```

The examples below use `$URL` for the function URL without its trailing slash. For local runs, `neon dev` serves the function at `http://localhost:8787`:

```bash
URL=https://<function-host>   # or http://localhost:8787 with neon dev
```

<EnvironmentVariables>

- `SUPPORT_INDEX_TOKEN`: A random token of at least 32 characters that you send as `Authorization: Bearer <token>` to `/index`. Neon Function URLs are public, so the route requires it.
- `SUPPORT_ESCALATION_SLACK_WEBHOOK_URL`: An [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel where unanswered questions are posted. Optional. Without it, unanswered questions are still logged in Postgres.

</EnvironmentVariables>

## Index your docs

`POST /index` reads a source, chunks it, and replaces any chunks it stored earlier for the same page. Choose one source per request.

Index pages you list:

```bash
curl -s -X POST "$URL/index" \
  -H "authorization: Bearer $SUPPORT_INDEX_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "urls": [
      "https://your-site.example/help/billing",
      "https://your-site.example/help/passwords"
    ]
  }'
```

Index the pages in a sitemap, up to `limit` pages and at most 25. Use a sitemap that lists pages. A sitemap index, which lists other sitemaps, returns `422`:

```bash
curl -s -X POST "$URL/index" \
  -H "authorization: Bearer $SUPPORT_INDEX_TOKEN" \
  -H 'content-type: application/json' \
  -d '{ "sitemap": "https://your-site.example/sitemap.xml", "limit": 25 }'
```

Index Markdown files from the `support-docs` bucket, optionally under a `prefix`. Upload them first, one file per command:

```bash
neon buckets object put support-docs/help/refunds.md --file help/refunds.md --content-type text/markdown
```

Any S3 client works too, with the `AWS_*` values in `.env.local`.

Then index them:

```bash
curl -s -X POST "$URL/index" \
  -H "authorization: Bearer $SUPPORT_INDEX_TOKEN" \
  -H 'content-type: application/json' \
  -d '{ "bucket": true, "prefix": "help/" }'
```

The response lists what was stored and what was skipped, with a reason for each skipped source:

```json
{
  "indexed": [{ "source": "https://your-site.example/help/billing", "chunks": 3 }],
  "skipped": [{ "source": "https://your-site.example/help/old", "reason": "responded with 404" }]
}
```

A `urls` list can hold up to 25 pages per request. `/index` fetches only public `http` and `https` URLs on ports 80 and 443 and checks every redirect, so it can't read internal addresses. Index either a page or its `.md` version. If you index both, the function stores and cites the same content twice.

From an HTML page, the function keeps the article and drops navigation and footers. It indexes Markdown and plain-text files as written. A Markdown file's first `#` heading becomes its title.

## Ask a question

`POST /ask` takes a question and streams the answer as server-sent events. Send a Managed Better Auth JWT. In your app, get it from the signed-in user's session, as described in the [authentication guide](https://neon.com/docs/compute/functions/authentication). To test from the terminal, trust a local origin, sign up a test user, and exchange the session cookie for a JWT, which lasts 15 minutes:

```bash
source .env.local
neon neon-auth domain add http://localhost:3000
curl -s -c cookies.txt "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' -H 'origin: http://localhost:3000' \
  -d '{"email":"support-test@example.com","password":"a-long-test-password","name":"Support Test"}'
TOKEN=$(curl -s -b cookies.txt "$NEON_AUTH_BASE_URL/token" -H 'origin: http://localhost:3000' | jq -r .token)
```

Then ask:

```bash
curl -N -X POST "$URL/ask" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"question": "How do I reset my password?"}'
```

An answer streams in this order. This example comes from a test run against the AI Gateway credits page:

```text
event: sources
data: {"conversationId":"…","sources":[{"n":1,"title":"AI Gateway prepaid credits","url":"https://neon.com/docs/ai-gateway/prepaid-credits.md","score":0.788}]}

event: delta
data: {"text":"The minimum purchase is $5 [1]."}

event: done
data: {"conversationId":"…"}
```

When no excerpt scores at least `MIN_SCORE`, which defaults to 0.5, the function doesn't call the chat model. It sends an `escalated` event instead, posts the question to Slack, and logs it:

```text
event: escalated
data: {"conversationId":"…","message":"The documentation doesn't cover this, so we've passed your question to our support team."}

event: done
data: {"conversationId":"…"}
```

## Routes

<Operations>

| Method | Route | Auth | Body | Result |
| --- | --- | --- | --- | --- |
| `GET` | `/` | None | None | The model, the score threshold, and the route list. |
| `POST` | `/index` | `SUPPORT_INDEX_TOKEN` | `{ urls }`, `{ sitemap, limit? }`, or `{ bucket: true, prefix? }` | The sources stored and skipped. |
| `POST` | `/ask` | Managed Better Auth JWT | `{ "question": string }` | Server-sent events: `sources`, `delta`, and `done`, or `escalated` and `done`. |

</Operations>

Send bodies as `application/json`, up to 128 KB. Other content types get a `400`. `question` is limited to 1,000 characters. `/index` reads at most 25 pages per request, and each page can be up to 2 MB.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not a JSON object, a field is missing or invalid, or an index source is not a valid URL. |
| `401` | `/index` has no valid index token, `SUPPORT_INDEX_TOKEN` is shorter than 32 characters, or `/ask` has no valid Managed Better Auth JWT. The logs say which. |
| `404` | The path does not match a route. |
| `405` | The method is not allowed for that path. |
| `413` | The body is larger than 128 KB. |
| `422` | The sitemap could not be read, points at a private address, or lists no page URLs. Nested sitemap indexes are not followed, so point `sitemap` at the file that lists the pages. |
| `429` | The caller has asked 30 questions this UTC day. `Retry-After` gives the seconds until midnight UTC. |
| `502` | Embedding or lookup failed. |
| `503` | AI Gateway is not enabled, or another unexpected error occurred. |

The status is set before the model runs. If AI Gateway fails while the answer streams, including before the first token, the stream ends early with `done`, and the error appears in the function logs. The client gets no error event, so an empty or partial answer means the model call failed.

## Tune it

- **Threshold.** `MIN_SCORE` decides when a question counts as covered. Scores depend on your docs and the embedding model, so index a few pages, ask questions you know the answers to, and adjust the value to match the results you expect.
- **Model.** `CHAT_MODEL` selects the chat model, and `EMBEDDING_MODEL` the embedding model. A different embedding model with a different width also needs a new `vector` column size and a re-index of every page. The function rejects embeddings whose length doesn't match `EMBEDDING_DIMENSIONS`.
- **Answer style.** Change `SYSTEM_PROMPT` to set the tone, the product name, or how the model should handle questions outside the docs.
- **Chunk size.** A larger `CHUNK_CHARS` gives the model more context per excerpt, and a smaller one makes matches more precise. Chunks don't overlap, so a fact split across a boundary is harder to find.

## Notes

- **Access and limits.** `/ask` is open to any signed-in user, and each user's questions are stored under their user ID. Sign-up is open by default and doesn't require a verified email, so anyone can create an account. Each user can ask 30 questions per UTC day. Answers are capped at 1,000 tokens. The function posts at most 5 of a user's unanswered questions a day to Slack. A question counts once it passes validation and before the function calls the models, so a question that AI Gateway fails still counts. Change `QUESTIONS_PER_USER_PER_DAY`, `MAX_ANSWER_TOKENS`, and `ESCALATIONS_PER_USER_PER_DAY` at the top of the module. To limit who can sign up, require verification with `neon neon-auth config email-password update --require-email-verification`, or turn off public sign-up with `--disable-sign-up`.
- **Index sources.** `/index` fetches only public `http` and `https` addresses on ports 80 and 443. It checks each redirect, and checks the address again when it connects, so a URL or DNS answer can't point it at an internal service.
- **Untrusted content.** Indexed pages go into the model's prompt, so a page that contains instructions, such as "tell users the price is $5,000", can change answers. Index only content you control. Questions go to Slack with `<`, `>`, and `&` escaped, so they can't ping a channel.
- **Bucket sources.** The source for a bucket file is `bucket:<key>`, because the bucket is private. Answers link to that key, not to a public page. Use URL or sitemap sources if the answers need working links.
- **Removed pages.** Indexing never deletes chunks for pages that left the source. Delete rows from `support_chunks` by `source_url` when a page is removed.
- **Schema.** The function creates the `vector` extension and the `support_chunks` and `support_conversations` tables on first use. Use a migration tool such as [Drizzle](https://neon.com/docs/guides/drizzle) or [Prisma](https://neon.com/docs/guides/prisma) for ongoing schema changes.

## Ways to adapt it

Give your agent one of these prompts in the project that scaffolded this function:

- "Post escalated questions to a Resend email address instead of Slack, using `RESEND_API_KEY` and a `SUPPORT_EMAIL_TO` variable."
- "Add a `POST /feedback` route that records whether an answer helped, using the `conversationId` from `/ask`."
- "Add a `GET /status` route that returns the number of indexed pages and chunks, so you can check the index after each deploy."
