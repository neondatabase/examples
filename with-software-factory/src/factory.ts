import * as github from './github';
import * as jobs from './jobs';
import type { Job, Kind } from './jobs';
import * as prompts from './prompts';
import { REVIEWERS, reviewers } from './prompts';
import * as sandbox from './sandbox';
import * as sentry from './sentry';

// Shorter than the VM's one-hour lifetime, so a timed-out job's VM still exists to delete.
const TIMEOUT_MS = 50 * 60_000;

type Plan = { ref: string; agents: sandbox.Agent[]; branch?: string };

export type Signal = {
  key: string;
  kind: Kind;
  title: string;
  data: Job['data'];
  plan: () => Promise<Plan>;
};

const branch = (key: string) => `factory/${key.replace(':', '-')}`;
const agents = (job: Job) => (job.kind === 'review' ? [...REVIEWERS] : ['agent']);

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === '') throw new Error(`job has no ${what}`);
  return value;
}

/** A change that ends in a pull request for review: a GitHub issue, or a task from the MCP server. */
export function task(key: string, request: string, base: string, data: Job['data'] = {}): Signal {
  const [title = request] = request.split('\n');
  return {
    key,
    kind: 'change',
    title: title.slice(0, 200),
    data,
    plan: async () => ({
      ref: base,
      branch: branch(key),
      agents: [{ name: 'agent', prompt: prompts.change(request) }],
    }),
  };
}

async function signals(): Promise<Signal[]> {
  const [base, errors, issues, pulls] = await Promise.all([
    github.defaultBranch(),
    sentry.unresolvedIssues(),
    github.openIssues(),
    github.openPulls(),
  ]);
  const fixes = errors.map((error): Signal => {
    const key = `sentry:${error.id}`;
    return {
      key,
      kind: 'fix',
      title: error.title,
      data: { sentry: error.id, permalink: error.permalink },
      plan: async () => ({
        ref: base,
        branch: branch(key),
        agents: [
          {
            name: 'agent',
            prompt: prompts.fix(error.title, error.permalink, await sentry.latestEvent(error.id)),
          },
        ],
      }),
    };
  });
  const changes = issues.map((issue) =>
    task(`issue:${issue.number}`, `${issue.title}\n\n${issue.body ?? ''}`, base, {
      issue: issue.number,
    }),
  );
  const reviews = pulls.map((pull): Signal => ({
    key: `review:${pull.number}`,
    kind: 'review',
    title: pull.title,
    data: { pull: pull.number },
    plan: async () => ({
      ref: `pull/${pull.number}/head`,
      agents: REVIEWERS.map((name) => ({
        name,
        prompt: prompts.review(name, pull.number, pull.title, pull.base.ref),
      })),
    }),
  }));
  return [...fixes, ...changes, ...reviews];
}

/** Claims the signal's job and boots its VM. Returns undefined when the signal already has a job or the factory is full. */
export async function launch(signal: Signal): Promise<Job | undefined> {
  const job = await jobs.claim(signal.key, signal.kind, signal.title, signal.data);
  if (!job) return undefined;
  try {
    const { ref, agents, branch } = await signal.plan();
    await jobs.setVm(job.key, await sandbox.start(ref, agents, branch));
  } catch (error) {
    console.error(`[factory] ${job.key} did not start`, error);
    await jobs.finish(job.key, 'failed', `did not start: ${error}`);
  }
  return jobs.get(job.key);
}

async function publish(job: Job, outcome: sandbox.Outcome): Promise<string> {
  if (!outcome.ok) throw new Error(`the job script failed:\n${outcome.log}`);
  if (job.kind === 'review') {
    const pull = need(job.data.pull, 'pull request');
    const urls = [];
    for (const name of REVIEWERS)
      urls.push(
        await github.comment(
          pull,
          `### ${reviewers[name].title}\n\n${need(outcome.outputs[name], `${name} review`)}`,
        ),
      );
    return urls.join('\n');
  }
  const message = need(outcome.outputs.agent, 'agent output');
  if (!outcome.pushed) return `No changes. ${message}`;
  const [title = job.title, ...body] = message.split('\n');
  const source =
    job.kind === 'fix'
      ? `Fixes ${job.data.permalink}`
      : job.data.issue
        ? `Closes #${job.data.issue}`
        : '';
  const pull = await github.createPull(
    branch(job.key),
    title,
    `${body.join('\n').trim()}\n\n${source}`.trim(),
  );
  if (job.kind === 'fix') {
    try {
      await github.mergePull(pull.number);
      await sentry.resolve(need(job.data.sentry, 'Sentry issue'));
    } catch (error) {
      throw new Error(`${pull.html_url}: ${error}`);
    }
  }
  return pull.html_url;
}

async function sync(job: Job): Promise<void> {
  if (Date.now() - job.created_at.getTime() > TIMEOUT_MS) {
    await jobs.finish(job.key, 'failed', `timed out in ${job.status}`);
    if (job.vm_id) await sandbox.stop(job.vm_id);
    return;
  }
  if (job.status !== 'running' || !job.vm_id) return;
  const outcome = await sandbox.outcome(job.vm_id, agents(job));
  if (!outcome || !(await jobs.take(job.key))) return;
  try {
    await jobs.finish(job.key, 'done', await publish(job, outcome));
  } catch (error) {
    await jobs.finish(job.key, 'failed', String(error));
  }
  await sandbox.stop(job.vm_id);
}

/** One pass, every minute: publish finished jobs, then start jobs for new signals, Sentry errors first. */
export async function tick(): Promise<{ started: string[] }> {
  for (const job of await jobs.active()) {
    await sync(job).catch((error) => console.error(`[factory] ${job.key} did not sync`, error));
  }
  const started: string[] = [];
  for (const signal of await signals()) {
    const job = await launch(signal);
    if (job) started.push(job.key);
  }
  return { started };
}

export function log(job: Job): Promise<string> | undefined {
  return job.status === 'running' && job.vm_id ? sandbox.log(job.vm_id) : undefined;
}
