import './load-env';
import {
  createRealtime,
  createQueryHandler,
  createPaginationSubsetSealer,
} from '@neon/realtime/server';
import { drizzleAdapter } from '@neon/realtime-drizzle';
import { and, eq } from 'drizzle-orm';
import { db } from './db';
import { todos } from './schema';
import type { TodoFilter } from './schema';

const secret = process.env.NEON_REALTIME_SECRET;
if (!secret) throw new Error('Set NEON_REALTIME_SECRET in .env.local');
const realtime = createRealtime({
  secret,
  db: process.env.NEON_REALTIME_DATABASE ?? 'postgres',
  adapter: drizzleAdapter(),
});

// Each filter keeps the workspace authorization in its unordered parent.
export function sealTasks(status: TodoFilter) {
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
  return createQueryHandler(query, { sealSubset });
}
