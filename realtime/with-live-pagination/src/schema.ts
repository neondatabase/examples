import { boolean, integer, pgTable, text } from 'drizzle-orm/pg-core';

export const todos = pgTable('pagination_demo_tasks', {
  id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
  workspaceId: integer('workspace_id').notNull(),
  title: text('title').notNull(),
  category: text('category').notNull(),
  completed: boolean('completed').notNull().default(false),
});

export type TodoFilter = 'all' | 'open' | 'done';
