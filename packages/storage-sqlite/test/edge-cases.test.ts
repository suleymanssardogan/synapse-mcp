import { afterEach, describe, expect, it } from 'vitest';
import { InvalidStateTransitionError, VerificationGateError } from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

describe('storage-sqlite: strict-agile gates, TTL expiry, contract superseding', () => {
  const stores: SqliteStorage[] = [];
  const makeStore = () => {
    const s = new SqliteStorage(':memory:');
    stores.push(s);
    return s;
  };

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()!.close();
    }
  });

  it('requires storyRef on WIP in strict-agile and routes agent handoff done -> pending_approval', () => {
    const store = makeStore();
    expect(() =>
      store.claimWip({
        projectId: 'p1',
        sessionId: 's1',
        memberId: 'ali',
        agentId: 'a1',
        branch: 'main',
        files: ['src/index.ts'],
        intent: 'Refactor',
        workflowProfile: 'strict-agile',
      }),
    ).toThrow(VerificationGateError);

    const h = store.createHandoff({
      projectId: 'p1',
      storyRef: 'STORY-9',
      fromAgent: 'be-agent',
      fromMemberId: 'ali',
      toRole: 'frontend',
      title: 'Wire API',
      summary: 'Ready',
      dodChecklist: [{ item: 'All tests green', verified: true }],
    });

    const pending = store.updateHandoff({
      projectId: 'p1',
      handoffId: h.id,
      expectedVersion: 1,
      status: 'done',
      actorId: 'fe-agent',
      actorType: 'agent',
      workflowProfile: 'strict-agile',
    });
    expect(pending.status).toBe('pending_approval');

    const approved = store.decideApproval({
      projectId: 'p1',
      targetKind: 'handoff',
      targetId: h.id,
      decision: 'approve',
      reviewer: 'tech-lead',
    });
    expect(approved.status).toBe('done');
  });

  it('supersedes older active contract when a newer version is approved and blocks rejected -> active', () => {
    const store = makeStore();
    const v1 = store.proposeContract({
      projectId: 'p1',
      name: 'GET /api/users',
      contractVersion: '1.0.0',
      kind: 'rest',
      breaking: false,
      schema: '{ id: string }',
      proposedBy: 'dev/a1',
      workflowProfile: 'balanced',
    });
    expect(v1.status).toBe('active');

    const v2 = store.proposeContract({
      projectId: 'p1',
      name: 'GET /api/users',
      contractVersion: '2.0.0',
      kind: 'rest',
      breaking: true,
      schema: '{ id: string, role: string }',
      proposedBy: 'dev/a1',
      workflowProfile: 'balanced',
    });
    expect(v2.status).toBe('pending_approval');

    store.decideApproval({
      projectId: 'p1',
      targetKind: 'contract',
      targetId: v2.id,
      decision: 'approve',
      reviewer: 'suleyman',
    });

    expect(store.getContract('p1', v1.id)?.status).toBe('superseded');
    expect(store.getContract('p1', v2.id)?.status).toBe('active');

    const v3 = store.proposeContract({
      projectId: 'p1',
      name: 'GET /api/users',
      contractVersion: '3.0.0',
      kind: 'rest',
      breaking: true,
      schema: 'broken',
      proposedBy: 'dev/a1',
      workflowProfile: 'balanced',
    });
    store.decideApproval({
      projectId: 'p1',
      targetKind: 'contract',
      targetId: v3.id,
      decision: 'reject',
      reviewer: 'suleyman',
      reason: 'Invalid schema',
    });
    expect(() =>
      store.decideApproval({
        projectId: 'p1',
        targetKind: 'contract',
        targetId: v3.id,
        decision: 'approve',
        reviewer: 'suleyman',
      }),
    ).toThrow(InvalidStateTransitionError);
  });

  it('automatically expires stale WIP leases so teammates are never permanently blocked', () => {
    const store = makeStore();
    const { claim } = store.claimWip({
      projectId: 'p1',
      sessionId: 's1',
      memberId: 'ali',
      agentId: 'a1',
      branch: 'feat/x',
      files: ['src/app.ts'],
      intent: 'Quick edit',
      ttlSeconds: -5, // already expired
    });
    expect(claim.status).toBe('active');

    const expiredCount = store.expireStaleWips('p1');
    expect(expiredCount).toBe(1);
    expect(store.listActiveWips('p1')).toHaveLength(0);
  });
});
