# Shared todos with infinite scroll

A shared todo list with add, complete, delete and All / Active / Completed filters.
Scroll down to load more todos; changes appear in other open windows live.

This standalone example uses the query-driven SDK candidates and a matching
Realtime v4 backend. It is not registered as a `neon bootstrap` template.

## Run

Use Node 22 or later. Configure Postgres and the Realtime endpoint in `.env.local`
using `.env.example`. The sealing secret stays on the app server.

Install the published packages:

```sh
npm install
```

For unreleased SDKs, use this command **instead** to install candidate tarballs
and the other dependencies together:

```sh
npm install --no-save /path/to/realtime-preview.tgz /path/to/realtime-tanstack-preview.tgz
```

```sh
npm run db:setup
npm run dev
```

Open <http://localhost:3000>. The API runs on port 4100; Vite proxies HTTP and
WebSocket requests through the same browser origin. Setup seeds 500 todos and
three rows in another workspace, outside the authorized parent. Re-running setup
preserves existing todos.

## Try it

- Open two windows. Add a todo, check it off, or delete it and watch the other
  window update.
- Scroll toward the bottom to load twenty more todos. Previously loaded rows
  remain on screen. The list stops requesting rows when it reaches the end.
- Switch between **All**, **Active** and **Completed** to start a new filtered
  list at the top.
- If loading more fails, **Try again** retries it. Todo and connection errors
  appear inline instead of replacing the list.

## Read the code

[`web/src/collection.ts`](web/src/collection.ts) creates an on-demand Realtime
collection and a TanStack live query with a completion filter and stable ID order.
The app provides the parser preset when constructing its Realtime client.

```ts
const view = taskView('open', 20);
await view.preload();

// Extend this query when the scroll sentinel approaches the viewport.
await view.utils.setWindow({ offset: 0, limit: 40 });
```

[`web/src/main.ts`](web/src/main.ts) uses `IntersectionObserver` to extend the
existing query window in batches of twenty. TanStack plans the source demands;
the app does not build subset SQL or recreate the live query for each batch.
Changing the filter cleans up the old query before subscribing to its replacement.
Rows have stable DOM identities so loading and unrelated live updates preserve
focus and scroll position.

[`src/queries.ts`](src/queries.ts) defines the authorized unordered parent and
`createSubsetSealer(query)`. [`web/src/transport.ts`](web/src/transport.ts)
forwards typed envelopes through Hono RPC, and [`src/server.ts`](src/server.ts)
serves the handler and todo mutations.

```sh
npm run typecheck
npm run build
```
