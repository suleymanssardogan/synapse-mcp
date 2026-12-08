import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { BridgeService } from '@synapse-mcp/mcp-bridge';

const agentToken = 'coordination-agent-token-0123456789';
const adminToken = 'coordination-admin-token-0123456789';

describe('coordination contract v1: scripted two-agent acceptance', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('coordinates concurrent edits, approval, stale updates and durable offline recovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-contract-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dbPath = path.join(root, 'hub.db');
    let storage = new SqliteStorage(dbPath);
    let storageClosed = false;
    let hub = createHubServer({ storage, agentToken, adminToken, projectId: 'p', workflowProfile: 'balanced' });
    cleanups.push(async () => { await hub.close(); if (!storageClosed) storage.close(); });
    const url = await hub.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(url).port);
    const makeBridge = (id: string) => new BridgeService({
      repoRoot: path.join(root, id), projectId: 'p', hubUrl: url, token: agentToken,
      memberId: 'same-member', agentId: id, role: 'developer',
    });
    const a = makeBridge('a');
    cleanups.push(() => a.close());
    let b = makeBridge('b');
    let bridgeBClosed = false;
    cleanups.push(() => { if (!bridgeBClosed) b.close(); });
    await Promise.all([a.resumeSession(), b.resumeSession()]);
    expect(a.getSessionId()).not.toBe(b.getSessionId());

    // Both requests arrive concurrently. Transaction ordering gives one clean
    // claim and one warning; the warning does NOT reject the second claim.
    const agents = [a, b];
    const claims = await Promise.all(agents.map((agent) => agent.claimWip({
      files: ['src/shared.ts'], intent: 'Extend a shared type', storyRef: 'STORY-1',
    })));
    expect(claims.map((r) => r.conflicts.length).sort()).toEqual([0, 1]);
    expect(storage.listActiveWips('p')).toHaveLength(2);
    const winner = claims.findIndex((r) => r.conflicts.length === 0);
    const loser = 1 - winner;
    const sharedFiles = ['a', 'b'].map((id) => path.join(root, id, 'src', 'shared.ts'));
    for (const file of sharedFiles) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export type Status = "ready";\n');
    }
    // Scripted agents honor the harness: the loser makes no edit and releases.
    for (let i = 0; i < agents.length; i += 1) {
      if (claims[i]!.conflicts.length === 0) fs.appendFileSync(sharedFiles[i]!, 'export type Owner = "first";\n');
    }
    expect(sharedFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n').match(/Owner/g)).toHaveLength(1);
    expect(fs.readFileSync(sharedFiles[loser]!, 'utf8')).toBe('export type Status = "ready";\n');
    await agents[loser]!.releaseWip(claims[loser]!.claim.id);
    await agents[winner]!.releaseWip(claims[winner]!.claim.id);
    const next = await agents[loser]!.claimWip({ files: ['src/shared.ts'], intent: 'Continue after release' });
    expect(next.conflicts).toHaveLength(0);
    await agents[loser]!.releaseWip(next.claim.id);

    const contract = await a.proposeContract({
      name: 'Status', contractVersion: '2', kind: 'type', breaking: true,
      schema: 'ready | done', relatedFiles: ['src/shared.ts'],
    });
    expect(contract.status).toBe('pending_approval');
    const approve = (token: string) => hub.inject({
      method: 'POST', url: `/api/v1/approvals/${contract.id}/decide`,
      headers: { authorization: `Bearer ${token}` },
      payload: { targetKind: 'contract', decision: 'approve', reviewer: 'reviewer' },
    });
    expect((await approve(agentToken)).statusCode).toBe(403);
    expect(storage.getContract('p', contract.id)?.status).toBe('pending_approval');
    expect((await approve(adminToken)).json().status).toBe('active');
    const impact = await b.queryImpact({ kind: 'file', refId: 'src/shared.ts', scope: 'team' });
    expect(impact.team?.impacted.some((item) => item.node.refId === contract.id)).toBe(true);

    const handoff = await a.sendAgentHandoff({
      toRole: 'developer', title: 'Use Status v2', summary: 'Implement the approved type',
      dodChecklist: [{ item: 'Verify consumer', verified: false }],
    });
    await expect(b.updateHandoff({ handoffId: handoff.id, expectedVersion: 1, status: 'done' }))
      .rejects.toMatchObject({ code: 'VERIFICATION_GATE_FAILED' });
    const working = await b.updateHandoff({ handoffId: handoff.id, expectedVersion: 1, status: 'in_progress' });
    await expect(a.updateHandoff({ handoffId: handoff.id, expectedVersion: 1, status: 'done' }))
      .rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT' });
    await b.updateHandoff({
      handoffId: handoff.id, expectedVersion: working.version, status: 'done',
      dodChecklist: [{ item: 'Verify consumer', verified: true }],
    });

    // Close both the HTTP server and SQLite connection, then restart the bridge
    // as well. Recovery must use persisted state, not surviving JS objects.
    await hub.close();
    storage.close();
    storageClosed = true;
    await expect(b.claimWip({ files: ['src/offline.ts'], intent: 'Unsafe offline claim' })).rejects.toThrow();
    expect(b.getLocalState().outbox).toHaveLength(0);
    expect((await b.shareLesson({ symptom: 'acceptance offline lesson', rootCause: 'network', resolution: 'reconnect' })).queuedOffline).toBe(true);
    b.mutateLocalState((state) => {
      state.outbox.push({ ...state.outbox[0]!, id: 'duplicate-delivery' });
    });
    const sessionId = b.getSessionId();
    b.close();
    bridgeBClosed = true;
    b = makeBridge('b');
    bridgeBClosed = false;
    expect(b.getSessionId()).toBe(sessionId);
    expect(b.getLocalState().outbox).toHaveLength(2);

    storage = new SqliteStorage(dbPath);
    storageClosed = false;
    hub = createHubServer({ storage, agentToken, adminToken, projectId: 'p', workflowProfile: 'balanced' });
    await hub.listen({ host: '127.0.0.1', port });
    const resumed = await b.resumeSession({ verbosity: 'full', maxTokens: 8000 });
    expect(resumed.degradedOffline).toBe(false);
    expect(resumed.flushedOutboxCount).toBe(2);
    expect(b.getLocalState().outbox).toHaveLength(0);
    expect(storage.queryContext('p', 'acceptance offline lesson').lessons).toHaveLength(1);
    expect(storage.getContract('p', contract.id)?.status).toBe('active');
    expect(storage.getHandoff('p', handoff.id)?.status).toBe('done');
    expect(resumed.pulseText).toContain(contract.id);
    expect(storage.listActiveWips('p')).toHaveLength(0);
  });
});
