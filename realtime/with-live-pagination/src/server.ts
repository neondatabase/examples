import './load-env';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import { honoQueryHandler } from '@neon/realtime/hono';
import { Pool } from 'pg';
import { sealTasks } from './queries';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env.local');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const app = new Hono()
  .get('/api/config', async (c) => {
    const { rows } = await pool.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM pagination_demo_tasks WHERE workspace_id = 7',
    );
    return c.json({ total: rows[0].total });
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
      const { rows } = await pool.query<{ id: number; txid: string }>(
        'INSERT INTO pagination_demo_tasks (workspace_id, title, category, completed, priority) VALUES (7, $1, $2, false, 1000) RETURNING id, pg_current_xact_id()::text AS txid',
        [input.title.trim(), 'Engineering'],
      );
      return c.json(rows[0], 201);
    },
  )
  .patch(
    '/api/tasks/:id',
    validator('json', (input: unknown, c) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        !('action' in input) ||
        (input.action !== 'toggle' && input.action !== 'promote')
      )
        return c.json({ error: 'Expected action: toggle or promote' }, 400);
      return { action: input.action };
    }),
    async (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isSafeInteger(id) || id < 1)
        return c.json({ error: 'Expected an integer id' }, 400);
      const input = c.req.valid('json');
      const sql =
        input.action === 'toggle'
          ? 'UPDATE pagination_demo_tasks SET completed = NOT completed WHERE id = $1 AND workspace_id = 7 RETURNING pg_current_xact_id()::text AS txid'
          : 'UPDATE pagination_demo_tasks SET priority = priority + 1000 WHERE id = $1 AND workspace_id = 7 RETURNING pg_current_xact_id()::text AS txid';
      const { rows } = await pool.query<{ txid: string }>(sql, [id]);
      return rows[0] ? c.json(rows[0]) : c.json({ error: 'Task not found' }, 404);
    },
  )
  .delete('/api/tasks/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1)
      return c.json({ error: 'Expected an integer id' }, 400);
    const { rows } = await pool.query<{ txid: string }>(
      'DELETE FROM pagination_demo_tasks WHERE id = $1 AND workspace_id = 7 RETURNING pg_current_xact_id()::text AS txid',
      [id],
    );
    return rows[0] ? c.json(rows[0]) : c.json({ error: 'Task not found' }, 404);
  });
export type AppType = typeof app;
app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  console.error(error.message);
  return c.json({ error: error.message }, 500);
});
await pool.query('SELECT 1');
const server = serve({
  fetch: app.fetch,
  hostname: '127.0.0.1',
  port: Number(process.env.PORT ?? 4101),
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => server.close(() => void pool.end()));
