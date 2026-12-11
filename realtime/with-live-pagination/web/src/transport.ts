import { hc } from 'hono/client';
import { createQuerySealer } from '@neon/realtime/client';
import type { InferRequestType } from 'hono/client';
import type { AppType } from '../../src/server';
import { showRequest } from './ui';

export const api = hc<AppType>(window.location.origin);
type SealRequest = InferRequestType<typeof api.api.tasks.live.$post>['json'];
let requests = 0;
export const sealer = createQuerySealer(async (body: SealRequest, { signal }) => {
  if (body.type === 'subset') showRequest(++requests, body.demand);
  const response = await api.api.tasks.live.$post({ json: body }, { init: { signal } });
  if (!response.ok) throw new Error('The backend could not seal this request');
  return response.json();
});
export const websocketUrl = new URL('/realtime', window.location.href);
websocketUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
