import { createHash, timingSafeEqual } from 'node:crypto';
import { createNeonRealtimeNotifier } from '@neon/durable-streams/neon';
import { createS3ChunkStorage } from '@neon/durable-streams/s3';
import { attachDatabasePool, waitUntil } from '@neon/functions';
import { parseTriggerDelivery } from '@neon/functions/triggers';
import {
  InProcessEventBus,
  MessageLayer,
  createApp,
  createPostgresDatabaseFromPool,
} from 'message-layer';
import { S3StorageAdapter } from 'message-layer/storage/s3';
import { createNeonDurableStreamsTransport } from 'message-layer/transports/neon-durable-streams';
import { Pool } from 'pg';

const DURABLE_STREAMS_SCHEMA = 'durable_streams';
const STREAMS_BUCKET = 'message-layer-streams';
const ARTIFACTS_BUCKET = 'message-layer-artifacts';
const STREAM_BASE_PATH = '/v1/stream';
const MAINTENANCE_TRIGGER = 'message-layer-maintenance';
const FLUSH_WAIT_MS = 2_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing Function configuration: ${name}`);
  return value;
}

const apiKey = required('MESSAGE_LAYER_API_KEY');
if (apiKey.length < 32 || apiKey.length > 1024) {
  throw new Error('MESSAGE_LAYER_API_KEY must contain 32-1024 characters');
}
const apiKeyDigest = createHash('sha256').update(apiKey).digest();

function matchesApiKey(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > 1024) return false;
  const supplied = createHash('sha256').update(candidate).digest();
  return timingSafeEqual(supplied, apiKeyDigest);
}

// This static key grants trusted server-side callers access to assert x-principal headers.
// Replace this check with verified user authentication before exposing the endpoint to untrusted clients.
function authenticate(request: Request): boolean {
  const authorization = request.headers.get('authorization');
  const headerKey = request.headers.get('x-api-key');

  if (authorization !== null && headerKey !== null) {
    if (!authorization.startsWith('Bearer ')) return false;
    return matchesApiKey(authorization.slice(7)) && matchesApiKey(headerKey);
  }
  if (authorization !== null) {
    if (!authorization.startsWith('Bearer ')) return false;
    return matchesApiKey(authorization.slice(7));
  }
  if (headerKey !== null) {
    return matchesApiKey(headerKey);
  }
  return false;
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

const s3Endpoint = required('AWS_ENDPOINT_URL_S3');
const s3Region = required('AWS_REGION');
const branchId = required('NEON_BRANCH_ID');
const realtimeUrl = required('NEON_REALTIME_URL');
const realtimeSecret = required('NEON_REALTIME_SECRET');
const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1));

const objects = createS3ChunkStorage({
  endpoint: s3Endpoint,
  region: s3Region,
  bucket: STREAMS_BUCKET,
});

const artifactStorage = new S3StorageAdapter({
  endpoint: s3Endpoint,
  region: s3Region,
  bucket: ARTIFACTS_BUCKET,
  forcePathStyle: true,
});

const notifier = createNeonRealtimeNotifier({
  url: realtimeUrl,
  secret: realtimeSecret,
  db: databaseName,
  onError: () => console.error('Realtime delivery interrupted; durable replay remains available'),
});

type Runtime = {
  readonly httpApp: ReturnType<typeof createApp>;
  readonly service: MessageLayer;
  readonly transport: ReturnType<typeof createNeonDurableStreamsTransport>;
};

let runtimePromise: Promise<Runtime> | null = null;

function getRuntime(): Promise<Runtime> {
  if (runtimePromise !== null) return runtimePromise;

  runtimePromise = (async () => {
    const db = await createPostgresDatabaseFromPool(pool, {
      closePool: false,
      initializeSchema: false,
    });
    const bus = new InProcessEventBus((message) => console.error(message));
    const service = new MessageLayer(db, { bus, storage: artifactStorage });
    const httpApp = createApp(service);
    const transport = createNeonDurableStreamsTransport({
      pool,
      service,
      bus,
      schema: DURABLE_STREAMS_SCHEMA,
      environmentId: branchId,
      basePath: STREAM_BASE_PATH,
      storage: { objects },
      live: { notifier },
      onError: (error) =>
        console.error(
          'Durable Streams request failed',
          error instanceof Error ? error.name : 'unknown',
        ),
    });

    return { httpApp, service, transport };
  })().catch((error) => {
    runtimePromise = null;
    throw error;
  });

  return runtimePromise;
}

async function isCoreSchemaReady(): Promise<boolean> {
  try {
    await pool.query('SELECT 1 FROM organizations LIMIT 1');
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '42P01') {
      return false;
    }
    throw error;
  }
}

let maintenance: Promise<void> | undefined;
function hintMaintenance(transport: Runtime['transport']): void {
  if (maintenance) return;
  maintenance = transport
    .maintain({ maxChunks: 2, timeBudgetMs: 1000 })
    .then(() => {})
    .catch(() => console.error('Append maintenance failed; the scheduled pass will retry'))
    .finally(() => {
      maintenance = undefined;
    });
  // Only the invocation starting the pass retains it. Cron recovers interrupted work.
  waitUntil(maintenance);
}

async function flushMirroredEvents(transport: Runtime['transport']): Promise<void> {
  const flushPromise = transport
    .flush()
    .catch(() => console.error('Durable Streams mirror flush failed'));
  waitUntil(flushPromise);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      flushPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FLUSH_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    if (runtimePromise !== null) {
      const runtime = await runtimePromise.catch(() => null);
      if (runtime !== null) {
        try {
          await runtime.transport.close();
        } finally {
          await runtime.httpApp.dispose();
          await runtime.service.dispose();
        }
      }
    }
  } finally {
    notifier.close();
    objects.close();
    await pool.end();
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void shutdown().catch(() => console.error('message-layer shutdown failed'));
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/' && request.method === 'GET') {
      return new Response(
        'message-layer with Durable Streams: /v1/* API, /v1/stream/streams/<streamId> replay/SSE, authenticated /health',
      );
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
        const { transport } = await getRuntime();
        return Response.json(await transport.maintain({ maxChunks: 64, timeBudgetMs: 40_000 }));
      }

      if (path === '/health') {
        if (!authenticate(request)) return new Response(null, { status: 401 });
        if (request.method !== 'GET') return new Response(null, { status: 405 });
        const { transport } = await getRuntime();
        const [coreSchemaReady, durableStreams] = await Promise.all([
          isCoreSchemaReady(),
          transport.inspectHealth(),
        ]);
        const ready = coreSchemaReady && durableStreams.ready;
        return Response.json(
          { ready, coreSchemaReady, durableStreams },
          {
            status: ready ? 200 : 503,
            headers: { 'Cache-Control': 'no-store' },
          },
        );
      }

      if (path === STREAM_BASE_PATH || path.startsWith(`${STREAM_BASE_PATH}/`)) {
        if (!authenticate(request)) return new Response(null, { status: 401 });
        const { transport } = await getRuntime();
        return await transport.fetch(request);
      }

      if (path === '/v1' || path.startsWith('/v1/')) {
        if (!authenticate(request)) return new Response(null, { status: 401 });
        const { httpApp, transport } = await getRuntime();
        const response = await httpApp.fetch(request);
        if (response.ok && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
          await flushMirroredEvents(transport);
          hintMaintenance(transport);
        }
        return response;
      }

      return new Response(null, { status: 404 });
    } catch (error) {
      console.error(
        'message-layer handler failed',
        error instanceof Error ? error.name : 'unknown',
      );
      return Response.json(
        { error: 'message-layer is unavailable; check initialization and Function logs' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  },
};
