import { desc } from "drizzle-orm";
import { db } from "@/lib/db";
import { messages } from "@/db/schema";

// The newest 200 messages, oldest first. Read from Postgres by the Next.js backend (same
// Drizzle + node-postgres setup as the function); live messages come over the WebSocket.
export async function GET() {
  const rows = await db
    .select()
    .from(messages)
    .orderBy(desc(messages.id))
    .limit(200);
  return Response.json({ messages: rows.reverse() });
}
