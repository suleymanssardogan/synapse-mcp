import { afterEach, describe, expect, it } from 'vitest';
import { ConcurrencyConflictError } from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

describe('storage-sqlite: ACID, idempotency, conflicts & Graph Brain', () => {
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

  it('detects WIP file conflicts across different sessions (even same member) with normalized paths', () => {
    const store = makeStore();
    const first = store.claimWip({
      projectId: 'proj-1',
      sessionId: 'sess-fe',
      memberId: 'ali',
      agentId: 'fe-agent',
      branch: 'feat/login',
      files: ['src\\auth\\login.ts'],
      intent: 'Update login form',
    });
    expect(first.conflicts).toHaveLength(0);

    const second = store.claimWip({
      projectId: 'proj-1',
      sessionId: 'sess-be',
      memberId: 'ali',
      agentId: 'be-agent',
      branch: 'feat/auth-api',
      files: ['./src/auth/login.ts', 'src/auth/session.ts'],
      intent: 'Refactor auth handler',
    });
    expect(second.conflicts).toHaveLength(1);
    expect(second.conflicts[0]?.file).toBe('src/auth/login.ts');
    expect(second.conflicts[0]?.sessionId).toBe('sess-fe');
  });

  it('guarantees idempotency and optimistic locking', () => {
    const store = makeStore();
    const h1 = store.createHandoff({
      projectId: 'proj-1',
      fromAgent: 'be-agent',
      fromMemberId: 'ali',
      toRole: 'frontend',
      title: 'Integrate /api/login',
      summary: 'Cookie-based auth ready',
      idempotencyKey: 'idem-1',
    });
    const h2 = store.createHandoff({
      projectId: 'proj-1',
      fromAgent: 'be-agent',
      fromMemberId: 'ali',
      toRole: 'frontend',
      title: 'Integrate /api/login',
      summary: 'Cookie-based auth ready',
      idempotencyKey: 'idem-1',
    });
    expect(h1.id).toBe(h2.id);

    const updated = store.updateHandoff({
      projectId: 'proj-1',
      handoffId: h1.id,
      expectedVersion: 1,
      status: 'in_progress',
      actorId: 'fe-agent',
      actorType: 'agent',
    });
    expect(updated.version).toBe(2);

    // Stale version fails deterministically
    expect(() =>
      store.updateHandoff({
        projectId: 'proj-1',
        handoffId: h1.id,
        expectedVersion: 1,
        status: 'done',
        actorId: 'fe-agent',
        actorType: 'agent',
      }),
    ).toThrow(ConcurrencyConflictError);
  });

  it('builds Property Graph automatically and computes deterministic Blast Radius', () => {
    const store = makeStore();
    const dec = store.proposeDecision({
      projectId: 'proj-1',
      storyRef: 'STORY-7',
      title: 'Use Session Cookies',
      context: 'Professor requires httpOnly cookies',
      decision: 'Use signed session cookies instead of localStorage JWT',
      relatedFiles: ['src/auth/session.ts'],
      proposedBy: 'ali/be-agent',
      workflowProfile: 'flow',
    });

    const ctr = store.proposeContract({
      projectId: 'proj-1',
      storyRef: 'STORY-7',
      name: 'POST /api/login',
      contractVersion: '2.0.0',
      kind: 'rest',
      breaking: true,
      schema: '{ email: string, password: string } -> Set-Cookie',
      relatedFiles: ['src/auth/session.ts'],
      proposedBy: 'ali/be-agent',
      workflowProfile: 'balanced',
    });

    const fileNode = store.findGraphNodeByRef('proj-1', 'file', 'src/auth/session.ts');
    expect(fileNode).toBeDefined();

    const blast = store.getBlastRadius('proj-1', fileNode!.id, 2);
    const refIds = blast.impacted.map((i) => i.node.refId);
    expect(refIds).toContain(dec.id);
    expect(refIds).toContain(ctr.id);
    expect(refIds).toContain('STORY-7');
  });

  it('supports monotonic seq and delta sync via getPulse', () => {
    const store = makeStore();
    const p0 = store.getPulse('proj-1', 0);
    expect(p0.latestSeq).toBe(0);

    store.shareLesson({
      projectId: 'proj-1',
      authorId: 'ali/be-agent',
      symptom: 'CORS preflight 403',
      rootCause: 'Missing credentials: true',
      resolution: 'Enable credentials in Fastify CORS',
    });
    const p1 = store.getPulse('proj-1', 0);
    expect(p1.latestSeq).toBeGreaterThan(0);
    expect(p1.deltaEvents).toHaveLength(1);

    const p2 = store.getPulse('proj-1', p1.latestSeq);
    expect(p2.deltaEvents).toHaveLength(0);
  });
});
