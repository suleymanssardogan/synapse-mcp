import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer, createWorkspaceServer } from '@synapse-mcp/server';
import { BridgeService } from '@synapse-mcp/mcp-bridge';

const AGENT = 'agent-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';

// Regression tests for #10 (shared session), #11 (offline masks errors), #12 (outbox duplicates).
describe('mcp-bridge resilience regressions from code review', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-res-'));
    cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const startHub = async (storage: SqliteStorage, port = 0) => {
    const app = createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'p' });
    const url = await app.listen({ host: '127.0.0.1', port });
    return { app, url };
  };
  const bridge = (repoRoot: string, hubUrl: string, extra: Partial<ConstructorParameters<typeof BridgeService>[0]> = {}) => {
    const b = new BridgeService({ repoRoot, projectId: 'p', hubUrl, token: AGENT, memberId: 'm', agentId: 'agent-x', role: 'dev', ...extra });
    cleanups.push(() => b.close());
    return b;
  };

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('#11 a wrong token surfaces as an error instead of silent offline mode', async () => {
    const storage = new SqliteStorage(':memory:');
    const { app, url } = await startHub(storage);
    cleanups.push(async () => { await app.close(); storage.close(); });

    const b = bridge(tmp(), url, { token: 'wrong-token-0123456789abcdef' });
    await expect(b.resumeSession()).rejects.toThrow(/Bearer|UNAUTHORIZED|401/i);
  });

  it('#11 invalid data is rejected immediately and never queued in the outbox', async () => {
    const storage = new SqliteStorage(':memory:');
    const { app, url } = await startHub(storage);
    cleanups.push(async () => { await app.close(); storage.close(); });

    const repo = tmp();
    const b = bridge(repo, url);
    await expect(
      b.shareLesson({ symptom: 'x'.repeat(1500), rootCause: 'r', resolution: 'x' }),
    ).rejects.toThrow();
    expect(b.getLocalState().outbox).toHaveLength(0);
  });

  it('#11/#12 poison outbox entries go to dead-letter; duplicated retries are deduplicated', async () => {
    const storage = new SqliteStorage(':memory:');
    const first = await startHub(storage);
    const port = Number(new URL(first.url).port);
    await first.app.close(); // hub offline

    const repo = tmp();
    const b = bridge(repo, first.url);
    const queued = await b.shareLesson({ symptom: 'offline bug', rootCause: 'r', resolution: 'fix' });
    expect(queued.queuedOffline).toBe(true);

    // Simulate a retry duplicate + a poison message in the same outbox.
    b.mutateLocalState((state) => {
      const original = state.outbox[0]!;
      expect((original.body as { idempotencyKey?: string }).idempotencyKey).toBeTruthy();
      state.outbox.push({ ...original, id: 'obx_dup' });
      state.outbox.push({ id: 'obx_bad', endpoint: '/api/v1/lessons', method: 'POST', body: { nonsense: true }, createdAt: new Date().toISOString() });
    });

    const second = await startHub(storage, port);
    cleanups.push(async () => { await second.app.close(); storage.close(); });

    const resumed = await b.resumeSession();
    expect(resumed.flushedOutboxCount).toBe(2);
    expect(resumed.deadLetteredCount).toBe(1);
    expect(storage.queryContext('p', 'offline bug').lessons).toHaveLength(1);
  });

  it('reports expired claims and preserves a private draft until a versioned save succeeds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    cleanups.push(() => vi.useRealTimers());
    const storage = new SqliteStorage();
    cleanups.push(() => storage.close());
    const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
    const { member, token } = storage.redeemInvite(`workspace:${workspaceId}`, storage.createInvite(`workspace:${workspaceId}`, 'm').code);
    const start = async (port = 0) => {
      const app = createWorkspaceServer({ storage, workspaceId, name: 'Recovery', repos: ['p'], agentToken: AGENT, adminToken: ADMIN });
      cleanups.push(() => app.close());
      return { app, origin: await app.listen({ host: '127.0.0.1', port }) };
    };
    const first = await start();
    const b = bridge(tmp(), `${first.origin}/repos/p`, { token });
    await b.resumeSession();
    const { claim } = await b.claimWip({ files: ['src/a.ts'], branch: 'feat/a', intent: 'Edit', ttlSeconds: 60 });
    const task = storage.createHandoff({ projectId: 'p', title: 'Finish a', summary: 'Continue edit', assignee: member,
      fromAgent: 'agent-x', fromMemberId: 'm', toRole: 'dev' });
    const started = storage.workOnHandoff({ projectId: 'p', handoffId: task.id, expectedVersion: task.version,
      member, change: { branch: 'feat/a' } });
    const checkpoint = { files: ['src/a.ts'], nextStep: 'Run the suite', decisions: [], tests: [] };
    await first.app.close();
    expect(await b.saveHandoffCheckpoint(task.id, started.version, checkpoint)).toMatchObject({ savedLocally: true });
    expect((await b.resumeSession()).checkpointRecovery?.drafts).toHaveLength(1);
    vi.setSystemTime(Date.now() + 61_000);
    await start(Number(new URL(first.origin).port));
    const resumed = await b.resumeSession();
    expect(resumed.claimRecovery?.expired).toEqual([{ claimId: claim.id, branch: 'feat/a', filesToReserve: ['src/a.ts'] }]);
    expect(resumed.checkpointRecovery?.drafts[0].content).toContain('Run the suite');
    expect(storage.getHandoff('p', task.id)?.checkpoint).toBeUndefined();

    const changed = storage.saveHandoffCheckpoint({ projectId: 'p', handoffId: task.id, expectedVersion: started.version,
      memberId: member.id, actorName: 'm', admin: false, checkpoint: { ...checkpoint, nextStep: 'Review the new change' } });
    await expect(b.saveHandoffCheckpoint(task.id, started.version, checkpoint)).rejects.toMatchObject({ statusCode: 409 });
    expect(b.getLocalState().checkpointDrafts).toHaveLength(1);
    expect(await b.saveHandoffCheckpoint(task.id, changed.version, checkpoint)).toMatchObject({ savedLocally: false });
    expect(b.getLocalState().checkpointDrafts).toEqual([]);
  });

  it('#10 two concurrent bridges with the same agentId get distinct sessions; a later one resumes the first', async () => {
    const repo = tmp();
    const url = 'http://127.0.0.1:1';
    const a = new BridgeService({ repoRoot: repo, projectId: 'p', hubUrl: url, token: AGENT, memberId: 'm', agentId: 'same', role: 'dev' });
    const b = new BridgeService({ repoRoot: repo, projectId: 'p', hubUrl: url, token: AGENT, memberId: 'm', agentId: 'same', role: 'dev' });
    const firstSession = a.getSessionId();
    expect(b.getSessionId()).not.toBe(firstSession);
    a.close();
    b.close();

    const c = new BridgeService({ repoRoot: repo, projectId: 'p', hubUrl: url, token: AGENT, memberId: 'm', agentId: 'same', role: 'dev' });
    expect(c.getSessionId()).toBe(firstSession);
    c.close();
  });
});
