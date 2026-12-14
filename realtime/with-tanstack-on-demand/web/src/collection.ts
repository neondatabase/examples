import { createRealtimeClient } from '@neon/realtime/client';
import { realtimeCollectionOptions, tanstackParsers } from '@neon/realtime-tanstack';
import { BTreeIndex, createCollection, createLiveQueryCollection, eq } from '@tanstack/db';
import { sealer, websocketUrl } from './transport';
import type { TodoFilter } from '../../src/schema';

const client = createRealtimeClient({ url: websocketUrl.href, parsers: tanstackParsers });
const sealedQuery = await sealer.seal();
export const tasks = createCollection(
  realtimeCollectionOptions({
    id: 'on-demand-tasks',
    client,
    query: sealedQuery,
    syncMode: 'on-demand',
    refreshQuery: sealer.seal,
    sealSubset: sealer.sealSubset,
    getKey: (task) => task.id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
  }),
);

// Changing these inputs gives TanStack a new query to plan and load.
export function taskView(status: TodoFilter, limit: number) {
  return createLiveQueryCollection({
    query: (q) =>
      q
        .from({ task: tasks })
        .where(({ task }) => (status === 'all' ? eq(1, 1) : eq(task.completed, status === 'done')))
        .orderBy(({ task }) => task.id, { direction: 'desc', stringSort: 'lexical' })
        .limit(limit),
  });
}
window.addEventListener('pagehide', () => {
  void tasks.cleanup();
  client.close();
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
