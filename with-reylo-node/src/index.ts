import { neon } from '@neondatabase/serverless';
import dueDate from './due_date.sql';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Missing DATABASE_URL');

const sql = neon(databaseUrl);
const invoice = await dueDate.run(sql, { issued: '2026-01-15', days: 30 });
console.log(invoice.due_date);
