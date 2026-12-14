import './load-env';
import { createRealtime, createQueryHandler } from '@neon/realtime/server';
import { drizzleAdapter } from '@neon/realtime-drizzle';
import { createSubsetSealer } from '@neon/realtime-tanstack/server';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { todos } from './schema';

const secret = process.env.NEON_REALTIME_SECRET;
if (!secret) throw new Error('Set NEON_REALTIME_SECRET in .env.local');
const realtime = createRealtime({
  secret,
  db: process.env.NEON_REALTIME_DATABASE ?? 'postgres',
  adapter: drizzleAdapter(),
});

// The parent is unordered; the consumer chooses its subset and ordering.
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
