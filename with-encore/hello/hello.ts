import { run } from '@encore.dev/sdk';
import { secret } from '@encore.dev/sdk/config';
import express from 'express';
import { db } from './db.ts';

interface Message {
  id: string;
  text: string;
  created_at: Date;
}

const app = express();
const token = secret('ApiToken');

app.use((req, res, next) => {
  if (!token() || req.get('authorization') !== `Bearer ${token()}`) {
    res.sendStatus(401);
    return;
  }
  next();
});

app.use(express.json({ limit: '16kb' }));

app.post('/messages', async (req, res) => {
  const text = req.body?.text;
  if (typeof text !== 'string' || !text.trim()) {
    res.status(400).json({ error: 'Provide a nonempty text field' });
    return;
  }
  const row = await db.queryRow<Message>`
    INSERT INTO messages (text) VALUES (${text})
    RETURNING id::text AS id, text, created_at
  `;
  if (!row) throw new Error('Failed to create message');
  res.status(201).json(row);
});

app.get('/messages', async (_req, res) => {
  const messages = await db.queryAll<Message>`
    SELECT id::text AS id, text, created_at FROM messages
    ORDER BY created_at DESC, messages.id DESC LIMIT 50
  `;
  res.json({ messages });
});

app.get('/version', async (_req, res) => {
  const row = await db.queryRow<{ version: string }>`SELECT version()`;
  res.json(row);
});

await run(app);
