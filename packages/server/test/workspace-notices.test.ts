import { expect, it, vi } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('keeps repo notification preferences personal and always reports assigned work and queue offers', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const scope = `workspace:${workspaceId}`;
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Team', repos: ['web', 'mobile'],
    agentToken: 'workspace-agent-fixture-1234', adminToken: 'workspace-admin-fixture-1234' });
  const join = (name: string) => storage.redeemInvite(scope, storage.createInvite(scope, name).code);
  const first = join('first');
  const second = join('second');
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });
  const notices = async (token: string) => (await app.inject({ url: '/api/v1/workspace/notifications', headers: headers(token) })).json();
  const put = (repo: string) => app.inject({ url: '/api/v1/workspace/notification-preferences', method: 'PUT',
    headers: headers(first.token), payload: { repo, mode: 'daily' } });
  const claim = (repo: string, file: string) => storage.claimWip({ projectId: repo, sessionId: file, agentId: 'client',
    memberId: 'first', branch: 'feature', files: [file], intent: 'Example edit' });
  try {
    vi.setSystemTime(new Date(2026, 11, 24, 16));
    claim('web', 'yesterday.ts');
    vi.setSystemTime(new Date(2026, 11, 25, 9));
    claim('web', 'today.ts');
    claim('mobile', 'mobile.ts');
    expect((await put('unknown')).statusCode).toBe(404);
    expect((await put('web')).statusCode).toBe(200);
    storage.createHandoff({ projectId: 'web', fromProjectId: 'mobile', fromAgent: 'client', fromMemberId: 'second', toRole: 'frontend',
      assignee: first.member, title: 'Update client', summary: 'Run the integration checks.' });
    storage.joinFileQueue('web', 'offered.ts', first.member.id);

    const personal = await notices(first.token);
    expect(personal.preferences).toEqual([{ repo: 'web', mode: 'daily' }, { repo: 'mobile', mode: 'instant' }]);
    expect(personal.events).toMatchObject([{ repo: 'mobile' }]);
    expect(personal.digests).toMatchObject([{ repo: 'web', counts: [{ action: 'wip.claimed', count: 1 }] }]);
    expect(personal.priority).toMatchObject([{ repo: 'web', title: 'Update client' }, { repo: 'web', file: 'offered.ts' }]);
    const teammate = await notices(second.token);
    expect(teammate.preferences).toEqual([{ repo: 'web', mode: 'instant' }, { repo: 'mobile', mode: 'instant' }]);
    expect(teammate.priority).toEqual([]);
    expect(teammate.events).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'web' })]));
  } finally {
    await app.close();
    storage.close();
    vi.useRealTimers();
  }
});
