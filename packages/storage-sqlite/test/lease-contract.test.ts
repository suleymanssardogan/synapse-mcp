import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { MIGRATION_001_INIT } from '../src/migrations.js';

describe('coordination contract v1: heartbeat cannot revive an expired lease', () => {
  let store: SqliteStorage;
  const start = new Date('2026-01-01T00:00:00Z');

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    store = new SqliteStorage(':memory:');
    store.registerSession({ projectId: 'p', sessionId: 'owner', memberId: 'm', agentId: 'a', role: 'dev' });
  });

  afterEach(() => {
    store.close();
    vi.useRealTimers();
  });

  it.each([60_000, 60_001])('expires a lease before heartbeat renewal at +%i ms, exactly once', (elapsed) => {
    const { claim } = store.claimWip({
      projectId: 'p', sessionId: 'owner', memberId: 'm', agentId: 'a',
      branch: 'main', files: ['src/shared.ts'], intent: 'edit', ttlSeconds: 60,
    });
    vi.setSystemTime(start.getTime() + elapsed);
    store.heartbeatSession('p', 'owner');
    store.heartbeatSession('p', 'owner');

    expect(store.listActiveWips('p')).toHaveLength(0);
    const events = store.listAuditEvents('p').filter((e) => e.action === 'wip.expired');
    expect(events).toHaveLength(1);
    expect(events[0]?.targetId).toBe(claim.id);
    expect(events[0]?.actorType).toBe('system');
    expect(store.expireStaleWips('p')).toBe(0);

    const next = store.claimWip({
      projectId: 'p', sessionId: 'next', memberId: 'm', agentId: 'b',
      branch: 'main', files: ['src/shared.ts'], intent: 'take over',
    });
    expect(next.conflicts).toHaveLength(0);
  });

  it('renews a still-valid lease with its own TTL and preserves legacy warning-only conflicts', () => {
    const { claim } = store.claimWip({
      projectId: 'p', sessionId: 'owner', memberId: 'm', agentId: 'a',
      branch: 'main', files: ['src/shared.ts'], intent: 'edit', ttlSeconds: 60,
    });
    vi.setSystemTime(start.getTime() + 59_999);
    store.heartbeatSession('p', 'owner', undefined, 300);
    expect(store.listActiveWips('p')[0]?.expiresAt).toBe(new Date(start.getTime() + 119_999).toISOString());
    expect(store.listAuditEvents('p').filter((e) => e.action === 'wip.expired')).toHaveLength(0);

    const second = store.claimWip({
      projectId: 'p', sessionId: 'next', memberId: 'm', agentId: 'b',
      branch: 'other', files: ['./src/shared.ts'], intent: 'conflicting edit',
    });
    expect(second.conflicts[0]?.conflictingClaimId).toBe(claim.id);
    expect(second.claim.status).toBe('active');
    expect(store.listActiveWips('p')).toHaveLength(2);
  });

  it('expires a historical schema-v1 claim after migration and reopening without rewriting old events', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-legacy-'));
    const filename = path.join(dir, 'legacy.db');
    const legacy = new DatabaseSync(filename);
    try {
      legacy.exec(MIGRATION_001_INIT);
      legacy.prepare('INSERT INTO schema_migrations VALUES (1, ?)').run(start.toISOString());
      legacy.prepare(`INSERT INTO sessions
        (session_id, project_id, member_id, agent_id, role, updated_at, expires_at)
        VALUES ('owner', 'p', 'm', 'a', 'dev', ?, ?)`)
        .run(start.toISOString(), new Date(start.getTime() + 3_600_000).toISOString());
      legacy.prepare(`INSERT INTO wip_claims
        (id, project_id, session_id, member_id, agent_id, sprint_id, branch,
         files_json, intent, status, version, seq, updated_at, expires_at)
        VALUES ('old-claim', 'p', 'owner', 'm', 'a', 'sprint-1', 'main',
                '["src/shared.ts"]', 'legacy edit', 'active', 1, 1, ?, ?)`)
        .run(start.toISOString(), new Date(start.getTime() + 60_000).toISOString());
      legacy.prepare(`INSERT INTO audit_events
        (seq, event_id, project_id, actor_type, actor_id, action, target_kind, target_id, payload_hash, summary, timestamp)
        VALUES (1, 'old-event', 'p', 'agent', 'a', 'wip.claimed', 'wip', 'old-claim', 'historical-hash', 'legacy claim', ?)`)
        .run(start.toISOString());
    } finally {
      legacy.close();
    }
    try {
      vi.setSystemTime(start.getTime() + 60_000);
      const reopened = new SqliteStorage(filename);
      try {
        reopened.heartbeatSession('p', 'owner');
        expect(reopened.listActiveWips('p')).toHaveLength(0);
        const events = reopened.listAuditEvents('p');
        expect(events.find((e) => e.seq === 1)?.payloadHash).toBe('historical-hash');
        expect(events.filter((e) => e.action === 'wip.expired')).toHaveLength(1);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
