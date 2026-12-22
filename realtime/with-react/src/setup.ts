import "./load-env.js";

import { sql } from "drizzle-orm";

import { db, pool } from "./db.js";
import { todos } from "./schema.js";

try {
  // Keep the columns in sync with src/schema.ts.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS realtime_todos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title text NOT NULL,
      completed boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const { rows } = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'realtime_todos'",
  );
  const columns = rows
    .map((column) => column.column_name)
    .sort()
    .join(",");
  if (columns !== "completed,created_at,id,title") {
    throw new Error(
      "Existing `realtime_todos` table has different columns. Link a new Neon project, or drop the table if an earlier version of this example created it.",
    );
  }
  await db.execute(sql`
    insert into ${todos} (title)
    select 'Open this app in another tab'
    where not exists (select 1 from ${todos})
  `);
  console.log("Realtime todo table is ready.");
} finally {
  await pool.end();
}
