# Shared todos with live pagination

A React todo list with add, complete, delete, All / Active / Completed filters,
and Previous / Next navigation. Changes appear in other open windows live.

## Set up Neon

Start your own copy with the Neon CLI:

```sh
neon bootstrap my-app --template realtime-pagination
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

Open <http://localhost:3001>. The API runs on port 4101; Vite proxies HTTP and
WebSocket requests through the same browser origin. Setup seeds 500 todos and
three rows in another workspace, outside the authorized parent. Re-running setup
preserves existing todos.

Realtime allows the browser origins listed in `neon.ts`. If you use a forwarded
port, LAN address or deployed URL, add its exact origin to
`preview.realtime.allowedOrigins` and run `neon deploy` again.

## Try it

- Open the app in two windows. Add a todo, check it off, or delete it and watch
  the other window update.
- Use **Next** to load the next ten todos. **Previous** uses the already loaded
  range, without requesting the same page again.
- Switch between **All**, **Active** and **Completed**. Each filter starts on its
  first page and stays live.
- Complete or delete a todo while viewing a later page. The visible pages reflect
  the current ordered list; a live insert can move a todo to another page. Deleting
  the last visible todo clamps navigation back to a populated page.

## Read the code

[`web/src/pagination.ts`](web/src/pagination.ts) creates the SDK subscription:

```ts
const subscription = client.subscribePaginated({
  pageSize: 10,
  ordering: createPaginationOrdering([{ column: 'id', direction: 'desc' }]),
  sealer: taskSealer(status),
});
subscription.autoRenew();
```

[`web/src/pagination.ts`](web/src/pagination.ts) also exposes a React hook using
`useSyncExternalStore` to observe the SDK snapshot and an effect to own each
subscription. It loads the first page after admission, including re-admission.

[`web/src/app.tsx`](web/src/app.tsx) calls
`subscription.loadNextPage()` when navigation needs more rows, and displays a
slice of the snapshot’s `data`. Previously loaded pages stay cached, and the
current page remains visible while the next page loads. React keys preserve
row identity; pending mutations survive filter changes. The SDK retains the continuation
boundary even if its original row is deleted. The app does not issue OFFSET SQL
or download the whole parent to calculate a page count.

[`src/queries.ts`](src/queries.ts) keeps the workspace restriction in the parent,
adds the selected completion filter, and supplies `createPaginationSubsetSealer`
with an optional limit-validation callback. [`src/server.ts`](src/server.ts)
serves that handler and the todo mutations using Drizzle. The selected row type
is inferred from the query, without a separate row interface.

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
    .where(
      and(
        eq(todos.workspaceId, 7),
        status === 'all' ? undefined : eq(todos.completed, status === 'done'),
      ),
    ),
);
const sealSubset = createPaginationSubsetSealer(query, {
  validate(demand) {
    if (demand.limit > 100) throw new Error('Requested limit exceeds 100');
  },
});
```

[`src/schema.ts`](src/schema.ts) defines the Drizzle table. Setup creates this
example's table if needed, enables full replica identity, and inserts sample
todos through Drizzle. It preserves existing todos and other tables.

[`web/src/transport.ts`](web/src/transport.ts) forwards the selected filter and
query/subset envelopes through typed Hono RPC. Parent admission metadata supplies
the ordering type automatically; the app does not configure a column schema.
The backend receives ordinary parameterized subset SQL.

The declarative helper supports bool, int2, int4, text, varchar and UUID under
supported decoding. Custom comparisons use `compare` / `createDemand` and matching
application sealing callbacks.

```sh
npm run typecheck
npm run build
```
