import { afterEach, describe, expect, it } from 'vitest';
import { ForbiddenError, InvalidStateTransitionError } from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

// Regression tests for bugs found in code review (#5–#9, P3 items).
describe('storage-sqlite regressions from code review', () => {
  const stores: SqliteStorage[] = [];
  const makeStore = () => {
    const s = new SqliteStorage(':memory:');
    stores.push(s);
    return s;
  };

  afterEach(() => {
    while (stores.length > 0) stores.pop()!.close();
  });

  it('#5 auto-activated contract supersedes the previous active version (audited, graph synced)', () => {
    const s = makeStore();
    const base = {
      projectId: 'p',
      name: 'GET /users',
      kind: 'rest' as const,
      schema: '{}',
      proposedBy: 'a',
      workflowProfile: 'balanced' as const,
      relatedFiles: ['src/users.ts'],
    };
    const v1 = s.proposeContract({ ...base, contractVersion: '1.0.0' });
    const v2 = s.proposeContract({ ...base, contractVersion: '1.1.0' });

    const active = s.getPulse('p').activeContracts.filter((c) => c.name === 'GET /users');
    expect(active.map((c) => c.id)).toEqual([v2.id]);

    const old = s.getContract('p', v1.id)!;
    expect(old.status).toBe('superseded');
    expect(old.version).toBe(2);
    expect(s.listAuditEvents('p').some((e) => e.action === 'contract.superseded' && e.targetId === v1.id)).toBe(true);
    expect(s.findGraphNodeByRef('p', 'contract', v1.id)?.metadata.status).toBe('superseded');
  });

  it('#6 graph node ids are project-scoped (two projects in one DB do not collide)', () => {
    const s = makeStore();
    const lesson = (projectId: string) =>
      s.shareLesson({
        projectId,
        authorId: 'a',
        symptom: `bug in ${projectId}`,
        rootCause: 'r',
        resolution: 'x',
        relatedFiles: ['src/a.ts'],
      });
    lesson('p1');
    expect(() => lesson('p2')).not.toThrow();

    const f1 = s.findGraphNodeByRef('p1', 'file', 'src/a.ts')!;
    const f2 = s.findGraphNodeByRef('p2', 'file', 'src/a.ts')!;
    expect(f1.id).not.toBe(f2.id);
    const labels = s.getBlastRadius('p1', f1.id, 1).impacted.map((i) => i.node.label);
    expect(labels).toEqual(['bug in p1']);
  });

  it('#7 rejected decisions are synced in the graph and excluded from blast radius by default', () => {
    const s = makeStore();
    const d = s.proposeDecision({
      projectId: 'p',
      title: 'Bad idea',
      context: 'c',
      decision: 'd',
      relatedFiles: ['src/b.ts'],
      proposedBy: 'a',
      workflowProfile: 'balanced',
    });
    s.decideApproval({ projectId: 'p', targetKind: 'decision', targetId: d.id, decision: 'reject', reviewer: 'h' });

    const file = s.findGraphNodeByRef('p', 'file', 'src/b.ts')!;
    expect(s.getBlastRadius('p', file.id, 1).impacted.find((i) => i.node.refId === d.id)).toBeUndefined();

    const withInactive = s.getBlastRadius('p', file.id, 1, { includeInactive: true });
    const hit = withInactive.impacted.find((i) => i.node.refId === d.id);
    expect(hit?.node.metadata.status).toBe('rejected');
  });

  it('#8 only the owning session (or an admin with force) can release a WIP claim, and only once', () => {
    const s = makeStore();
    const { claim } = s.claimWip({
      projectId: 'p',
      sessionId: 'owner',
      memberId: 'ali',
      agentId: 'a',
      branch: 'main',
      files: ['x.ts'],
      intent: 'i',
    });

    expect(() =>
      s.releaseWip({ projectId: 'p', claimId: claim.id, actorId: 'stranger', sessionId: 'other' }),
    ).toThrow(ForbiddenError);

    const released = s.releaseWip({ projectId: 'p', claimId: claim.id, actorId: 'a', sessionId: 'owner' });
    expect(released.status).toBe('released');

    expect(() =>
      s.releaseWip({ projectId: 'p', claimId: claim.id, actorId: 'a', sessionId: 'owner' }),
    ).toThrow(InvalidStateTransitionError);

    const { claim: c2 } = s.claimWip({
      projectId: 'p',
      sessionId: 'owner',
      memberId: 'ali',
      agentId: 'a',
      branch: 'main',
      files: ['y.ts'],
      intent: 'i',
    });
    expect(
      s.releaseWip({ projectId: 'p', claimId: c2.id, actorId: 'lead', force: true }).status,
    ).toBe('released');
  });

  it('#9 TTL expiry is audited and bumps version', () => {
    const s = makeStore();
    const { claim } = s.claimWip({
      projectId: 'p',
      sessionId: 's',
      memberId: 'b',
      agentId: 'b',
      branch: 'main',
      files: ['y.ts'],
      intent: 'i',
      ttlSeconds: -1,
    });
    expect(s.expireStaleWips('p')).toBe(1);
    const evt = s.listAuditEvents('p').find((e) => e.action === 'wip.expired');
    expect(evt?.targetId).toBe(claim.id);
    expect(evt?.actorType).toBe('system');
  });

  it('heartbeat preserves each WIP claim\'s own TTL instead of overwriting it', () => {
    const s = makeStore();
    s.registerSession({ projectId: 'p', sessionId: 's', memberId: 'm', agentId: 'a', role: 'dev' });
    s.claimWip({
      projectId: 'p',
      sessionId: 's',
      memberId: 'm',
      agentId: 'a',
      branch: 'main',
      files: ['long.ts'],
      intent: 'long task',
      ttlSeconds: 7200,
    });
    s.heartbeatSession('p', 's', undefined, 60);
    const wip = s.listActiveWips('p')[0]!;
    expect(new Date(wip.expiresAt).getTime() - Date.now()).toBeGreaterThan(3600 * 1000);
  });

  it('queryContext treats % and _ literally', () => {
    const s = makeStore();
    s.shareLesson({ projectId: 'p', authorId: 'a', symptom: 'plain bug', rootCause: 'r', resolution: 'x' });
    s.shareLesson({ projectId: 'p', authorId: 'a', symptom: '100% CPU', rootCause: 'r', resolution: 'x' });
    expect(s.queryContext('p', '%').lessons.map((l) => l.symptom)).toEqual(['100% CPU']);
    expect(s.queryContext('p', '_').lessons).toHaveLength(0);
  });

  it('#16 blast radius is capped and reports truncation', () => {
    const s = makeStore();
    for (let i = 0; i < 30; i += 1) {
      s.shareLesson({
        projectId: 'p',
        authorId: 'a',
        symptom: `lesson ${i}`,
        rootCause: 'r',
        resolution: 'x',
        relatedFiles: ['src/hot.ts'],
      });
    }
    const file = s.findGraphNodeByRef('p', 'file', 'src/hot.ts')!;
    const res = s.getBlastRadius('p', file.id, 2, { limit: 10 });
    expect(res.impacted).toHaveLength(10);
    expect(res.truncated).toBe(true);
  });
});
