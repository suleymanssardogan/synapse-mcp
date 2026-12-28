import { expect, it, vi } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('offers a file in FIFO order, skips an expired offer, and preserves the holder’s other file', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const scope = `workspace:${workspaceId}`;
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Team', repos: ['web'],
    agentToken: 'workspace-agent-fixture-1234', adminToken: 'workspace-admin-fixture-1234' });
  const join = (name: string) => storage.redeemInvite(scope, storage.createInvite(scope, name).code);
  const [holder, first, second, third] = ['holder', 'first', 'second', 'third'].map(join);
  const post = (person: typeof holder, endpoint: string, payload: object) => app.inject({
    url: `/repos/web/api/v1${endpoint}`, method: 'POST', payload, headers: { authorization: `Bearer ${person.token}` },
  });
  const reserve = (person: typeof holder, files = ['a.ts']) => post(person, '/wip/reserve', {
    sessionId: person.member.name, memberId: person.member.name, agentId: 'agent', branch: 'feat/a', files, intent: 'edit',
  });
  try {
    const initial = (await reserve(holder, ['a.ts', 'b.ts'])).json().claim;
    for (const [i, person] of [first, second, third].entries()) {
      expect((await post(person, '/file-queue', { file: 'a.ts' })).json()).toEqual({ file: 'a.ts', position: i + 1 });
    }
    expect((await post(second, '/file-release', { file: 'a.ts' })).json().changed).toBe(0);
    expect((await post(holder, '/file-release', { file: 'a.ts' })).json().changed).toBe(1);
    expect(storage.listActiveWips('web')).toMatchObject([{ expiresAt: initial.expiresAt, files: ['b.ts'] }]);
    const resolution = await app.inject({ url: '/repos/web/api/v1/conflict-resolution?file=a.ts',
      headers: { authorization: `Bearer ${first.token}` } });
    expect(resolution.json()).toMatchObject({
      holders: [], lastEnding: { memberId: 'holder', branch: 'feat/a', reason: 'released' }, merged: [],
    });
    expect(storage.sweepFileQueue('web')).toMatchObject([{ memberId: first.member.id, file: 'a.ts' }]);
    expect((await reserve(third)).json()).toMatchObject({ claim: null, queuedFiles: ['a.ts'] });
    vi.setSystemTime(Date.now() + 90_000);
    expect(storage.sweepFileQueue('web')).toMatchObject([{ memberId: second.member.id, file: 'a.ts' }]);
    expect((await reserve(first)).json().claim).toBeNull();
    expect((await reserve(second)).json().claim.memberId).toBe('second');
    expect(storage.listFileQueue('web', third.member.id)).toEqual([{ file: 'a.ts', position: 1 }]);
  } finally {
    await app.close();
    storage.close();
    vi.useRealTimers();
  }
});
