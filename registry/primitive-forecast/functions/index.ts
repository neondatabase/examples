import { timingSafeEqual } from 'node:crypto';
import { attachDatabasePool } from '@neon/functions';
import { Jobs } from '@primitivesystemsdev/sdk';
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL?.replace('sslmode=require', 'sslmode=verify-full'),
  max: 5,
});
attachDatabasePool(pool);

type Forecast = { stock: number; submission_key: string; run_id: string | null };

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function handle(request: Request) {
  const token = process.env.FORECAST_TOKEN;
  const apiKey = process.env.JOBS_API_KEY;
  const baseUrl = process.env.JOBS_API_URL;
  if (!token || token.length < 32 || !apiKey || !baseUrl || !process.env.DATABASE_URL) {
    return reply({ error: 'Configure the forecast function first.' }, 503);
  }
  const auth = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
    return reply({ error: 'Unauthorized' }, 401);
  }

  const path = new URL(request.url).pathname;
  const match = /^\/forecasts\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(path);
  if (!match) return reply({ error: 'Use /forecasts/<lowercase UUID>.' }, 404);
  if (request.method !== 'POST' && request.method !== 'GET') {
    return reply({ error: 'Use POST or GET.' }, 405);
  }

  const id = match[1];
  let stock: number | undefined;
  if (request.method === 'POST') {
    const input: unknown = await request.json().catch(() => null);
    if (
      !input ||
      typeof input !== 'object' ||
      !('stock' in input) ||
      typeof input.stock !== 'number' ||
      !Number.isInteger(input.stock) ||
      input.stock < 0 ||
      input.stock > 600 ||
      Object.keys(input).length !== 1
    ) {
      return reply({ error: 'Send {"stock": 300} with an integer from 0 to 600.' }, 400);
    }
    stock = input.stock;
    // Commit the key before the network call. Even concurrent retries use the winner's key.
    await pool.query(
      'INSERT INTO stock_forecasts (id, stock) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [id, stock],
    );
  }

  const {
    rows: [forecast],
  } = await pool.query<Forecast>(
    'SELECT stock, submission_key, run_id FROM stock_forecasts WHERE id = $1',
    [id],
  );
  if (!forecast) return reply({ error: 'Unknown forecast.' }, 404);
  if (stock !== undefined && forecast.stock !== stock) {
    return reply({ error: 'This request already has a different stock level.' }, 409);
  }

  const jobs = new Jobs({ apiKey, baseUrl, retries: 0, timeoutMs: 5000 });
  if (request.method === 'GET') {
    if (!forecast.run_id) return reply({ id, status: 'unconfirmed' }, 202);
    const run = await jobs.runs.get(forecast.run_id);
    if (run.id !== forecast.run_id || run.job !== 'inventory') {
      return reply({ error: 'Unexpected inventory run.' }, 502);
    }
    return reply({
      id,
      runId: run.id,
      status: run.status,
      output: run.status === 'succeeded' ? run.output : undefined,
    });
  }

  if (forecast.run_id) return reply({ id, runId: forecast.run_id }, 202);
  const run = await jobs.runs.create('inventory', {
    input: { stock: forecast.stock, seed: 41, trials: 100000 },
    idempotencyKey: 'inventory/' + forecast.submission_key,
  });
  if (run.job !== 'inventory' || typeof run.id !== 'string' || !run.id) {
    return reply({ error: 'Unexpected inventory receipt.' }, 502);
  }
  const saved = await pool.query(
    'UPDATE stock_forecasts SET run_id = $2 WHERE id = $1 AND (run_id IS NULL OR run_id = $2)',
    [id, run.id],
  );
  if (saved.rowCount !== 1) return reply({ error: 'Check the stored receipt.' }, 409);
  return reply({ id, runId: run.id }, 202);
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      return await handle(request);
    } catch {
      return reply({ error: 'Could not confirm the forecast. Check the same ID with GET.' }, 503);
    }
  },
};
