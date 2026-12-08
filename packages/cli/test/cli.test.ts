import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import {
  runApproval,
  runAudit,
  runDoctor,
  runInit,
  runStatus,
} from '@synapse-mcp/cli';

describe('CLI End-to-End: init, status, approve, reject, audit, doctor', () => {
  const tempDirs: string[] = [];
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-cli-e2e-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('runs full HITL approval, rejection, status, audit, and doctor lifecycle', async () => {
    const dir = makeTempDir();
    const storage = new SqliteStorage(':memory:');
    const agentToken = 'cli-e2e-agent-token-12345';
    const adminToken = 'cli-e2e-admin-token-12345';

    const app = createHubServer({
      storage,
      agentToken,
      adminToken,
      projectId: 'cli-proj',
      workflowProfile: 'strict-agile',
      privacyMode: 'metadata-only',
    });
    const hubUrl = await app.listen({ host: '127.0.0.1', port: 0 });

    try {
      runInit({
        cwd: dir,
        projectId: 'cli-proj',
        hubUrl,
        agentToken,
        adminToken,
        workflowProfile: 'strict-agile',
        privacyMode: 'metadata-only',
      });

      // Doctor passes when config, AGENTS.md, and Hub are all healthy
      const doc = await runDoctor(dir);
      expect(doc.ok).toBe(true);

      // Seed 2 pending decisions
      const d1 = storage.proposeDecision({
        projectId: 'cli-proj',
        storyRef: 'STORY-1',
        title: 'Adopt Hexagonal Architecture',
        context: 'Need clean boundaries',
        decision: 'Separate core from adapters',
        proposedBy: 'dev/agent',
        workflowProfile: 'strict-agile',
      });
      const d2 = storage.proposeDecision({
        projectId: 'cli-proj',
        storyRef: 'STORY-2',
        title: 'Drop all tests',
        context: 'Shortcut',
        decision: 'No tests',
        proposedBy: 'dev/agent',
        workflowProfile: 'strict-agile',
      });

      const statusBefore = await runStatus(dir);
      expect(statusBefore.pendingApprovals).toHaveLength(2);

      // Approve d1, Reject d2
      await runApproval({
        cwd: dir,
        targetKind: 'decision',
        targetId: d1.id,
        decision: 'approve',
        reviewer: 'suleyman',
      });
      await runApproval({
        cwd: dir,
        targetKind: 'decision',
        targetId: d2.id,
        decision: 'reject',
        reviewer: 'suleyman',
        reason: 'Tests are mandatory',
      });

      const statusAfter = await runStatus(dir);
      expect(statusAfter.pendingApprovals).toHaveLength(0);
      expect(statusAfter.recentDecisions.some((d) => d.id === d1.id)).toBe(true);
      expect(statusAfter.recentDecisions.some((d) => d.id === d2.id)).toBe(false);

      const audit = await runAudit(dir, 20);
      expect(audit.some((e) => e.action === 'approval.approve')).toBe(true);
      expect(audit.some((e) => e.action === 'approval.reject')).toBe(true);
    } finally {
      await app.close();
      storage.close();
    }
  });
});
