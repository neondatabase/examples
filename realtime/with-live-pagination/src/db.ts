import './load-env';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env.local');
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = drizzle(pool);
