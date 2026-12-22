import { Database } from '@encore.dev/sdk/storage/postgres';

export const db = new Database('hello', { migrations: './migrations' });
