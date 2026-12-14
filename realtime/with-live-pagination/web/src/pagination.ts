import { createRealtimeClient, createPaginationOrdering } from '@neon/realtime/client';
import type { TodoFilter } from '../../src/schema';
import { taskSealer, websocketUrl } from './transport';

const client = createRealtimeClient({ url: websocketUrl.href });
export const pageSize = 10;

export function subscribeTasks(status: TodoFilter) {
  const subscription = client.subscribePaginated({
    pageSize,
    ordering: createPaginationOrdering([{ column: 'id', direction: 'desc' }]),
    sealer: taskSealer(status),
  });
  subscription.autoRenew();
  return subscription;
}

window.addEventListener('pagehide', () => client.close());
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
