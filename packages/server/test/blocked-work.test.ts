import { expect, it, vi } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('reports aged queues, approvals and handoffs only in visible repositories', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const scope = `workspace:${workspaceId}`;
  const adminToken = 'workspace-admin-fixture-1234';
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Team', repos: ['api', 'web'], restricted: true,
    adminToken, agentToken: 'workspace-agent-fixture-1234' });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const sam = storage.redeemInvite(scope, storage.createInvite(scope, 'sam').code);
  const lee = storage.redeemInvite(scope, storage.createInvite(scope, 'lee').code);
  try {
    const grant = await app.inject({ method: 'PUT', url: '/api/v1/workspace/access', headers: bearer(adminToken),
      payload: { repo: 'web', member: 'sam', role: 'member' } });
    expect(grant.statusCode).toBe(200);
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'));
    for (const repo of ['api', 'web']) {
      storage.claimWip({ projectId: repo, sessionId: repo, memberId: 'lee', agentId: 'client',
        branch: 'feature', files: ['src/stalled.ts'], intent: 'Test', ttlSeconds: 7 * 86400 });
      storage.joinFileQueue(repo, 'src/stalled.ts', sam.member.id);
      storage.proposeContract({ projectId: repo, name: 'GET /orders', contractVersion: '2', kind: 'rest', breaking: true, schema: '{}', proposedBy: 'sam' });
      const task = storage.createHandoff({ projectId: repo, title: 'Update consumer', summary: 'Use new field.',
        fromAgent: 'client', fromMemberId: 'lee', toRole: 'developer', assignee: sam.member });
      storage.workOnHandoff({ projectId: repo, handoffId: task.id, expectedVersion: task.version, member: sam.member, change: { branch: 'feature' } });
    }
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    storage.joinFileQueue('web', 'src/stalled.ts', lee.member.id);
    const response = await app.inject({ url: '/api/v1/workspace/blocked-work', headers: bearer(sam.token) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      queues: [{ repo: 'web', file: 'src/stalled.ts', waiting: 2, since: '2026-12-20T08:00:00.000Z' }],
      approvals: [{ repo: 'web', title: 'GET /orders@2' }],
      handoffs: [{ repo: 'web', title: 'Update consumer', assignee: 'sam' }],
    });
  } finally {
    await app.close();
    storage.close();
    vi.useRealTimers();
  }
});
