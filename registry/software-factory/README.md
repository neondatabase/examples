# Software factory

A starting point for your own software factory: one Neon Function that turns signals into coding-agent jobs and decides what happens with each result. It ships with three example assembly lines for one GitHub repository and a Sentry project. Keep the ones you need, delete the rest, and add your own.

| Example signal | What the factory does |
| --- | --- |
| A Sentry issue | An agent fixes the root cause, and the factory opens a pull request for review. With `SENTRY_AUTO_MERGE=true`, it merges the fix and resolves the issue. |
| A GitHub issue | An agent implements it, and the factory opens a pull request that closes the issue. |
| A GitHub pull request | Three agents review it for security, user experience, and engineering, and each posts a comment. |

Each assembly line is a signal in `signals()`, which decides what starts a job, and a case in `publish()`, which decides what happens with its result. Changing a rule, such as who can start a job, which agents run, or whether a fix waits for review or merges on its own, is a code change you can hand to your coding agent. [Make it your own](#make-it-your-own) shows where each piece lives.

Only issues and pull requests from people who can push to the repository start jobs. Every unresolved Sentry issue starts a fix, and anyone with a browser app's DSN can create one, so a fix opens a pull request for review unless you set `SENTRY_AUTO_MERGE=true`. Its agent runs before that review with the AI Gateway token in its environment, so a crafted event can lead it to send the token out. Its branch lands in your repository, where workflows that run on `push` or `pull_request` execute the branch's code with your secrets and the workflow's `GITHUB_TOKEN`. Keep secrets out of those workflows and set their `permissions` to read-only, or put them behind an environment with required reviewers. The factory reviews its own pull requests too, but its reviewers load the branch's `.pi` config, so for a Sentry fix the review that counts is a person's.

The agents are [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) on Claude Opus 5.5 through [Neon AI Gateway](https://neon.com/docs/ai-gateway/overview), each job in its own [Freestyle](https://freestyle.sh) VM. A Function Trigger runs a tick every minute, and jobs live in the branch's Postgres.

## How it works

1. **Tick.** The trigger POSTs to `/tick` every minute. The tick lists unresolved Sentry issues, open issues, and open pull requests, and claims a job for each with a key such as `sentry:4567`, `issue:12`, or `review:13`. The key is the primary key of the `jobs` table, so a signal starts one job however often it is seen. At most three jobs run at once, even when ticks overlap; the rest wait for a later tick.
2. **Sandbox.** A job boots a Freestyle VM and clones the repository at the default branch's head or the pull request's head. The GitHub token is used only for that clone, which exits before Pi is installed and the agents start in the background.
3. **Publish.** A later tick finds the finished VM and reads each agent's final message. For a code job it also reads the changed files, commits them to a `factory/<key>` branch through the GitHub API, and opens the pull request. A review job posts its comments. Then it deletes the VM. A job that runs for 50 minutes fails, and every VM is deleted after an hour.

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
- `SENTRY_AUTO_MERGE` (optional): `true` merges Sentry fixes and resolves their issues without review. Leave it unset for an app whose DSN is public, such as any browser app: a crafted event could then put code on your default branch.

</EnvironmentVariables>

## Deploy

```bash
neon deploy --env .env.local
neon functions get softwarefactory
```

The deploy provisions AI Gateway, deploys the function, and creates the trigger. The function refuses to load when a variable is missing or `FACTORY_TOKEN` is shorter than 32 characters.

The first ticks start a fix for each unresolved issue in the Sentry project, up to the 100 most recently seen, and Sentry fixes claim free slots before GitHub issues and reviews. Resolve or archive the issues you don't want fixed before you deploy. Someone who keeps sending new errors through the DSN can hold every slot the same way.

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

## Make it your own

- **Remove a signal.** Delete its source in `signals()`. For example, drop the reviews if your repository already has review agents. To drop Sentry, also delete the Sentry helpers (`sentry`, `unresolvedErrors`, `latestEvent`, `resolveError`, and `fixPrompt`), the `fix` kind from `Kind` and `publish()`, and the `SENTRY_*` variables from the schema at the top of the module and from `neon.ts`.
- **Add a signal.** Return another signal from `signals()`: a key that is unique per piece of work (it becomes the `jobs` table's primary key), a kind, a title, the `data` its `publish()` case reads, and a `plan()` with the ref to check out, the agents to run, and whether to commit their changes. A Linear ticket, a failed deploy, or a Slack message works the same way as a GitHub issue. A new kind also needs an entry in `Kind`, a branch in `publish()` unless its result is a pull request like a change's, and, unless its one agent is named `agent`, a branch in `agentsOf`.
- **Change an assembly line's rules.** `byPushers` decides which GitHub authors start jobs, and the query in `unresolvedErrors` which Sentry issues. `publish()` decides whether a result becomes a pull request, a merge, or a review comment. `MAX_RUNNING` caps how many jobs run at once.
- **Agents.** Edit the prompts. Reviewers are the `REVIEWERS` list.
- **Model.** `MODEL` is any Anthropic model id AI Gateway serves.
- **Harness and key.** By default each agent is Pi on AI Gateway, through the `neon` provider in `models`. Pi is only a suggestion: any harness that runs headless, such as Claude Code, Codex, or the Cursor CLI, works with its own subscription or API key. Change the install and agent commands in `script()`, replace `models` with that harness's config, and pass its key to the job in `startVm()` instead of `NEON_AI_GATEWAY_TOKEN`. Add the key to the schema at the top of the module, to `.env.local`, and to `mask`. The factory reads each agent's final message from its standard output.

When the rules outgrow one file, with approvals, plans that span several steps, and checks between them, a factory framework such as [Fractal](https://fractal.how) declares each flow's steps, gates, and human decisions as code.

To build a factory from scratch instead of starting from this template, paste the [software factory starter prompt](https://neon.com/docs/ai/software-factory-starter-prompt) into your coding agent. It builds the design from [Building a software factory on Neon](https://neon.com/blog/building-a-software-factory-on-neon): a `work_items` table in Postgres, a `tick()` loop with caps, and an expiring branch of production for every request.
