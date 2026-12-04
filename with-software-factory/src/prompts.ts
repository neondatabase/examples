import { env } from './env';

const repo = env.function.GITHUB_REPO;

const finish = `Install dependencies and run the repository's typecheck, lint, build, and tests if it has them, and fix what fails. Do not commit or push; the factory does that.

End with the pull request description and nothing else: a short title on the first line (no Markdown), a blank line, then what changed and how you verified it.`;

export function change(request: string): string {
  return `You are a coding agent working in a clone of ${repo}. Read its AGENTS.md and README.md first.

Implement this request:

${request}

${finish}`;
}

export function fix(title: string, permalink: string, event: string): string {
  return `You are a coding agent working in a clone of ${repo}. Read its AGENTS.md and README.md first.

Production raised this error, reported by Sentry at ${permalink}:

${title}

Its latest event, as JSON:

${event}

Find the root cause in this repository and fix it with the smallest correct change. The fix merges without review, so change nothing else. If the error does not come from this repository's code, change nothing and explain why.

${finish}`;
}

export const REVIEWERS = ['security', 'ux', 'engineering'] as const;
export type Reviewer = (typeof REVIEWERS)[number];

export const reviewers: Record<Reviewer, { title: string; focus: string }> = {
  security: {
    title: 'Security review',
    focus:
      'security: vulnerabilities the change introduces, such as missing authentication or authorization, unvalidated input at a trust boundary, injection, secrets in code or logs, and data exposed to the wrong user',
  },
  ux: {
    title: 'User experience review',
    focus:
      'user experience: what a user sees and does after this change, including copy, loading, empty, and error states, accessibility, and flows that now break',
  },
  engineering: {
    title: 'Engineering review',
    focus:
      'engineering: correctness, error handling, tests, readability, and anything the change adds that the request did not need',
  },
};

export function review(reviewer: Reviewer, pull: number, title: string, base: string): string {
  return `You are reviewing pull request #${pull} "${title}" in ${repo}. Its head is checked out; \`git diff origin/${base}...HEAD\` shows the change.

Review it for ${reviewers[reviewer].focus}. Judge only that, and only what this pull request changes. Do not modify any files.

Reply with the review in Markdown and nothing else: each finding with its file and line, why it matters, and the fix, most severe first. If there is nothing to fix, reply "No findings."`;
}
