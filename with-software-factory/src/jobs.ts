import { attachDatabasePool } from '@neon/functions';
import { Pool } from 'pg';
import { env } from './env';

export type Kind = 'change' | 'fix' | 'review';

export type Job = {
  key: string;
  kind: Kind;
  title: string;
  data: { issue?: number; pull?: number; sentry?: string; permalink?: string };
  status: 'running' | 'publishing' | 'done' | 'failed';
  vm_id: string | null;
  result: string | null;
  created_at: Date;
  finished_at: Date | null;
};

const MAX_RUNNING = 3;

const pool = new Pool({ connectionString: env.postgres.databaseUrl, max: 5 });
attachDatabasePool(pool);

let schema: Promise<unknown> | undefined;

async function query<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  schema ??= pool
    .query(
      `
    CREATE TABLE IF NOT EXISTS jobs (
      key text PRIMARY KEY,
      kind text NOT NULL,
      title text NOT NULL,
      data jsonb NOT NULL DEFAULT '{}',
      status text NOT NULL DEFAULT 'running',
      vm_id text,
      result text,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz
    )`,
    )
    .catch((error: unknown) => {
      // A failed attempt must not stay cached, or every later query in this isolate fails.
      schema = undefined;
      throw error;
    });
  await schema;
  return (await pool.query<T>(sql, params)).rows;
}

/**
 * Creates the job for a signal, or returns undefined when the signal already has one or
 * MAX_RUNNING jobs are active. The primary key makes each signal start one job, however often it is seen.
 */
export async function claim(
  key: string,
  kind: Kind,
  title: string,
  data: Job['data'],
): Promise<Job | undefined> {
  const [job] = await query<Job>(
    `INSERT INTO jobs (key, kind, title, data)
     SELECT $1, $2, $3, $4
     WHERE (SELECT count(*) FROM jobs WHERE status IN ('running', 'publishing')) < $5
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [key, kind, title, data, MAX_RUNNING],
  );
  return job;
}

export async function setVm(key: string, vmId: string): Promise<void> {
  await query(`UPDATE jobs SET vm_id = $2 WHERE key = $1`, [key, vmId]);
}

export function active(): Promise<Job[]> {
  return query<Job>(
    `SELECT * FROM jobs WHERE status IN ('running', 'publishing') ORDER BY created_at`,
  );
}

// Only one tick publishes a job, even when two ticks overlap.
export async function take(key: string): Promise<boolean> {
  const rows = await query(
    `UPDATE jobs SET status = 'publishing' WHERE key = $1 AND status = 'running' RETURNING key`,
    [key],
  );
  return rows.length === 1;
}

export async function finish(
  key: string,
  status: 'done' | 'failed',
  result: string,
): Promise<void> {
  await query(`UPDATE jobs SET status = $2, result = $3, finished_at = now() WHERE key = $1`, [
    key,
    status,
    result,
  ]);
}

export function recent(limit: number): Promise<Job[]> {
  return query<Job>(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT $1`, [limit]);
}

export async function get(key: string): Promise<Job | undefined> {
  const [job] = await query<Job>(`SELECT * FROM jobs WHERE key = $1`, [key]);
  return job;
}
