# Live pagination

Load the next page, then try inserting, deleting or reordering a task.

This standalone preview uses the query-driven SDK candidates and a matching
Realtime v4 backend. It is not yet registered as a `neon bootstrap` template.

## Run

Use Node 22 or later. Configure the matching Postgres and Realtime endpoint in
`.env.local` using `.env.example`. The sealing secret stays on the app server.
Install dependencies using the published SDK:

```sh
npm install
```

For unreleased SDKs, use this command **instead** to install the candidate tarball
and the other dependencies together:

```sh
npm install --no-save /path/to/realtime-preview.tgz
```

```sh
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

The code panels display the actual client/server source files, the parent result
columns and the latest typed demand. The pagination wrapper waits for the existing
on-demand admission metadata and derives supported ordering types automatically;
it does not download all parent rows or ask the application for a schema.

`createPaginationSubsetSealer` validates the forwarded mappings and creates ordinary
parameterized subset SQL with matching casts/collation. The Realtime backend has
no pagination-specific markers or rewriting. The declarative helper supports bool,
int2, int4, text, varchar and UUID with default decoding; other comparison semantics
use custom `compare`/`createDemand` callbacks and matching application sealing.
The existing optional `validate` callback limits pages to 100 original rows.

The Hono RPC request and response types flow through the existing transport,
including the metadata-derived demand. No transport or row encoding change is required.

```sh
npm run typecheck
npm run build
```
