# TanStack DB · On-demand

Change the query. Load only the tasks it needs. Edits stay live.

This standalone preview uses the query-driven SDK candidates and a matching
Realtime v4 backend. It is not yet registered as a `neon bootstrap` template.

## Run

Use Node 22 or later. Configure the matching Postgres and Realtime endpoint in
`.env.local` using `.env.example`. The sealing secret stays on the app server.
For unreleased SDKs, install the candidate package tarballs in place of the npm
versions declared in `package.json`:

```sh
npm install --no-save /path/to/realtime-preview.tgz /path/to/realtime-tanstack-preview.tgz
```

```sh
npm install
npm run db:setup
npm run dev
```

Open <http://localhost:3000>. The API is served at port 4100; Vite proxies
HTTP and WebSocket requests through the same browser origin. The database setup
adds 500 workspace-7 tasks and three workspace-99 tasks outside the parent query.
Running setup again preserves existing tasks.

## Try it

- Change category or status: TanStack plans and loads a new subset.
- Use **Show 25 more** to grow the query's limit, up to 100.
- Add, complete, reopen or delete a task and watch the active query update.
- Compare **Rows synced locally** with the 500 seeded tasks and inspect the
  **Latest subset demand** to see loading driven by the actual TanStack query.

## Read the APIs

- `web/src/collection.ts`: subscription and TanStack query.
- `src/queries.ts`: authorized unordered parent and server subset sealer.
- `web/src/transport.ts`: typed Hono RPC plus `createQuerySealer`.
- `src/server.ts`: the application's sealing route and Postgres mutations.

The code panels in the app display these actual client/server source files.

```sh
npm run typecheck
npm run build
```
