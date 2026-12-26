import { expect, it } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('links only a PR from the configured repo and branch, then records merge without completing the handoff', async () => {
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const scope = `workspace:${workspaceId}`;
  const { token, member } = storage.redeemInvite(scope, storage.createInvite(scope, 'Owner').code);
  const adminToken = 'workspace-admin-fixture-1234';
  let calls = 0;
  let merged = false;
  let ref = 'other-branch';
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Team', repos: ['web'], adminToken,
    agentToken: 'workspace-agent-fixture-1234', githubPollMs: 15, githubToken: 'fixture-github-key',
    githubFetch: async (url, init) => {
      calls++;
      expect(url).toBe('https://api.github.com/repos/team/web/pulls/42');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-github-key');
      return Response.json({ state: merged ? 'closed' : 'open', merged, merged_at: merged ? '2026-12-26T20:00:00Z' : null,
        head: { ref, repo: { full_name: 'team/web' } } });
    } });
  const task = storage.createHandoff({ projectId: 'web', fromAgent: 'pilot', fromMemberId: 'pilot', toRole: 'frontend', assignee: member,
    title: 'Adapt consumer', summary: 'Update cursor handling', dodChecklist: [{ item: 'Run consumer tests', verified: false }] });
  const taken = storage.workOnHandoff({ projectId: 'web', handoffId: task.id, expectedVersion: task.version, member, change: { branch: 'feature/consumer' } });
  const path = `/repos/web/api/v1/handoffs/${task.id}/pull-request`;
  const link = (url: string) => app.inject({ url: path, method: 'PUT', headers: { authorization: `Bearer ${token}` },
    payload: { url, expectedVersion: taken.version } });
  try {
    const mapped = await app.inject({ method: 'PUT', url: '/api/v1/workspace/github-repo',
      headers: { authorization: `Bearer ${adminToken}` }, payload: { repo: 'web', githubRepo: 'team/web' } });
    expect(mapped.statusCode).toBe(200);
    expect((await link('https://github.com/team/private/pull/42')).statusCode).toBe(400);
    expect(calls).toBe(0);
    const pr = 'https://github.com/team/web/pull/42';
    expect((await link(pr)).statusCode).toBe(400);
    ref = 'feature/consumer';
    const linked = await link(pr);
    expect(linked.json().workPullRequest).toMatchObject({ state: 'open', headBranch: ref, headRepo: 'team/web' });
    merged = true;
    await expect.poll(() => storage.getHandoff('web', task.id)?.workPullRequest?.state).toBe('merged');
    const detail = await app.inject({ url: `/repos/web/api/v1/context/handoff/${task.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(detail.json()).toMatchObject({ githubRepo: 'team/web', status: 'in_progress', workPullRequest: { state: 'merged' },
      dodChecklist: [{ item: 'Run consumer tests', verified: false }] });
  } finally {
    await app.close();
    storage.close();
  }
});
