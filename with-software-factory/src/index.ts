import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { parseTriggerDelivery } from '@neon/functions/triggers';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from './env';
import { launch, log, task, tick } from './factory';
import { defaultBranch } from './github';
import * as jobs from './jobs';

const json = (payload: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
});

function server(): McpServer {
  const mcp = new McpServer({ name: 'neon-factory', version: '1.0.0' });

  mcp.registerTool(
    'list_jobs',
    {
      description:
        "List the factory's most recent jobs: Sentry fixes, issue and task changes, and pull request reviews.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    },
    async ({ limit }) => json(await jobs.recent(limit)),
  );

  mcp.registerTool(
    'get_job',
    {
      description: 'Get one job by key, with the tail of its log while it runs.',
      inputSchema: z.object({
        key: z.string().describe('For example issue:12, review:13, sentry:4567, or task:<id>.'),
      }),
    },
    async ({ key }) => {
      const job = await jobs.get(key);
      if (!job) return { ...json({ error: `No job ${key}.` }), isError: true };
      return json({ ...job, log: await log(job) });
    },
  );

  mcp.registerTool(
    'start_task',
    {
      description:
        'Start a coding agent on a request. It opens a pull request for review, which the factory then reviews.',
      inputSchema: z.object({
        request: z
          .string()
          .trim()
          .min(1)
          .describe('What to change. The first line becomes the job title.'),
      }),
    },
    async ({ request }) => {
      const job = await launch(
        task(`task:${randomUUID().slice(0, 8)}`, request, await defaultBranch()),
      );
      if (!job)
        return {
          ...json({
            error: 'The factory is running as many jobs as it allows. Try again when one finishes.',
          }),
          isError: true,
        };
      return json(job);
    },
  );

  return mcp;
}

const mcp = createMcpHandler(server, { onerror: (error) => console.error('[mcp]', error) });

function authorized(request: Request): boolean {
  const presented = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${env.function.FACTORY_TOKEN}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    // Any caller can reach this route; a tick only polls and is idempotent.
    if (pathname === '/tick' && request.method === 'POST') {
      const delivery = await parseTriggerDelivery(request);
      if (!delivery.ok) return Response.json({ error: delivery.error }, { status: 400 });
      return Response.json(await tick());
    }
    if (pathname === '/mcp') {
      if (!authorized(request)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
      return mcp.fetch(request);
    }
    if (pathname === '/') {
      return new Response('Software factory. POST /tick runs a pass; /mcp is the MCP server.');
    }
    return new Response('Not found', { status: 404 });
  },
};
