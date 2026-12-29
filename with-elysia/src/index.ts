import { Elysia, t } from 'elysia';
import { openapi } from '@elysia/openapi';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { parseEnv } from '@neon/env';
import { attachDatabasePool } from '@neon/functions';
import config from '../neon';
import { todos } from './db/schema';

const { postgres } = parseEnv(config, ['DATABASE_URL']);
const pool = new Pool({ connectionString: postgres.databaseUrl, max: 5 });
attachDatabasePool(pool);
const db = drizzle(pool);

const todoResponse = t.Object({
  id: t.Integer(),
  text: t.String(),
  createdAt: t.Date(),
});

const app = new Elysia()
  .use(
    openapi({
      documentation: {
        info: { title: 'Todos API', description: 'Create and list todos.', version: '1.0.0' },
      },
    }),
  )
  .onError(({ code, error, status }) => {
    if (code === 'NOT_FOUND') return status(404, { error: 'Not found' });
    if (code === 'PARSE' || (code === 'VALIDATION' && error.type !== 'response')) {
      return status(400, { error: 'Send a JSON body like {"text":"ship it"}' });
    }
    // Elysia's default 500 response contains error.message, which for Drizzle is the failed SQL.
    console.error(error);
    return status(500, { error: 'Internal server error' });
  })
  .get('/', () => 'Neon + Elysia + Drizzle. GET /todos, POST /todos, GET /openapi')
  .get('/todos', () => db.select().from(todos).orderBy(todos.id), {
    response: t.Array(todoResponse),
  })
  .post(
    '/todos',
    async ({ body, status }) => {
      const [todo] = await db.insert(todos).values({ text: body.text }).returning();
      return status(201, todo);
    },
    {
      body: t.Object({ text: t.String({ minLength: 1 }) }),
      response: { 201: todoResponse },
    },
  );

export default app;
