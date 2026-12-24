import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';

const AGENT = 'agent-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';
const headers = { authorization: `Bearer ${AGENT}` };

describe('server: telling people when a file is free', () => {
  let storage: SqliteStorage | undefined;
  afterEach(() => {
    vi.useRealTimers();
    storage?.close();
  });

  const claim = (memberId: string, extra: object = {}) =>
    storage!.claimWip({ projectId: 'w', sessionId: `s-${memberId}`, memberId, agentId: 'a', branch: 'giris', files: ['src/a.ts'], intent: 'edit', ...extra });
  const release = (claimId: string, memberId: string) =>
    storage!.releaseWip({ projectId: 'w', claimId, actorId: memberId, sessionId: `s-${memberId}` });

  it('waits until every claim is gone and the file stayed free for a while', () => {
    vi.useFakeTimers();
    storage = new SqliteStorage(':memory:');
    const first = claim('mert').claim;
    const second = claim('elif').claim;
    storage.addWait('w', 'ahmet', 'src/a.ts');
    release(first.id, 'mert');
    expect(storage.sweepWaits('w', 60_000)).toEqual([]);

    release(second.id, 'elif');
    expect(storage.sweepWaits('w', 60_000)).toEqual([]);
    vi.advanceTimersByTime(30_000);
    const again = claim('mert').claim; // a restarted session
    expect(storage.sweepWaits('w', 60_000)).toEqual([]);
    vi.advanceTimersByTime(60_000);
    release(again.id, 'mert');
    expect(storage.sweepWaits('w', 60_000)).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(storage.sweepWaits('w', 60_000)).toEqual([
      { file: 'src/a.ts', waiting: ['ahmet'], last: { memberId: 'mert', branch: 'giris', expired: false } },
    ]);
    expect(storage.sweepWaits('w', 60_000)).toEqual([]);
  });

  it('notices a claim that timed out and does not wait for other functions', () => {
    vi.useFakeTimers();
    storage = new SqliteStorage(':memory:');
    claim('mert', { symbols: { 'src/a.ts': ['login'] }, ttlSeconds: 60 });
    storage.addWait('w', 'ahmet', 'src/a.ts', ['logout']);
    storage.addWait('w', 'elif', 'src/a.ts', ['login']);
    expect(storage.sweepWaits('w', 0).map((f) => f.waiting)).toEqual([['ahmet']]);
    vi.advanceTimersByTime(61_000);
    expect(storage.sweepWaits('w', 0)).toEqual([
      { file: 'src/a.ts', waiting: ['elif'], last: { memberId: 'mert', branch: 'giris', expired: true } },
    ]);
  });

  it('sends one message from the running hub', async () => {
    storage = new SqliteStorage(':memory:');
    const notify = vi.fn();
    const app = createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'w', notify, sweepMs: 5, freeGraceMs: 0 });
    const held = claim('mert').claim;
    const ask = async () =>
      (await app.inject({ method: 'POST', url: '/api/v1/waits', headers, payload: { memberId: 'ahmet', file: './src/a.ts' } })).json();
    expect(await ask()).toMatchObject({ file: 'src/a.ts', state: 'waiting', holders: [{ memberId: 'mert' }] });
    release(held.id, 'mert');
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatch(/src\/a\.ts is free, ahmet was waiting.*mert let go.*giris/);
    expect(await ask()).toMatchObject({ state: 'free' });
    await app.close();
  });
});
