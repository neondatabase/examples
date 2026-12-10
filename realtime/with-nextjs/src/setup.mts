import "./lib/load-env";

import { Pool } from "pg";

if (!process.env.DATABASE_URL) {
  throw new Error(
    "Missing DATABASE_URL. Run `neon deploy` (first time) or `neon env pull`.",
  );
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  // Keep the columns and the index in sync with src/lib/schema.ts.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS realtime_next_todos (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      title text NOT NULL,
      completed boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  try {
    await pool.query(
      "SELECT id, user_id, title, completed, created_at FROM realtime_next_todos LIMIT 0",
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "42703"
    ) {
      throw new Error(
        "Existing `realtime_next_todos` table has different columns. Link a new Neon project, or drop the table if an earlier version of this example created it.",
        { cause: error },
      );
    }
    throw error;
  }
  await pool.query(`
    CREATE INDEX IF NOT EXISTS realtime_next_todos_user_id_created_at_idx
      ON realtime_next_todos (user_id, created_at)
  `);
  console.log("Realtime todo table is ready.");
} finally {
  await pool.end();
}
