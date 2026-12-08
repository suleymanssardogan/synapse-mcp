import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { credentialsPath, loadCredentials, runApproval, runInit } from '@synapse-mcp/cli';

// Regression tests for P0 #3 (token leaking into git) and P3 (unpublished npx snippet).
describe('CLI init secret handling regressions from code review', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-init-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('#3 keeps tokens out of the repo, stores them 0600 outside it, and gitignores .synapse/', () => {
    const repo = tmp();
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    const projectId = `proj-${path.basename(repo)}`;

    runInit({ cwd: repo, projectId });
    runInit({ cwd: repo, projectId }); // idempotent

    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.synapse.json'), 'utf8'));
    expect(JSON.stringify(cfg)).not.toMatch(/token/i);

    const credFile = credentialsPath(projectId);
    expect(credFile.startsWith(repo)).toBe(false);
    expect(fs.statSync(credFile).mode & 0o777).toBe(0o600);
    const creds = loadCredentials(projectId)!;
    expect(creds.agentToken).not.toBe(creds.adminToken);

    const gitignore = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
    expect(gitignore.match(/^\.synapse\/$/gm)).toHaveLength(1);
  });

  it('a teammate joining with only the agent token cannot run HITL approvals', async () => {
    const repo = tmp();
    const projectId = `join-${path.basename(repo)}`;
    runInit({ cwd: repo, projectId, agentToken: 'shared-agent-token-0123456789' });
    expect(loadCredentials(projectId)?.adminToken).toBeUndefined();
    await expect(
      runApproval({ cwd: repo, targetKind: 'decision', targetId: 'x', decision: 'approve' }),
    ).rejects.toThrow(/admin/i);
  });

  it('generates an MCP config that points at a real local bridge binary', () => {
    const repo = tmp();
    const { mcpConfig } = runInit({ cwd: repo, projectId: `cfg-${path.basename(repo)}` });
    const server = (mcpConfig as { mcpServers: { synapse: { command: string; args: string[] } } }).mcpServers.synapse;
    expect(server.command).toBe('node');
    expect(fs.existsSync(server.args[0]!)).toBe(true);
  });
});
