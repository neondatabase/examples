import './load-env';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { parse as parsePostgresConnectionString } from 'pg-connection-string';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL in .env.local');
const databaseName = parsePostgresConnectionString(databaseUrl).database;
if (!databaseName) throw new Error('DATABASE_URL must include a database name');
export const postgresDatabaseName = databaseName;
export const pool = new Pool({ connectionString: databaseUrl });
export const db = drizzle(pool);
