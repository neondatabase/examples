# Shared todos with infinite scroll

A shared todo list with add, complete, delete and All / Active / Completed filters.
Scroll down to load more todos; changes appear in other open windows live.

## Set up Neon

Start your own copy with the Neon CLI:

```sh
neon bootstrap my-app --template realtime-tanstack-infinite-scroll
cd my-app
```

Use Node 22 or later. Bootstrap offers to install dependencies and link a Neon
project. If you skipped those steps, run:

```sh
npm install
neon login
neon link
```

Deploy the `neon.ts` policy to enable Realtime and write the database connection
string and Realtime credentials to `.env.local`:

```sh
neon deploy
```

This provisions Realtime on the linked branch; the app runs on your local Node
server. The server reads the database name from `DATABASE_URL`, so no separate
Realtime database setting is needed. `NEON_REALTIME_SECRET` stays on the server.

## Run

```sh
npm run db:setup
npm run dev
```

Open <http://localhost:3000>. The API runs on port 4100; Vite proxies HTTP and
WebSocket requests through the same browser origin. Setup seeds 500 todos and
three rows in another workspace, outside the authorized parent. Re-running setup
preserves existing todos.

Realtime allows the browser origins listed in `neon.ts`. If you use a forwarded
port, LAN address or deployed URL, add its exact origin to
`preview.realtime.allowedOrigins` and run `neon deploy` again.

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

[`web/src/collection.ts`](web/src/collection.ts) creates the shared on-demand
Realtime collection. The app provides the parser preset when constructing its
Realtime client.

[`web/src/app.tsx`](web/src/app.tsx) defines the filtered, ordered live query with
TanStack DB's `useLiveInfiniteQuery` React hook:

```tsx
const {
  data: todos,
  fetchNextPage,
  hasNextPage,
  isFetchingNextPage,
} = useLiveInfiniteQuery(
  (q) =>
    q
      .from({ task: tasks })
      .where(({ task }) => (filter === 'all' ? eq(1, 1) : eq(task.completed, filter === 'done')))
      .orderBy(({ task }) => task.id, { direction: 'desc', stringSort: 'lexical' }),
  { pageSize: 20 },
);
```

An `IntersectionObserver` calls `fetchNextPage()` when the end of the list is
within 800px of the viewport. The hook manages the query window, loading state
and query lifecycle. TanStack plans the source demands; the app does not build
subset SQL. Changing the filter starts a new filtered list. Rows use stable React
keys so loading and unrelated live updates preserve focus and scroll position.

[`src/queries.ts`](src/queries.ts) defines the authorized unordered parent and
`createSubsetSealer(query)`. [`web/src/transport.ts`](web/src/transport.ts)
forwards typed envelopes through Hono RPC, and [`src/server.ts`](src/server.ts)
serves the handler and todo mutations using Drizzle. The sealed row type is
inferred from the select; there is no separately maintained row interface.

```ts
const realtime = createRealtime({ secret, db: postgresDatabaseName, adapter: drizzleAdapter() });
const query = realtime.query(
  db
    .select({
      id: todos.id,
      title: todos.title,
      category: todos.category,
      completed: todos.completed,
    })
    .from(todos)
    .where(eq(todos.workspaceId, 7)),
);
const sealSubset = createSubsetSealer(query);
export const sealTasks = createQueryHandler(query, { sealSubset });
```

[`src/schema.ts`](src/schema.ts) defines the Drizzle table. `npm run db:setup`
creates this example's table if needed, enables full replica identity, and seeds
sample todos through Drizzle. It preserves other tables in a shared database.

```sh
npm run typecheck
npm run build
```
