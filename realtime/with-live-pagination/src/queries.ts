import './load-env';
import {
  createRealtime,
  createQueryHandler,
  rawSql,
  createPaginationSubsetSealer,
} from '@neon/realtime/server';

import type { Task } from './schema';

const secret = process.env.NEON_REALTIME_SECRET;
if (!secret) throw new Error('Set NEON_REALTIME_SECRET in .env.local');
const realtime = createRealtime({ secret, db: process.env.NEON_REALTIME_DATABASE ?? 'postgres' });

// The parent is unordered; the consumer chooses its subset and ordering.
const query = realtime.query(
  rawSql<Task>(
    'SELECT id, title, category, completed, priority FROM pagination_demo_tasks WHERE workspace_id = $1',
    [7],
  ),
);

// Validated demand becomes ordinary parameterized SQL over the authorized parent.
const sealSubset = createPaginationSubsetSealer(query, {
  validate(demand) {
    if (demand.limit > 100) throw new Error('Requested limit exceeds 100');
  },
});
export const sealTasks = createQueryHandler(query, { sealSubset });
