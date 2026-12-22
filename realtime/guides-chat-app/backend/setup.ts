// Not from the guides. `npm run db:setup` runs this to create the tables
import "./load-env";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { channelMembers } from "./schema";

if (!process.env.DATABASE_URL) {
  throw new Error(
    "Missing DATABASE_URL. Run `neon deploy` (or `neon env pull`) first.",
  );
}

const pool = new Pool({
  // Neon URLs say sslmode=require. Asking pg for verify-full keeps today's checks and skips its warning
  connectionString: process.env.DATABASE_URL.replace(
    "sslmode=require",
    "sslmode=verify-full",
  ),
});
const db = drizzle(pool);

async function assertColumns(table: string, expected: readonly string[]) {
  const { rows } = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
    [table],
  );
  const actual = rows
    .map((column) => column.column_name)
    .sort()
    .join(",");
  if (actual !== [...expected].sort().join(",")) {
    throw new Error(
      `Existing \`${table}\` table has different columns. Link a new Neon project, or drop the table if an earlier version of this example created it.`,
    );
  }
}

try {
  // Keep the columns in sync with backend/schema.ts
  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id uuid PRIMARY KEY,
      channel_id integer NOT NULL,
      author_id text NOT NULL,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await assertColumns("messages", [
    "id",
    "channel_id",
    "author_id",
    "body",
    "created_at",
  ]);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id integer NOT NULL,
      user_id text NOT NULL,
      CONSTRAINT channel_members_channel_id_user_id_pk PRIMARY KEY (channel_id, user_id)
    )
  `);
  await assertColumns("channel_members", ["channel_id", "user_id"]);

  // backend/worker.ts reads channel 2 as support-bot, so make it a member
  await db
    .insert(channelMembers)
    .values({ channel_id: 2, user_id: "support-bot" })
    .onConflictDoNothing();

  console.log("Chat tables are ready.");
} finally {
  await pool.end();
}
