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
  try {
    await pool.query(
      "SELECT id, channel_id, author_id, body, created_at FROM messages LIMIT 0",
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "42703"
    ) {
      throw new Error(
        "Existing `messages` table has different columns. Link a new Neon project, or drop the table if an earlier version of this example created it.",
        { cause: error },
      );
    }
    throw error;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id integer NOT NULL,
      user_id text NOT NULL,
      CONSTRAINT channel_members_channel_id_user_id_pk PRIMARY KEY (channel_id, user_id)
    )
  `);
  try {
    await pool.query("SELECT channel_id, user_id FROM channel_members LIMIT 0");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "42703"
    ) {
      throw new Error(
        "Existing `channel_members` table has different columns. Link a new Neon project, or drop the table if an earlier version of this example created it.",
        { cause: error },
      );
    }
    throw error;
  }

  // backend/worker.ts reads channel 2 as support-bot, so make it a member
  await db
    .insert(channelMembers)
    .values({ channel_id: 2, user_id: "support-bot" })
    .onConflictDoNothing();

  console.log("Chat tables are ready.");
} finally {
  await pool.end();
}
