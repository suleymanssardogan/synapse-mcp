import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { buildSummary, createHubServer, dueSummary, parseSummaryTime } from '@synapse-mcp/server';

const AGENT = 'agent-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';

describe('server: daily summary', () => {
  let storage: SqliteStorage;
  afterEach(() => storage.close());
  const work = () => {
    storage = new SqliteStorage(':memory:');
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((f) => `src/${f}.ts`);
    storage.claimWip({ projectId: 'd', sessionId: 's', memberId: 'mert', agentId: 'a', branch: 'giris', files, intent: 'edit' });
    storage.recordWarning('d', 'ahmet', 'src/a.ts', ['mert']);
  };

  it('says who worked on what, and nothing on a quiet day', () => {
    work();
    expect(buildSummary(storage, 'd')).toBe(
      'Synapse: d, last 24 hours\n- mert: src/a.ts, src/b.ts, src/c.ts, src/d.ts, src/e.ts and 2 more (giris)\n1 overlap caught before an edit.',
    );
    expect(buildSummary(storage, 'd', new Date(Date.now() + 25 * 60 * 60 * 1000))).toBeUndefined();
  });

  it('is due once a day, from the chosen time on', () => {
    work();
    const day = new Date();
    const at = (h: number, m: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    expect(dueSummary(storage, 'd', '18:00', at(17, 59))).toBeUndefined();
    dueSummary(storage, 'd', '18:00', at(18, 0));
    expect(storage.getHubState('d', 'daily-summary')).toBeDefined();
    expect(dueSummary(storage, 'd', '18:00', at(23, 0))).toBeUndefined();
  });

  it('is sent by the hub, and a wrong time is refused', async () => {
    work();
    const notify = vi.fn();
    const app = createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'd', notify, sweepMs: 5, dailySummaryAt: '00:00' });
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(notify).toHaveBeenCalledTimes(1);
    await app.close();
    expect(parseSummaryTime(undefined)).toBeUndefined();
    expect(() => parseSummaryTime('6pm')).toThrow(/18:00/);
  });
});
