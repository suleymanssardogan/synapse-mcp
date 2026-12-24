import { expect, it } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('routes approved breaking contracts once per registered consumer, even in flow mode', async () => {
  const storage = new SqliteStorage();
  const adminToken = 'workspace-admin-fixture-1234';
  const agentToken = 'workspace-agent-fixture-1234';
  const app = createWorkspaceServer({
    storage, adminToken, agentToken, workspaceId: '1f4d483e-900c-4eba-acaf-af2131f65d99',
    name: 'Product', repos: ['api', 'web', 'mobile'], workflowProfile: 'flow',
  });
  const admin = { authorization: `Bearer ${adminToken}` };
  const agent = { authorization: `Bearer ${agentToken}` };
  const subscribe = (targetRepo: string, headers = admin) => app.inject({
    url: '/api/v1/workspace/subscriptions', method: 'POST', headers,
    payload: { sourceRepo: 'api', contractName: 'GET /orders', targetRepo, toRole: 'frontend' },
  });
  const sourcePr = 'https://github.com/example/api/pull/25';
  const propose = (contractVersion: string) => app.inject({
    url: '/repos/api/api/v1/contracts', method: 'POST', headers: agent,
    payload: { name: 'GET /orders', contractVersion, kind: 'rest', breaking: true, schema: '{}', sourcePr, proposedBy: 'api-agent' },
  });
  const decide = (id: string, decision: string, headers = admin) => app.inject({
    url: `/repos/api/api/v1/approvals/${id}/decide`, method: 'POST', headers,
    payload: { targetKind: 'contract', decision, reviewer: 'admin' },
  });
  try {
    expect((await subscribe('web', agent)).statusCode).toBe(403);
    expect((await subscribe('unlisted')).statusCode).toBe(400);
    for (const repo of ['web', 'mobile', 'web']) expect((await subscribe(repo)).statusCode).toBe(200);
    const rejected = (await propose('1')).json();
    expect(rejected.status).toBe('pending_approval');
    expect((await decide(rejected.id, 'reject')).json().status).toBe('rejected');

    const proposed = (await propose('2')).json();
    expect(proposed.status).toBe('pending_approval');
    expect((await decide(proposed.id, 'approve', agent)).statusCode).toBe(403);
    expect(storage.listOpenHandoffs('web')).toEqual([]);
    const status = async () => (await app.inject({ url: '/repos/api/api/v1/pr-status', method: 'POST', headers: agent,
      payload: { sourcePr, files: ['src/orders.ts'] } })).json();
    for (const repo of ['api', 'web']) storage.claimWip({
      projectId: repo, sessionId: repo, memberId: repo, agentId: 'bot', branch: 'orders', files: ['src/orders.ts', 'extra.ts'], intent: 'Edit orders',
    });
    expect(await status()).toEqual({ claims: [{ file: 'src/orders.ts', member: 'api', branch: 'orders' }], approvals: ['GET /orders@2'], handoffs: [] });
    expect((await decide(proposed.id, 'approve')).json().status).toBe('active');
    await decide(proposed.id, 'approve');
    for (const repo of ['web', 'mobile']) {
      expect(storage.listOpenHandoffs(repo)).toMatchObject([{
        projectId: repo, fromProjectId: 'api', fromContractId: proposed.id, sourcePr, toRole: 'frontend',
      }]);
    }
    expect(storage.listOpenHandoffs('api')).toEqual([]);
    expect(await status()).toMatchObject({ approvals: [], handoffs: [{ repo: 'mobile', status: 'open' }, { repo: 'web', status: 'open' }] });
  } finally {
    await app.close();
    storage.close();
  }
});
