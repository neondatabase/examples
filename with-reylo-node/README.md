# Neon Serverless HTTP with Reylo

This standalone Node.js 24+ TypeScript example imports `src/due_date.sql` with inferred parameter and result types, then runs it over HTTP using `@neondatabase/serverless` with no tables or seed data required:

```sql
SELECT :issued::date + :days::int AS due_date;
```

## Install

From the `with-reylo-node` directory, install dependencies:

```bash
npm install
```

## Configure Neon connection strings

Open your project in the [Neon Console](https://console.neon.tech) and click **Connect** to copy two connection strings for the same branch, database, and role:

- **Pooled connection (`DATABASE_URL`):** Toggle **Connection pooling** on (the hostname contains `-pooler`). At runtime, `neon()` runs the query over HTTP using this URL.
- **Direct connection (`DATABASE_URL_UNPOOLED`):** Toggle **Connection pooling** off. Reylo reads `direct_url` from `.reylo.yaml` to analyze SQL during type-checking and at import time.

Supply both variables in your process environment, or add them to `.env.local` using `.env.example` as a guide without overwriting an existing file:

```bash
export DATABASE_URL="postgresql://user:password@ep-xxx-xxx-pooler.region.neon.tech/neondb?sslmode=require&channel_binding=require"
export DATABASE_URL_UNPOOLED="postgresql://user:password@ep-xxx-xxx.region.neon.tech/neondb?sslmode=require&channel_binding=require"
```

## Type-check and run

Run the type check, then start the script:

```bash
npm run typecheck
npm start
```

The query returns `{ due_date: string }` and prints:

```text
2026-02-14
```

To test type inference, change `days: 30` to `days: '30'` in `src/index.ts` and re-run `npm run typecheck`: TypeScript reports TS2322 because string is not assignable to number.
