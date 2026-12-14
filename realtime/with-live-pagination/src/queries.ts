import './load-env';
import {
  createRealtime,
  createQueryHandler,
  rawSql,
  createPaginationSubsetSealer,
} from '@neon/realtime/server';

import type { Task, TodoFilter } from './schema';

const secret = process.env.NEON_REALTIME_SECRET;
if (!secret) throw new Error('Set NEON_REALTIME_SECRET in .env.local');
const realtime = createRealtime({ secret, db: process.env.NEON_REALTIME_DATABASE ?? 'postgres' });

// Each filter keeps the workspace authorization in its unordered parent.
export function sealTasks(status: TodoFilter) {
  const query = realtime.query(
    rawSql<Task>(
      'SELECT id, title, category, completed, priority FROM pagination_demo_tasks WHERE workspace_id = $1' +
        (status === 'all' ? '' : ' AND completed = $2'),
      status === 'all' ? [7] : [7, status === 'done'],
    ),
  );
  const sealSubset = createPaginationSubsetSealer(query, {
    validate(demand) {
      if (demand.limit > 100) throw new Error('Requested limit exceeds 100');
    },
  });
  return createQueryHandler(query, { sealSubset });
}
