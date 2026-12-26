import { expect, it } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('scopes REST, workspace views and review credentials to granted repositories', async () => {
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const admin = 'workspace-admin-fixture-1234';
  const shared = 'workspace-agent-fixture-1234';
  const app = createWorkspaceServer({ name: 'Team', workspaceId, storage, adminToken: admin, agentToken: shared,
    repos: ['api', 'web'], restricted: true, workflowProfile: 'flow' });
  const scope = `workspace:${workspaceId}`;
  const invite = (name: string) => storage.redeemInvite(scope, storage.createInvite(scope, name).code).token;
  const guest = invite('Guest');
  const owner = invite('Owner');
  const call = (token: string, url: string, method: 'GET' | 'POST' | 'PUT' = 'GET', payload?: object) => app.inject({
    url, method, headers: { authorization: `Bearer ${token}` }, payload,
  });
  const grant = (member: string, repo: string, role: string | null) =>
    call(admin, '/api/v1/workspace/access', 'PUT', { member, repo, role });
  try {
    expect((await call(shared, '/api/v1/workspace')).statusCode).toBe(401);
    expect((await call(guest, '/api/v1/workspace')).json().repos).toEqual([]);
    await grant('Guest', 'web', 'guest');
    const reviewerKey = (await grant('Owner', 'api', 'maintainer')).json().reviewerKey;
    expect((await call(guest, '/api/v1/workspace')).json().repos).toMatchObject([{ id: 'web' }]);
    expect((await call(guest, '/repos/api/api/v1/context/search')).statusCode).toBe(403);
    expect((await call(guest, '/repos/web/api/v1/context/search')).statusCode).toBe(200);
    expect((await call(guest, '/repos/web/api/v1/wip/reserve', 'POST', {})).statusCode).toBe(403);
    expect((await call(guest, '/repos/api/a2a', 'POST', {})).statusCode).toBe(403);

    const proposal = await call(owner, '/repos/api/api/v1/contracts', 'POST', {
      name: 'GET /checkout', contractVersion: '2', kind: 'rest', breaking: true, schema: '{}', proposedBy: 'agent',
    });
    const contract = proposal.json();
    expect(contract.status).toBe('pending_approval');
    expect((await call(guest, '/api/v1/workspace/inbox')).json().approvals).toEqual([]);
    expect((await call(guest, '/api/v1/workspace/notifications')).json().preferences).toMatchObject([{ repo: 'web' }]);
    const decide = (token: string, repo: string) => call(token, `/repos/${repo}/api/v1/approvals/${contract.id}/decide`, 'POST', {
      targetKind: 'contract', decision: 'approve', reviewer: 'spoofed',
    });
    expect((await decide(owner, 'api')).statusCode).toBe(403);
    expect((await decide(reviewerKey, 'web')).statusCode).toBe(403);
    expect((await call(reviewerKey, '/repos/api/api/v1/contracts', 'POST', {})).statusCode).toBe(403);
    expect((await decide(reviewerKey, 'api')).json()).toMatchObject({ status: 'active', approvedBy: 'Owner' });

    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(`${url}/api/v1/workspace/events`, { headers: { authorization: `Bearer ${guest}` }, signal: AbortSignal.timeout(3000) });
    const reader = response.body!.getReader();
    try {
      expect(Buffer.from((await reader.read()).value!).toString()).toContain('event: connected');
      await grant('Guest', 'web', null);
      expect((await reader.read()).done).toBe(true);
      expect((await call(guest, '/repos/web/api/v1/overview')).statusCode).toBe(403);
    } finally {
      await reader.cancel();
    }
  } finally {
    await app.close();
    storage.close();
  }
});
