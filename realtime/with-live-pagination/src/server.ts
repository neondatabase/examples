import './load-env';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import { honoQueryHandler } from '@neon/realtime/hono';
import { and, count, eq, not, sql } from 'drizzle-orm';
import { db, pool } from './db';
import { todos } from './schema';
import { sealTasks } from './queries';

export const app = new Hono()
  .get('/api/config', async (c) => {
    const [result] = await db
      .select({ total: count() })
      .from(todos)
      .where(eq(todos.workspaceId, 7));
    return c.json(result);
  })
  .post(
    '/api/tasks/live/:status',
    honoQueryHandler((c) => {
      const status = c.req.param('status');
      if (status !== 'all' && status !== 'open' && status !== 'done')
        throw new HTTPException(400, { message: 'Expected status: all, open or done' });
      return sealTasks(status);
    }),
  )
  .post(
    '/api/tasks',
    validator('json', (input: unknown, c) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('title' in input) ||
        typeof input.title !== 'string' ||
        !input.title.trim() ||
        input.title.length > 200
      )
        return c.json({ error: 'Expected a title of 1 to 200 characters' }, 400);
      return { title: input.title.trim() };
    }),
    async (c) => {
      const input = c.req.valid('json');
      const [result] = await db
        .insert(todos)
        .values({ workspaceId: 7, title: input.title, category: 'Engineering' })
        .returning({ id: todos.id, txid: sql<string>`pg_current_xact_id()::text` });
      return c.json(result, 201);
    },
  )
  .patch(
    '/api/tasks/:id',
    validator('json', (input: unknown, c) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('action' in input) ||
        input.action !== 'toggle'
      )
        return c.json({ error: 'Expected action: toggle' }, 400);
      return { action: input.action };
    }),
    async (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isSafeInteger(id) || id < 1)
        return c.json({ error: 'Expected an integer id' }, 400);
      const [result] = await db
        .update(todos)
        .set({ completed: not(todos.completed) })
        .where(and(eq(todos.id, id), eq(todos.workspaceId, 7)))
        .returning({ txid: sql<string>`pg_current_xact_id()::text` });
      return result ? c.json(result) : c.json({ error: 'Task not found' }, 404);
    },
  )
  .delete('/api/tasks/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1)
      return c.json({ error: 'Expected an integer id' }, 400);
    const [result] = await db
      .delete(todos)
      .where(and(eq(todos.id, id), eq(todos.workspaceId, 7)))
      .returning({ txid: sql<string>`pg_current_xact_id()::text` });
    return result ? c.json(result) : c.json({ error: 'Task not found' }, 404);
  });
export type AppType = typeof app;
app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  console.error(error.message);
  return c.json({ error: error.message }, 500);
});
await db.execute(sql`SELECT 1`);
const server = serve({
  fetch: app.fetch,
  hostname: '127.0.0.1',
  port: Number(process.env.PORT ?? 4101),
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => server.close(() => void pool.end()));
