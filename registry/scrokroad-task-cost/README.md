# Track what each AI task costs with Scrokroad

This Neon Function runs small AI tasks and records what each run was charged in Postgres, so you can see which kind of task your AI budget goes to. It calls open-weight models through [Scrokroad](https://scrokroad.com/), whose OpenAI-compatible API returns the exact charge with every chat completion.

It ships with two sample tasks, `classify-ticket` and `summarize-ticket`, that run on a made-up support ticket.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new scrokroad-task-cost
```

The CLI writes `functions/scrokroadtaskcost/index.ts`, declares the function in `neon.ts`, and adds the two environment variables to `.env.example`.

## Configure

Scrokroad is prepaid: [create an account](https://scrokroad.com/docs/quickstart), add credit, and create an API key. Give the key a spend limit, which caps what it can ever cost you.

Neon Function URLs are public, so the function also requires a bearer token you choose. Open `.env.local` in your editor and add both variables below the Neon values already there:

```bash
SCROKROAD_API_KEY=<your Scrokroad API key>
SCROKROAD_FUNCTION_TOKEN=<output of openssl rand -hex 32>
```

Export the token in your shell for the requests below:

```bash
export SCROKROAD_FUNCTION_TOKEN=<the same token>
```

<EnvironmentVariables>

- `SCROKROAD_API_KEY`: Your Scrokroad API key. Each run spends prepaid credit. Keep it server-side.
- `SCROKROAD_FUNCTION_TOKEN`: A random token of at least 32 characters that callers send as `Authorization: Bearer <token>`. Generate one with `openssl rand -hex 32`.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Run a task at the URL that `neon dev` prints. This call spends credit:

```bash
curl -s http://localhost:8787/run \
  -H "authorization: Bearer $SCROKROAD_FUNCTION_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"task": "classify-ticket"}'
```

The responses below show the format; the numbers and ids are examples.

```json
{
  "run_id": "1",
  "task": "classify-ticket",
  "model": "minimax-m3.1-flash",
  "request_id": "req_example",
  "charged_usd": "0.000020",
  "recorded": true,
  "input_tokens": 200,
  "output_tokens": 4,
  "finish_reason": "stop",
  "answer": "billing"
}
```

Then read the cost per task type. This only queries Postgres, so it spends no credit:

```bash
curl -s "http://localhost:8787/costs?days=30" \
  -H "authorization: Bearer $SCROKROAD_FUNCTION_TOKEN"
```

```json
{
  "days": 30,
  "tasks": [
    {
      "task": "classify-ticket",
      "model": "minimax-m3.1-flash",
      "runs": 3,
      "cost_unknown_runs": 1,
      "input_tokens": 400,
      "output_tokens": 8,
      "total_usd": "0.000040",
      "average_usd": "0.000020"
    }
  ]
}
```

`total_usd` and `average_usd` cover only the runs with a known charge. `cost_unknown_runs` counts the others, including runs still in progress.

## Deploy

```bash
neon deploy --env .env.local
neon functions get scrokroadtaskcost
```

`neon functions get` prints the function's public URL. It ends in `/`, so append `run` or `costs` to it, and send the same `Authorization` header.

## Routes

| Route | What it does |
| --- | --- |
| `POST /run` | `{ task }` runs one of the tasks in `TASKS`, records it, and returns the answer with its charge. |
| `GET /costs?days=30` | Runs, tokens, and cost for each task and model over the last 1 to 90 days. |
| `GET /` | The function name, routes, and task names. Needs no token. |

## Errors

| Status | Meaning |
| --- | --- |
| `400` | `task` isn't one of the listed names, or `days` is out of range. |
| `401` | The bearer token is missing or wrong. |
| `405` | The HTTP method is not allowed for the route. |
| `429` | The daily run limit is reached. It resets at midnight UTC. |
| `502` | Scrokroad rejected `SCROKROAD_API_KEY`, refused the run because the balance or the key's spend limit is too low, returned another error, or didn't respond. The message says which. |
| `503` | An environment variable is missing, the function token is shorter than 32 characters, or Postgres is unreachable. |

## How it works

- The function inserts a row in `ai_task_runs` before it calls the model and fills in the charge afterwards. If the connection drops, the charge stays `NULL`, which means unknown, not zero. The function never retries, because the first request may have been charged.
- Charges are stored as whole micro-dollars (1 USD = 1,000,000) in a `bigint` column, converted from the decimal string in the response without floating point.
- Each row holds the task name, model, request id, HTTP status, token counts, and charge. Prompts and answers are not stored.
- Callers choose a task by name and can't send a prompt. With the output limit of 400 tokens and the limit of 100 runs per day, that bounds what someone holding the token can spend.

To check a charge later, look up its request id. This reads the record and runs no model:

```bash
curl -s https://api.scrokroad.com/v1/requests/<request_id> \
  -H "Authorization: Bearer $SCROKROAD_API_KEY"
```

## Ways to adapt it

- **Your own tasks:** edit `TASKS`. To run them on your own data, load the input from your tables by id inside the function and limit its length, so callers still can't set the cost.
- **Another model or limit:** change `MODEL`, `MAX_OUTPUT_TOKENS`, or `DAILY_RUN_LIMIT`. Costs are grouped by model, so you can compare two models on the same task.
- **Another provider:** change `API_URL` and the key, then replace the `scrokroad.charged_usd` lookup in `run`. If the provider returns only token counts, calculate the charge from its prices. The tables and `/costs` stay the same.
