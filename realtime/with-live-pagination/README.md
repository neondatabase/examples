# Live pagination

Load the next page, then try inserting, deleting or reordering a task.

This standalone preview uses the query-driven SDK candidates and a matching
Realtime v4 backend. It is not yet registered as a `neon bootstrap` template.

## Run

Use Node 22 or later. Configure the matching Postgres and Realtime endpoint in
`.env.local` using `.env.example`. The sealing secret stays on the app server.
For unreleased SDKs, install the candidate package tarballs in place of the npm
versions declared in `package.json`:

```sh
npm install --no-save /path/to/realtime-preview.tgz
```

```sh
npm install
npm run db:setup
npm run dev
```

Open <http://localhost:3001>. The API is served at port 4101; Vite proxies
HTTP and WebSocket requests through the same browser origin. The database setup
adds 500 workspace-7 tasks and three workspace-99 tasks outside the parent query.
Running setup again preserves existing tasks.

## Try it

- Load the next page: the existing live range grows by 25 original rows.
- Delete the last loaded task, then load the next page. The saved continuation
  survives the deletion.
- Add a high-priority task or promote a loaded task and watch local order update.
- Delete tasks and observe that the live range may shrink; loading is explicit.

## Read the APIs

- `web/src/pagination.ts`: initial sealing through `sealer`, ordering and page loading.
- `src/queries.ts`: authorized unordered parent and server subset sealer.
- `web/src/transport.ts`: typed Hono RPC plus `createQuerySealer`.
- `src/server.ts`: the application's sealing route and Postgres mutations.

The code panels in the app display these actual client/server source files.

```sh
npm run typecheck
npm run build
```
