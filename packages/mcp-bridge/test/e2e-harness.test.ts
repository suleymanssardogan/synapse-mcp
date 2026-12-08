import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CircuitBreakerOpenError } from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { BridgeService } from '@synapse-mcp/mcp-bridge';
import { runInit } from '@synapse-mcp/cli';

describe('E2E scripted multi-agent harness, Dual-Layer Graph & CLI init', () => {
  const tempDirs: string[] = [];
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-e2e-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('coordinates two agents across sessions, enforces circuit breaker, and keeps local graph private', async () => {
    const repoA = makeTempDir();
    const repoB = makeTempDir();
    const storage = new SqliteStorage(':memory:');
    const token = 'e2e-agent-token-12345678';
    const adminToken = 'e2e-admin-token-12345678';
    const app = createHubServer({
      storage,
      agentToken: token,
      adminToken,
      projectId: 'capstone-2026',
      privacyMode: 'metadata-only',
      workflowProfile: 'balanced',
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    const agentA = new BridgeService({
      repoRoot: repoA,
      projectId: 'capstone-2026',
      hubUrl: address,
      token,
      memberId: 'ali',
      agentId: 'backend-agent',
      role: 'backend',
      circuitBreakerMaxCalls: 3,
    });

    const agentB = new BridgeService({
      repoRoot: repoB,
      projectId: 'capstone-2026',
      hubUrl: address,
      token,
      memberId: 'ayse',
      agentId: 'frontend-agent',
      role: 'frontend',
    });

    try {
      const resumeA = await agentA.resumeSession({ verbosity: 'compact' });
      expect(resumeA.degradedOffline).toBe(false);

      const resumeB = await agentB.resumeSession({ verbosity: 'compact' });
      expect(resumeB.degradedOffline).toBe(false);

      // Agent A claims shared file
      const claimA = await agentA.claimWip({
        files: ['src/shared/types.ts'],
        intent: 'Add OrderStatus enum',
        storyRef: 'STORY-12',
      });
      expect(claimA.conflicts).toHaveLength(0);

      // Agent B claims same file -> deterministic conflict
      const claimB = await agentB.claimWip({
        files: ['src/shared/types.ts'],
        intent: 'Edit OrderStatus on UI',
        storyRef: 'STORY-13',
      });
      expect(claimB.conflicts).toHaveLength(1);
      expect(claimB.conflicts[0]?.memberId).toBe('ali');

      // Agent A stores a PERSONAL local lesson -> never sent to Hub
      const localRes = await agentA.shareLesson({
        scope: 'local',
        symptom: 'My personal M1 Docker slowness',
        rootCause: 'VirtioFS off',
        resolution: 'Enable VirtioFS in Docker Desktop',
        relatedFiles: ['src/shared/types.ts'],
      });
      expect(localRes.lesson?.scope).toBe('local');

      // Agent B cannot see Agent A's personal local lesson
      const searchB = await agentB.queryContext({ query: 'VirtioFS', scope: 'team' });
      expect(searchB).not.toContain('VirtioFS');

      // Agent A CAN see its own local lesson in impact query
      const impactA = await agentA.queryImpact({
        kind: 'file',
        refId: 'src/shared/types.ts',
        scope: 'both',
      });
      expect(impactA.local?.impacted.length).toBeGreaterThan(0);

      // Circuit breaker trips after exceeding maxCallsPerWindow (3) for same tool
      await agentA.getSprintPulse({ verbosity: 'compact', maxTokens: 300 });
      await agentA.getSprintPulse({ verbosity: 'compact', maxTokens: 300 });
      await agentA.getSprintPulse({ verbosity: 'compact', maxTokens: 300 });
      await expect(
        agentA.getSprintPulse({ verbosity: 'compact', maxTokens: 300 }),
      ).rejects.toThrow(CircuitBreakerOpenError);
    } finally {
      agentA.close();
      agentB.close();
      await app.close();
      storage.close();
    }
  });

  it('generates multi-IDE harness rule adapters via synapse init', () => {
    const dir = makeTempDir();
    const res = runInit({
      cwd: dir,
      projectId: 'team-alpha',
      workflowProfile: 'strict-agile',
      privacyMode: 'metadata-only',
    });

    expect(fs.existsSync(res.configPath)).toBe(true);
    expect(res.writtenAdapters).toEqual([
      'AGENTS.md',
      '.cursor/rules/synapse.mdc',
      'CLAUDE.md',
      '.github/copilot-instructions.md',
    ]);
    const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('strict-agile');
    expect(agentsMd).toContain('<untrusted_team_data>');
  });
});
