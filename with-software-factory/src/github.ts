import { z } from 'zod';
import { env } from './env';

const Issue = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  user: z.object({ login: z.string() }),
  pull_request: z.unknown().optional(),
});

const Pull = Issue.extend({ base: z.object({ ref: z.string() }) });

const Created = z.object({ number: z.number(), html_url: z.string() });

async function github<T>(
  schema: z.ZodType<T>,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = init.method ?? 'GET';
  const response = await fetch(`https://api.github.com/repos/${env.function.GITHUB_REPO}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env.function.GITHUB_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!response.ok)
    throw new Error(
      `GitHub ${method} ${path} returned ${response.status}: ${await response.text()}`,
    );
  return schema.parse(await response.json());
}

// Anyone can open an issue or a pull request on a public repo. Agents run with a write token, so only authors who can push start jobs.
async function byPushers<T extends { user: { login: string } }>(items: T[]): Promise<T[]> {
  const pushers = new Set<string>();
  for (const login of new Set(items.map((item) => item.user.login))) {
    const { permission } = await github(
      z.object({ permission: z.string() }),
      `/collaborators/${encodeURIComponent(login)}/permission`,
    );
    if (permission === 'admin' || permission === 'write') pushers.add(login);
  }
  return items.filter((item) => pushers.has(item.user.login));
}

export async function defaultBranch(): Promise<string> {
  return (await github(z.object({ default_branch: z.string() }), '')).default_branch;
}

// The 100 most recent of each.
export async function openIssues() {
  const issues = await github(z.array(Issue), '/issues?state=open&per_page=100');
  return byPushers(issues.filter((issue) => !issue.pull_request));
}

export async function openPulls() {
  return byPushers(await github(z.array(Pull), '/pulls?state=open&per_page=100'));
}

export async function createPull(branch: string, title: string, body: string) {
  return github(Created, '/pulls', {
    method: 'POST',
    body: { head: branch, base: await defaultBranch(), title, body },
  });
}

export async function mergePull(pull: number): Promise<void> {
  await github(z.object({ merged: z.literal(true) }), `/pulls/${pull}/merge`, {
    method: 'PUT',
    body: { merge_method: 'squash' },
  });
}

export async function comment(issue: number, body: string): Promise<string> {
  return (
    await github(Created.pick({ html_url: true }), `/issues/${issue}/comments`, {
      method: 'POST',
      body: { body },
    })
  ).html_url;
}
