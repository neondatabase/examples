import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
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

type Subscription = ReturnType<typeof subscribeTasks>;
const connecting: ReturnType<Subscription['getSnapshot']> = {
  status: 'connecting',
  error: undefined,
  data: [],
  isLoadingNextPage: false,
  hasNextPage: undefined,
  nextPageError: undefined,
};

export function usePaginatedTasks(status: TodoFilter) {
  const [active, setActive] = useState<{ status: TodoFilter; subscription: Subscription }>();
  useEffect(() => {
    const subscription = subscribeTasks(status);
    setActive({ status, subscription });
    return () => subscription.unsubscribe();
  }, [status]);
  const subscription = active?.status === status ? active.subscription : undefined;
  const state = useSyncExternalStore(
    useCallback((notify) => subscription?.onChange(notify) ?? (() => {}), [subscription]),
    useCallback(() => subscription?.getSnapshot() ?? connecting, [subscription]),
  );
  useEffect(() => {
    // Re-admission clears the range; the first page must be loaded again.
    if (
      subscription &&
      state.status === 'live' &&
      state.hasNextPage === undefined &&
      !state.isLoadingNextPage &&
      !state.nextPageError
    ) {
      // Page errors are published in the subscription snapshot.
      void subscription.loadNextPage().catch(() => {});
    }
  }, [subscription, state]);
  return { subscription, state };
}

window.addEventListener('pagehide', () => client.close());
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
