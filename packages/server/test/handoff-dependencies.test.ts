import { expect, it } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('rejects cross-repo cycles and exposes ready work only after its prerequisites complete', async () => {
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const scope = `workspace:${workspaceId}`;
  const admin = 'workspace-admin-fixture-1234';
  const app = createWorkspaceServer({ workspaceId, name: 'Team', storage, repos: ['api', 'web', 'mobile'],
    adminToken: admin, agentToken: 'workspace-agent-fixture-1234' });
  const join = (name: string) => storage.redeemInvite(scope, storage.createInvite(scope, name).code);
  const api = join('api-dev');
  const web = join('web-dev');
  const mobile = join('mobile-dev');
  const call = (token: string, url: string, method: 'GET' | 'PUT' | 'PATCH' = 'GET', payload?: object) => app.inject({
    url, method, payload, headers: { authorization: `Bearer ${token}` },
  });
  const make = (repo: string, assignee: typeof api.member) => storage.createHandoff({ projectId: repo, assignee,
    title: `Update ${repo}`, summary: 'Test update.', fromAgent: 'client', fromMemberId: 'api-dev', toRole: 'developer' });
  const a = make('api', api.member);
  const b = make('web', web.member);
  const c = make('mobile', mobile.member);
  const depend = (task: typeof a, prerequisite: typeof a, token = admin) => call(token,
    `/repos/${task.projectId}/api/v1/handoffs/${task.id}/dependency`, 'PUT', {
      expectedVersion: task.version, prerequisiteRepo: prerequisite.projectId, prerequisiteId: prerequisite.id,
    });
  try {
    expect((await depend(b, a, mobile.token)).statusCode).toBe(403);
    const webTask = (await depend(b, a, web.token)).json();
    const mobileTask = (await depend(c, webTask, mobile.token)).json();
    expect((await depend(a, mobileTask)).statusCode).toBe(422);
    expect((await call(web.token, `/repos/web/api/v1/handoffs/${b.id}/work`, 'PATCH', {
      expectedVersion: webTask.version, change: { branch: 'feature/web' },
    })).statusCode).toBe(422);
    expect((await call(web.token, '/api/v1/workspace/notifications')).json().priority).toEqual([]);
    const completion = await call(api.token, `/repos/api/api/v1/handoffs/${a.id}`, 'PATCH', {
      expectedVersion: a.version, status: 'done', actorId: 'client',
    });
    expect(completion.json().status).toBe('done');
    expect((await call(web.token, '/api/v1/workspace/notifications')).json().priority)
      .toMatchObject([{ repo: 'web', title: 'Ready · Update web' }]);
    expect((await call(mobile.token, '/api/v1/workspace/notifications')).json().priority).toEqual([]);
    expect((await call(web.token, `/repos/web/api/v1/handoffs/${b.id}/work`, 'PATCH', {
      expectedVersion: webTask.version, change: { branch: 'feature/web' },
    })).json().status).toBe('in_progress');
  } finally {
    await app.close();
    storage.close();
  }
});
