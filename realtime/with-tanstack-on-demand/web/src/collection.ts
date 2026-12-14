import { createRealtimeClient } from '@neon/realtime/client';
import { realtimeCollectionOptions, tanstackParsers } from '@neon/realtime-tanstack';
import { BTreeIndex, createCollection } from '@tanstack/db';
import { sealer, websocketUrl } from './transport';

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

window.addEventListener('pagehide', () => {
  void tasks.cleanup();
  client.close();
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
