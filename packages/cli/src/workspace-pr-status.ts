import { execFileSync } from 'node:child_process';
import { PrivacyGuard, PullRequestUrlSchema, WorkspacePrStatus, WorkspacePrStatusSchema } from '@synapse-mcp/core';
import { z } from 'zod';
import { loadSynapseConfig, resolveToken } from './commands.js';

const privacy = new PrivacyGuard('metadata-only');
const display = (value: string) => privacy.sanitizeText(value).replace(/\s+/g, ' ').slice(0, 250)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('@', '&#64;')
  .replace(/[\\[\]()`*_~!]/g, '\\$&');

export function formatWorkspacePrStatus(status: WorkspacePrStatus): string {
  const section = (title: string, rows: string[]) => [
    `### ${title}`, '', ...rows.slice(0, 25).map((row) => `- ${row}`),
    ...(rows.length > 25 ? [`- ${rows.length - 25} more`] : []),
    ...(rows.length ? [] : ['None']), '',
  ];
  const claims = [...new Set(status.claims.map((claim) => `${display(claim.file)} · ${display(claim.member)} · ${display(claim.branch)}`))];
  const labels = { open: 'Waiting', in_progress: 'In progress', pending_approval: 'Awaiting sign-off', done: 'Complete', rejected: 'Rejected' };
  const byRepo = new Map<string, WorkspacePrStatus['handoffs']>();
  for (const task of status.handoffs) byRepo.set(task.repo, [...(byRepo.get(task.repo) ?? []), task]);
  const readiness = [...byRepo].sort(([a], [b]) => a.localeCompare(b)).map(([repo, tasks]) => {
    const done = tasks.filter((task) => task.status === 'done').length;
    const remaining = Object.entries(labels).flatMap(([key, label]) => {
      const count = key === 'done' ? 0 : tasks.filter((task) => task.status === key).length;
      return count ? [`${count} ${label.toLowerCase()}`] : [];
    });
    return [`${display(repo)} · ${done}/${tasks.length} handoffs complete`, ...remaining].join(' · ');
  });
  const handoffs = status.handoffs.map((task) => {
    const progress = task.checklist?.total ? `${task.checklist.verified}/${task.checklist.total} checks complete` : undefined;
    const next = task.status !== 'done' && task.checklist?.next ? `Next — ${display(task.checklist.next)}` : undefined;
    return [display(task.repo), display(task.title), labels[task.status], progress, next].filter(Boolean).join(' · ');
  });
  return ['## Synapse workspace status', '',
    ...section('Active claims on changed paths', claims),
    ...section('Pending contract approvals', status.approvals.map(display)),
    ...section('Consumer handoff readiness', readiness),
    ...section('Related repository handoffs', handoffs),
  ].join('\n');
}

function githubRemote(cwd: string, remote: string): string | undefined {
  const target = execFileSync('git', ['remote', 'get-url', '--', remote], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const scp = /^git@github\.com:([^\s]+)$/.exec(target);
  if (scp) return scp[1]?.replace(/\.git$/i, '').toLowerCase();
  try {
    const url = new URL(target);
    if (url.hostname.toLowerCase() === 'github.com') return url.pathname.slice(1).replace(/\.git$/i, '').toLowerCase();
  } catch {
    return undefined;
  }
}

function github(cwd: string, args: string[], input?: object): unknown {
  const result = execFileSync('gh', ['api', '--hostname', 'github.com', ...args], {
    cwd, encoding: 'utf8', input: input ? JSON.stringify(input) : undefined,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(result);
}

export async function workspacePrStatus(options: { cwd: string; url: string; remote?: string; publish?: boolean }) {
  const cfg = loadSynapseConfig(options.cwd);
  if (!cfg.workspaceId) throw new Error('Run this in a checkout connected to a Synapse workspace.');
  const sourcePr = PullRequestUrlSchema.parse(options.url);
  const [owner, repo, , number] = new URL(sourcePr).pathname.slice(1).split('/');
  const repository = `${owner}/${repo}`;
  if (githubRemote(options.cwd, options.remote ?? 'origin') !== repository) {
    throw new Error('The pull request repository must match the GitHub remote for this checkout.');
  }
  const endpoint = `repos/${repository}`;
  const pages = z.array(z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })))
    .parse(github(options.cwd, [`${endpoint}/pulls/${number}/files?per_page=100`, '--paginate', '--slurp']));
  const files = [...new Set(pages.flatMap((page) => page.flatMap((file) =>
    file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
  )))];
  const token = resolveToken(cfg, 'agent');
  const response = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/api/v1/pr-status`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sourcePr, files }), signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Synapse returned HTTP ${response.status} while reading PR status`);
  const cap = pages.reduce((total, page) => total + page.length, 0) >= 3000
    ? '\nGitHub may have truncated the changed file list.\n' : '';
  const markdown = formatWorkspacePrStatus(WorkspacePrStatusSchema.parse(await response.json())) + cap;
  if (!options.publish) return { markdown };

  const marker = `<!-- synapse-workspace-status:${cfg.workspaceId}:${cfg.projectId} -->`;
  const comments = `${endpoint}/issues/${number}/comments`;
  const user = z.object({ id: z.number() }).parse(github(options.cwd, ['user']));
  const history = z.array(z.array(z.object({ id: z.number(), body: z.string().nullable(), user: z.object({ id: z.number() }).nullable() })))
    .parse(github(options.cwd, [`${comments}?per_page=100`, '--paginate', '--slurp'])).flat();
  const previous = history.find((comment) => comment.user?.id === user.id && comment.body?.startsWith(`${marker}\n`));
  const request = previous ? [`${endpoint}/issues/comments/${previous.id}`, '--method', 'PATCH'] : [comments, '--method', 'POST'];
  const result = z.object({ html_url: z.string() }).parse(github(options.cwd, [...request, '--input', '-'], { body: `${marker}\n${markdown}` }));
  return { markdown, commentUrl: result.html_url };
}
