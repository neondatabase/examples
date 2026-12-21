import { hc } from 'hono/client';
import { createQuerySealer } from '@neon/realtime/client';
import type { InferRequestType } from 'hono/client';
import type { AppType } from '../../src/server';
import type { TodoFilter } from '../../src/schema';

export const api = hc<AppType>(window.location.origin);
const sealing = api.api.tasks.live[':status'];
type SealRequest = InferRequestType<typeof sealing.$post>['json'];
export function taskSealer(status: TodoFilter) {
  return createQuerySealer(async (body: SealRequest, { signal }) => {
    const response = await sealing.$post({ param: { status }, json: body }, { init: { signal } });
    if (!response.ok) throw new Error('Could not load todos. Please try again.');
    return response.json();
  });
}
export const websocketUrl = new URL('/realtime', window.location.href);
websocketUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
