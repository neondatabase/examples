# Software factory

This Neon Function runs a software factory for one GitHub repository. It watches the repository and a Sentry project, and starts a coding agent for each new signal:

| Signal | What the factory does |
| --- | --- |
| A Sentry issue | An agent fixes the root cause, and the factory opens the pull request, merges it, and resolves the issue. |
| A GitHub issue | An agent implements it, and the factory opens a pull request that closes the issue. |
| A GitHub pull request | Three agents review it for security, user experience, and engineering, and each posts a comment. |

Only issues and pull requests from people who can push to the repository start jobs. A pull request the factory opens for an issue gets reviewed like any other.

The agents are [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) on Claude Opus 5.5 through [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview), each job in its own [Freestyle](https://freestyle.sh) VM. A Function Trigger runs a tick every minute, and jobs live in the branch's Postgres.

## How it works

1. **Tick.** The trigger POSTs to `/tick` every minute. The tick lists unresolved Sentry issues, open issues, and open pull requests, and claims a job for each with a key such as `sentry:4567`, `issue:12`, or `review:13`. The key is the primary key of the `jobs` table, so a signal starts one job however often it is seen. At most three jobs run at once; the rest wait for a later tick.
2. **Sandbox.** A job boots a Freestyle VM, installs Pi, clones the repository at the default branch or the pull request's head, and runs its agents in the background. Code jobs push their changes to a `factory/<key>` branch.
3. **Publish.** A later tick finds the finished VM, reads each agent's final message, and opens the pull request, merges it, or posts the reviews. Then it deletes the VM. A job that runs for 50 minutes fails, and every VM is deleted after an hour.

The tick route accepts any caller, because a tick only polls and its jobs are idempotent. The MCP route needs `FACTORY_TOKEN`.

## Scaffold it

Link a Neon project in a region that has Functions and AI Gateway (`aws-us-east-2`, `aws-us-east-1`, `aws-eu-central-1`, or `aws-ap-southeast-1`), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new software-factory
```

The CLI writes `functions/softwarefactory/index.ts` and declares the function in `neon.ts`. The template's `functions/index.neon.ts` asks for AI Gateway and the `tick` trigger, and a CLI that reads it adds both to `neon.ts`. With an older CLI, add them yourself:

```ts
aiGateway: true,
triggers: {
  tick: { type: "schedule", function: "softwarefactory", cron: "* * * * *", functionPath: "/tick" },
},
```

AI Gateway requires prepaid credits. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started).

Add the factory's variables to `.env.local`:

<EnvironmentVariables>

- `GITHUB_REPO`: The repository the factory works on, as `owner/name`.
- `GITHUB_TOKEN`: A fine-grained token for that repository only, with read and write access to Contents, Issues, and Pull requests.
- `SENTRY_ORG` and `SENTRY_PROJECT`: The Sentry organization and project that report the app's errors.
- `SENTRY_TOKEN`: A Sentry token with `event:read` and `event:write`, so the factory can resolve the issues it fixes.
- `FREESTYLE_API_KEY`: From `npx freestyle@latest login`, then `npx freestyle@latest tokens create factory`.
- `FACTORY_TOKEN`: MCP clients send this as `Authorization: Bearer <token>`. At least 32 characters, for example from `openssl rand -hex 32`.

</EnvironmentVariables>

## Deploy

```bash
neon deploy --env .env.local
neon functions get softwarefactory
```

The deploy provisions AI Gateway, deploys the function, and creates the trigger. The function refuses to load when a variable is missing or `FACTORY_TOKEN` is shorter than 32 characters.

## MCP server

`/mcp` serves three tools:

| Tool | What it does |
| --- | --- |
| `list_jobs` | The most recent jobs, with status and result: a pull request URL, review comment URLs, or the error. |
| `get_job` | One job by key, with the tail of its log while it runs. |
| `start_task` | Starts an agent on a request you write. It opens a pull request for review, like an issue does. |

```bash
npx add-mcp https://<branch-id>-softwarefactory.compute.<cell>.us-east-2.aws.neon.tech/mcp \
  --header "Authorization: Bearer $FACTORY_TOKEN"
```

## Known limits

- **Sentry fixes merge without review.** Error messages and request data can carry text from anyone who uses the app, and a browser DSN is public, so a crafted event can steer the fix. To review fixes instead, delete the `mergePull` call; the pull request then gets the three reviews like any other.
- **Agents hold both tokens.** The GitHub token and the AI Gateway token are in each VM's environment, and VMs have open internet access. The factory masks both in everything it stores or posts, but an agent steered by a prompt injection can still send them elsewhere. Use a fine-grained GitHub token for this one repository without the Workflows permission, require pull requests on the default branch, and set a spending limit on AI Gateway.
- **Polling.** The factory sees new signals within a minute and reads the 100 most recent open issues and pull requests.

## Customize

- **Signals.** Add a source in `signals()`. A signal is a key, a kind, and a plan: which ref to check out, which agents to run, and whether to push.
- **Agents.** Edit the prompts. Reviewers are the `REVIEWERS` list.
- **Model.** `MODEL` is any Anthropic model id AI Gateway serves.
