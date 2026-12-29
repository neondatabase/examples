<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/brand/neon-logo-dark-color.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://neon.com/brand/neon-logo-light-color.svg">
  <img width="250px" alt="Neon Logo fallback" src="https://neon.com/brand/neon-logo-dark-color.svg">
</picture>

# Getting started with Neon and Elysia

An [Elysia](https://elysiajs.com) API backed by [Lakebase Postgres](https://neon.com/docs/postgres/overview) and [Drizzle ORM](https://orm.drizzle.team), deployed as a [Neon Function](https://neon.com/docs/compute/functions/overview). Elysia validates requests and responses with the same schemas it uses to generate the OpenAPI docs.

## Project structure

```
with-elysia/
├── neon.ts             # Neon Functions policy (defineConfig): what gets deployed
├── drizzle.config.ts   # Drizzle Kit config (schema location + DB credentials)
├── drizzle/            # SQL migrations
├── tsconfig.json
├── .env.example        # Required environment variables
├── src/
│   ├── index.ts        # Elysia app + routes + db client (the function entry)
│   └── db/
│       └── schema.ts   # Drizzle schema
└── package.json
```

## Clone the repository

```bash
npx degit neondatabase/examples/with-elysia ./with-elysia
cd with-elysia
```

## Install and update the Neon CLI to latest

```bash
npm i -g neon@latest
neon login
```

## Install dependencies

```bash
npm install
```

## Link your Neon project

Link (or create) a Neon project in a [region that supports Functions](https://neon.com/docs/compute/functions/overview#about-neon-functions) by running the `link` command from the workspace root:

```bash
neon link
```

`neon link` pulls your branch-scoped environment variables into `.env.local`. The API uses `DATABASE_URL`, the [pooled](https://neon.com/docs/connect/connection-pooling) connection. Drizzle Kit runs migrations over `DATABASE_URL_UNPOOLED`, the direct connection.

## Apply the migrations

```bash
npm run db:migrate
```

After you change `src/db/schema.ts`, run `npm run db:generate` to create a new migration, then apply it with the same command.

## Run locally

```bash
npm run dev
# equivalent: neon dev
```

Then in another shell (use the port `neon dev` printed, default `8787`):

```bash
# Create a todo
curl -X POST http://localhost:8787/todos \
  -H 'content-type: application/json' \
  -d '{"text":"ship it"}'

# List todos
curl http://localhost:8787/todos
```

A body without a non-empty `text` returns `400` with a message that shows the expected shape.

Open [localhost:8787/openapi](http://localhost:8787/openapi) for the interactive API docs. The OpenAPI document is at `/openapi/json`.

## Deploy to Neon Functions

Deploy the API as a Neon Function to your branch:

```bash
npm run deploy
# equivalent: neon deploy --env .env.local
```

## Test your deployed function

Grab the function's invocation URL and call it:

```bash
# Find the invocation URL
npm run endpoint
# equivalent: neon functions get todos

# Then call it (replace with your URL)
curl https://<your-branch>-todos.compute.<region>.aws.neon.tech/todos
```

> [!IMPORTANT]
> A Neon Function is exposed through a **public HTTPS endpoint, accessible to anyone.**  
> This example does not enforce authentication, and `/openapi` is public too.  
> For production use, [verify a token or API key](https://neon.com/docs/compute/functions/authentication) before you expose a real API.
