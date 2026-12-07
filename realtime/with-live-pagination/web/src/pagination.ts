import { createRealtimeClient, createPaginationOrdering } from '@neon/realtime/client';
import { sealer, websocketUrl } from './transport';

const client = createRealtimeClient({ url: websocketUrl.href });
// Ordering types come from parent admission metadata, before the first page is requested.
export const paginated = client.subscribePaginated({
  pageSize: 25,
  ordering: createPaginationOrdering([{ column: 'priority', direction: 'desc' }, { column: 'id' }]),
  sealer,
});
paginated.autoRenew();

// The first call loads page one. Later calls extend the same live range.
export async function loadNextPage() {
  await paginated.loadNextPage();
}
window.addEventListener('pagehide', () => {
  paginated.unsubscribe();
  client.close();
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
