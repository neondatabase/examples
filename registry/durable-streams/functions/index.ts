import { createHash, timingSafeEqual } from 'node:crypto';
import { createDurableStreams } from '@neon/durable-streams';
import { createNeonRealtimeNotifier } from '@neon/durable-streams/neon';
import { createS3ChunkStorage } from '@neon/durable-streams/s3';
import { attachDatabasePool, waitUntil } from '@neon/functions';
import { parseTriggerDelivery } from '@neon/functions/triggers';
import { Pool } from 'pg';

const SCHEMA = 'durable_streams';
const BUCKET = 'durable-streams';
const MAINTENANCE_TRIGGER = 'durable-streams-maintenance';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing Function configuration: ${name}`);
  return value;
}

const token = required('DURABLE_STREAMS_TOKEN');
if (token.length < 32 || token.length > 1024) {
  throw new Error('DURABLE_STREAMS_TOKEN must contain 32–1024 characters');
}
const tokenDigest = createHash('sha256').update(token).digest();

function authenticate(request: Request) {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ') || authorization.length > 1031) return null;
  const supplied = createHash('sha256').update(authorization.slice(7)).digest();
  return timingSafeEqual(supplied, tokenDigest) ? { tenantId: 'default', subject: 'server' } : null;
}

const databaseUrl = new URL(required('DATABASE_URL'));
// Keep certificate and hostname verification explicit across pg versions.
databaseUrl.searchParams.set('sslmode', 'verify-full');
const pool = new Pool({
  connectionString: databaseUrl.href,
  max: 5,
  connectionTimeoutMillis: 10_000,
  query_timeout: 15_000,
});
attachDatabasePool(pool);

const objects = createS3ChunkStorage({
  endpoint: required('AWS_ENDPOINT_URL_S3'),
  region: required('AWS_REGION'),
  bucket: BUCKET,
});
const notifier = createNeonRealtimeNotifier({
  url: required('NEON_REALTIME_URL'),
  secret: required('NEON_REALTIME_SECRET'),
  database: decodeURIComponent(databaseUrl.pathname.slice(1)),
  onError: () => console.error('Realtime delivery interrupted; durable replay remains available'),
});
const streams = createDurableStreams({
  postgres: { pool, schema: SCHEMA, environmentId: required('NEON_BRANCH_ID') },
  storage: { objects },
  live: { notifier },
  // This server-side key grants every operation in one tenant. Replace both hooks
  // with your application's identity and permission checks for multiple users.
  auth: { authenticate, authorize: () => true },
  onError: (error) =>
    console.error(
      'Durable Streams request failed',
      error instanceof Error ? error.name : 'unknown',
    ),
});

let maintenance: Promise<void> | undefined;
function hintMaintenance(): void {
  if (maintenance) return;
  maintenance = streams
    .maintain({ maxChunks: 2, timeBudgetMs: 1000 })
    .then(() => {})
    .catch(() => console.error('Append maintenance failed; the scheduled pass will retry'))
    .finally(() => {
      maintenance = undefined;
    });
  // Only the invocation starting the pass retains it. Cron recovers interrupted work.
  waitUntil(maintenance);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await streams.close();
  } finally {
    notifier.close();
    objects.close();
    await pool.end();
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void shutdown().catch(() => console.error('Durable Streams shutdown failed'));
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/' && request.method === 'GET') {
      return new Response('Durable Streams: /v1/stream/<path>; authenticated health: /health');
    }
    try {
      if (path === '/_maintenance') {
        // Neon strips client-supplied x-neon-* headers at deployed ingress.
        // This trust boundary is specific to Neon Functions; neon dev is local only.
        if (request.method !== 'POST' || !request.headers.has('x-neon-trigger-invocation-id')) {
          return new Response(null, { status: 401 });
        }
        const parsed = await parseTriggerDelivery(request);
        if (
          !parsed.ok ||
          parsed.invocation.type !== 'schedule' ||
          parsed.invocation.trigger.name !== MAINTENANCE_TRIGGER
        ) {
          return new Response(null, { status: 401 });
        }
        return Response.json(await streams.maintain({ maxChunks: 64, timeBudgetMs: 40_000 }));
      }
      if (path === '/health') {
        if (!authenticate(request)) return new Response(null, { status: 401 });
        const health = await streams.inspectHealth();
        return Response.json(health, {
          status: health.ready ? 200 : 503,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const response = await streams.fetch(request);
      if (response.ok && ['PUT', 'POST', 'DELETE'].includes(request.method)) hintMaintenance();
      return response;
    } catch (error) {
      console.error(
        'Durable Streams handler failed',
        error instanceof Error ? error.name : 'unknown',
      );
      return Response.json(
        { error: 'Durable Streams is unavailable; check initialization and Function logs' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  },
};
