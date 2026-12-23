# REST API with FastAPI and Postgres

This template is a CRUD REST API for a `todos` table, written in Python. It runs as a [Neon Function](https://neon.com/docs/compute/functions/overview) on the Python 3.14 runtime next to your database. It's the Python version of the [`rest-api-postgres`](../rest-api-postgres) template.

- [FastAPI](https://fastapi.tiangolo.com/) handles routing and JSON responses.
- [psycopg](https://www.psycopg.org/psycopg3/) queries Lakebase Postgres through a connection pool that opens in the app's lifespan.
- Neon injects `DATABASE_URL` from the linked branch, so there is nothing to configure.

## Scaffold it

Install the latest Neon CLI and [uv](https://docs.astral.sh/uv/), then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new rest-api-postgres-python --slug todos
```

The CLI writes `functions/todos/pyproject.toml` and `functions/todos/main.py`, locks the project's dependencies with `uv lock`, and declares the function in `neon.ts`:

```ts
todos: {
  name: "REST API with FastAPI and Postgres",
  source: "./functions/todos",
  runtime: "python314",
},
```

The app is `main:app`, the default entrypoint, so `neon.ts` doesn't list it. Add dependencies with `uv add` in `functions/todos`, which keeps `uv.lock` current. A deploy installs exactly what `uv.lock` pins.

`neon link` pulls `DATABASE_URL` into `.env.local`. You can also find the connection string in the [Neon Console](https://console.neon.tech).

## Deploy

```bash
neon deploy
neon functions get todos
```

`neon deploy` is an alias for `neon config apply` and deploys everything declared in `neon.ts`. `neon functions get` prints the function's public URL. The first request to a `/todos` route creates the table if it does not exist. The examples below use `$URL` for the function URL.

```bash
# Describe the API
curl $URL/

# Create a todo
curl -X POST $URL/todos \
  -H 'content-type: application/json' \
  -d '{"title":"ship it"}'

# List todos
curl $URL/todos

# Complete a todo
curl -X PATCH $URL/todos/1 \
  -H 'content-type: application/json' \
  -d '{"completed":true}'

# Delete a todo
curl -X DELETE $URL/todos/1
```

## Routes

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/` | None | The API name and route list |
| `GET` | `/todos` | None | Up to 100 todos, newest first |
| `POST` | `/todos` | `{ "title": string, "completed"?: boolean }` | `201` with the created todo |
| `GET` | `/todos/{id}` | None | The todo, or `404` |
| `PATCH` | `/todos/{id}` | `{ "title"?: string, "completed"?: boolean }` | The updated todo, or `404` |
| `DELETE` | `/todos/{id}` | None | `204`, or `404` |

A non-numeric `{id}`, a body that isn't a JSON object, an empty `title`, or a non-boolean `completed` returns `400`. Any other path returns `404`, and another method on a known path returns `405`. Every error body is `{"error": "<message>"}`.

## Run locally

`neon dev` doesn't run Python functions yet. Run the app with uvicorn from `functions/todos`, with `DATABASE_URL` from `.env.local`:

```bash
cd functions/todos
uv run --env-file ../../.env.local --with uvicorn uvicorn main:app --reload
```

Then call `http://127.0.0.1:8000` with the same requests.

> [!NOTE]
> For production schema changes, use a migration tool such as [Alembic](https://alembic.sqlalchemy.org/) instead of creating tables from the function.
