import { expect, it } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('identifies personal cross-repo handoffs and updates assignments with authorization and version checks', async () => {
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const adminToken = 'workspace-admin-fixture-1234';
  const app = createWorkspaceServer({ storage, adminToken, agentToken: 'workspace-agent-fixture-1234', workspaceId,
    name: 'Product', repos: ['api', 'web'] });
  const join = (name: string) => {
    const scope = `workspace:${workspaceId}`;
    return storage.redeemInvite(scope, storage.createInvite(scope, name).code);
  };
  const first = join('Sam');
  const second = join('Alex');
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const inbox = async (token: string) => (await app.inject({ url: '/api/v1/workspace/inbox', headers: bearer(token) })).json();
  const send = (toMember: string) => app.inject({ method: 'POST', url: '/repos/api/api/v1/handoffs', headers: bearer(second.token), payload: {
    toRepo: 'web', toMember, toRole: 'frontend', fromAgent: 'api-agent', fromMemberId: 'Alex', title: 'Update checkout', summary: 'Handle the new response.',
    dodChecklist: [{ item: 'Run checkout tests', verified: false }],
  } });
  try {
    expect((await send('Unknown')).statusCode).toBe(400);
    const task = (await send('Sam')).json();
    expect(task.assignee).toEqual({ id: first.member.id, name: 'Sam' });
    expect((await inbox(first.token)).handoffs).toMatchObject([{ repo: 'web', to: 'Sam', assignedToMe: true }]);
    expect((await inbox(second.token)).handoffs).toMatchObject([{ assignedToMe: false }]);
    expect((await inbox(adminToken)).personal).toBe(false);

    const change = (token: string, expectedVersion: number, memberId: string | null) => app.inject({
      method: 'PATCH', url: `/repos/web/api/v1/handoffs/${task.id}/assignee`, headers: bearer(token), payload: { memberId, expectedVersion },
    });
    expect((await change(second.token, task.version, second.member.id)).statusCode).toBe(403);
    const reassigned = await change(adminToken, task.version, second.member.id);
    expect(reassigned.statusCode).toBe(200);
    expect((await change(adminToken, task.version, null)).statusCode).toBe(409);
    expect((await inbox(second.token)).handoffs).toMatchObject([{ to: 'Alex', assignedToMe: true }]);
    expect((await inbox(first.token)).handoffs).toMatchObject([{ assignedToMe: false }]);
    const work = (token: string, expectedVersion: number, change: object) => app.inject({ method: 'PATCH',
      url: `/repos/web/api/v1/handoffs/${task.id}/work`, headers: bearer(token), payload: { expectedVersion, change },
    });
    expect((await work(first.token, reassigned.json().version, { branch: 'feat/wrong' })).statusCode).toBe(403);
    const taken = (await work(second.token, reassigned.json().version, { branch: 'feat/checkout' })).json();
    expect(taken).toMatchObject({ status: 'in_progress', workBranch: 'feat/checkout', assignee: { id: second.member.id } });
    const save = (token: string, expectedVersion: number, result = 'failed') => app.inject({ method: 'PUT',
      url: `/repos/web/api/v1/handoffs/${task.id}/checkpoint`, headers: bearer(token), payload: { expectedVersion, checkpoint: {
        decisions: ['Keep pagination cursor opaque'], files: ['src/checkout.ts'], tests: [{ name: 'npm test', result }], nextStep: 'Fix checkout fixture',
      } },
    });
    expect((await save(first.token, taken.version)).statusCode).toBe(403);
    const firstSaved = (await save(second.token, taken.version, 'passed')).json();
    const saved = (await save(second.token, firstSaved.version)).json();
    expect((await save(second.token, taken.version)).statusCode).toBe(409);
    const incoming = await change(adminToken, saved.version, first.member.id);
    expect(incoming.json().checkpoint).toMatchObject({ savedBy: 'Alex', branch: 'feat/checkout', nextStep: 'Fix checkout fixture',
      files: ['src/checkout.ts'], tests: [{ name: 'npm test', result: 'failed' }] });
    const history = `/repos/web/api/v1/handoffs/${task.id}/checkpoints`;
    const latest = (await app.inject({ url: `${history}?limit=1`, headers: bearer(first.token) })).json();
    expect(latest.revisions).toMatchObject([{ checkpoint: { savedBy: 'Alex', branch: 'feat/checkout', tests: [{ result: 'failed' }] } }]);
    const prior = (await app.inject({ url: `${history}?limit=1&before=${latest.nextBefore}`, headers: bearer(first.token) })).json();
    expect(prior.revisions).toMatchObject([{ checkpoint: { savedBy: 'Alex', tests: [{ result: 'passed' }] } }]);
    expect((await app.inject({ url: history.replace('/repos/web/', '/repos/api/'), headers: bearer(first.token) })).statusCode).toBe(404);
    const resumed = (await work(first.token, incoming.json().version, { branch: 'feat/checkout' })).json();
    expect((await work(first.token, reassigned.json().version, { checks: [true] })).statusCode).toBe(409);
    const checked = (await work(first.token, resumed.version, { checks: [true] })).json();
    expect(checked.dodChecklist).toEqual([{ item: 'Run checkout tests', verified: true }]);
    const completed = await app.inject({ method: 'PATCH', url: `/repos/web/api/v1/handoffs/${task.id}`, headers: bearer(first.token),
      payload: { expectedVersion: checked.version, status: 'done', actorId: 'Sam' },
    });
    expect(completed.json().status).toBe('done');
  } finally {
    await app.close();
    storage.close();
  }
});
