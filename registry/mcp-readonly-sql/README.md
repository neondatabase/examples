# Read-only SQL for agents over MCP

This template is a [Model Context Protocol](https://modelcontextprotocol.io) server that runs as a Neon Function. An agent such as Claude or Cursor connects to it and answers questions from your own tables by writing SQL. It can't change anything, and it sees only the tables and columns you grant.

The server exposes two tools:

<Operations>

| Tool | Description |
| --- | --- |
| `list_tables` | List the tables and columns the role can read, with their types. |
| `query` | Run one `SELECT` and return its columns and rows. More than 200 rows, more than 50,000 characters, or more than 5 seconds is an error. |

</Operations>

Every request to `/mcp` must send `Authorization: Bearer <MCP_API_KEY>`.

## What stops a write

Postgres does, in three places. The function never tries to recognize a dangerous query by its text.

- **The role.** The function connects with `READONLY_DATABASE_URL`, not `DATABASE_URL`. Before each call it asks Postgres what the role can do. If the role can write to any table, or switch to a role with more access than its own, both tools return an error that says so. `neondb_owner` and roles created in the Neon Console fail this check.
- **The transaction.** Each query runs inside `BEGIN READ ONLY`. A `SECURITY DEFINER` function that writes fails here, even though the role may call it.
- **The cursor.** The query is wrapped in `DECLARE CURSOR`, which accepts one `SELECT` or `VALUES` and nothing else.

A result that's too long is an error and not the first 200 rows. An agent given part of a table will happily add it up and report the total.

Values come back as Postgres prints them. JSON would round a long id inside `jsonb`, drop microseconds and turn `NaN` into `null`. Only booleans and small integers are converted, so `jsonb` arrives as a string.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new mcp-readonly-sql --slug mcpreadonlysql
```

The CLI writes `functions/mcpreadonlysql/index.ts`, declares the function in `neon.ts`, and adds both variables to `.env.example`.

## Create the read-only role

```bash
neon roles create --name agent_reader --access read_only --database neondb --schema public
```

This grants `SELECT` on every table in the schema. To hide a table or a column, change the grants as the owner. A column grant only works once the table grant is gone:

```sql
REVOKE SELECT ON salaries FROM agent_reader;

REVOKE SELECT ON customers FROM agent_reader;
GRANT SELECT (id, name, city) ON customers TO agent_reader;
```

Then store the role's connection string and a random token in `.env.local`:

```bash
export MCP_API_KEY="$(openssl rand -hex 32)"
printf 'READONLY_DATABASE_URL="%s"\n' "$(neon connection-string --role-name agent_reader)" >> .env.local
printf 'MCP_API_KEY=%s\n' "$MCP_API_KEY" >> .env.local
```

<EnvironmentVariables>

- `READONLY_DATABASE_URL`: Connection string of the read-only role. Use the direct one, without `-pooler` in the host. The function opens a connection for each call and closes it afterwards, so nothing a query sets can reach the next one.
- `MCP_API_KEY`: A random token, for example from `openssl rand -hex 32`, that MCP clients send as `Authorization: Bearer <token>`. The function URL is public, so the function requires it.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

`neon dev` prints the function's URL. Connect a client to `/mcp`, for example with [`mcporter`](https://github.com/openclaw/mcporter):

```bash
npx mcporter call "http://localhost:8787/mcp.query" --allow-http \
  --header "Authorization=Bearer $MCP_API_KEY" \
  sql="select city, count(*) from customers group by city"
```

## Deploy

```bash
neon deploy --env .env.local
neon functions get mcpreadonlysql
```

`neon functions get` prints the URL. Add it to your agent with [`add-mcp`](https://add-mcp.com):

```bash
npx add-mcp https://<function-url>/mcp \
  --header "Authorization: Bearer $MCP_API_KEY" \
  --name my-database -a claude-code
```

## Before you point it at production

- The agent can read everything the role can, and whoever runs the agent sees it. Keep password hashes, tokens and personal data out of the grants.
- A query can change session settings. Row-level security that reads one, such as `current_setting('app.tenant')`, doesn't hold back the agent.
- Everyone with the token shares one role. For per-user access, start from the `mcp-oauth` template.
- A heavy query can hold a connection for 5 seconds. On a busy database, point `READONLY_DATABASE_URL` at a [read replica](https://neon.com/docs/introduction/read-replicas) or a branch.
- The limits are constants at the top of `index.ts`.
