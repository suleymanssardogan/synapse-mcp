import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AgentHandoff, GitHubRepoSchema, LinkedPullRequest, LinkedPullRequestSchema, PullRequestUrlSchema, StoragePort, SynapseError } from '@synapse-mcp/core';

export const githubRepoKey = (repo: string) => `github-repo:${repo}`;
export const githubRepoFromPr = (url: string) => new URL(url).pathname.split('/').slice(1, 3).join('/');

export async function readGitHubPullRequest(value: string, token?: string, fetcher: typeof fetch = fetch): Promise<LinkedPullRequest> {
  const url = PullRequestUrlSchema.parse(value);
  const repo = githubRepoFromPr(url);
  const number = new URL(url).pathname.split('/').at(-1)!;
  try {
    const response = await fetcher(`https://api.github.com/repos/${repo}/pulls/${number}`, {
      headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    const pr = z.object({ state: z.enum(['open', 'closed']), merged: z.boolean(), merged_at: z.iso.datetime().nullable(),
      head: z.object({ ref: z.string().min(1), repo: z.object({ full_name: GitHubRepoSchema }).nullable() }) }).parse(await response.json());
    return LinkedPullRequestSchema.parse({ url, state: pr.merged ? 'merged' : pr.state,
      headBranch: pr.head.ref, headRepo: pr.head.repo?.full_name, checkedAt: new Date().toISOString(), mergedAt: pr.merged_at ?? undefined });
  } catch {
    throw new SynapseError('GITHUB_UNAVAILABLE', 'Could not read the linked GitHub pull request', 502);
  }
}

export function startPullRequestPolling(options: {
  app: FastifyInstance; storage: StoragePort; repos: string[]; interval: number;
  configuredRepo: (repo: string) => string | undefined;
  read: (url: string) => Promise<LinkedPullRequest>;
  publish: (task: AgentHandoff) => void;
}): void {
  let cursor = 0;
  let closed = false;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || closed) return;
    busy = true;
    try {
      const tasks = options.repos.flatMap((repo) => options.storage.listTrackedHandoffPullRequests(repo)).filter((task) =>
        githubRepoFromPr(task.workPullRequest!.url) === options.configuredRepo(task.projectId));
      const ordered = [...tasks.slice(cursor), ...tasks.slice(0, cursor)];
      cursor = tasks.length ? (cursor + 3) % tasks.length : 0;
      for (const task of ordered.slice(0, 3)) {
        if (closed) break;
        try {
          const pullRequest = await options.read(task.workPullRequest!.url);
          if (closed || githubRepoFromPr(pullRequest.url) !== options.configuredRepo(task.projectId)) continue;
          const updated = options.storage.setHandoffPullRequest(task.projectId, task.id, task.version, pullRequest);
          if (updated.version !== task.version) options.publish(updated);
        } catch {
          // Keep the last confirmed status. The next round can retry failed or concurrently changed items.
        }
      }
    } catch (err) {
      options.app.log.warn(err, 'Could not read tracked pull requests');
    } finally {
      busy = false;
    }
  }, options.interval);
  timer.unref();
  options.app.addHook('onClose', async () => { closed = true; clearInterval(timer); });
}
