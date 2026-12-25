import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { configureProject, formatWorkspacePrStatus, workspacePrStatus } from '@synapse-mcp/cli';
import { SynapseConfigSchema } from '@synapse-mcp/core';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('summarizes repository handoffs and names the next unchecked task', () => {
  const markdown = formatWorkspacePrStatus({ claims: [], approvals: [], handoffs: [
    { repo: 'web', title: 'Adapt checkout', status: 'done', checklist: { verified: 2, total: 2 } },
    { repo: 'mobile', title: 'Adapt checkout', status: 'in_progress', checklist: { verified: 1, total: 2, next: 'Run mobile tests' } },
  ] });
  expect(markdown).toContain('web · 1/1 handoffs complete');
  expect(markdown).toContain('mobile · 0/1 handoffs complete · 1 in progress');
  expect(markdown).toContain('1/2 checks complete · Next — Run mobile tests');
});

it('previews renamed paths and updates only the authenticated author’s Synapse PR comment', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-pr-status-'));
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const agentToken = 'workspace-agent-fixture-1234';
  const storage = new SqliteStorage();
  const app = createWorkspaceServer({ storage, agentToken, adminToken: 'workspace-admin-fixture-1234', workspaceId,
    name: 'Product', repos: ['api'] });
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    configureProject(cwd, SynapseConfigSchema.parse({ projectId: 'api', workspaceId, hubUrl: `${url}/repos/api` }), []);
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:example/api.git'], { cwd });
    const marker = `<!-- synapse-workspace-status:${workspaceId}:api -->\n`;
    fs.writeFileSync(path.join(cwd, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const endpoint = process.argv[5];
if (endpoint.includes('/files?')) console.log(JSON.stringify([[{filename: 'new.ts', previous_filename: 'old.ts'}]]));
else if (endpoint === 'user') console.log(JSON.stringify({id: 7}));
else if (endpoint.includes('comments?')) console.log(JSON.stringify([[{id: 9, body: ${JSON.stringify(marker)}, user: {id: 4}}, {id: 10, body: 'My note', user: {id: 7}}, {id: 11, body: ${JSON.stringify(marker)}, user: {id: 7}}]]));
else {
  fs.writeFileSync('comment.json', JSON.stringify({args: process.argv.slice(5), body: JSON.parse(fs.readFileSync(0, 'utf8')).body}));
  console.log(JSON.stringify({ html_url: 'https://github.com/example/api/pull/4#issuecomment-11' }));
}
`, { mode: 0o755 });
    vi.stubEnv('PATH', `${cwd}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('SYNAPSE_AGENT_TOKEN', agentToken);
    storage.claimWip({ projectId: 'api', sessionId: 'one', memberId: '@team', agentId: 'bot', branch: 'feature', files: ['old.ts'], intent: 'Edit' });
    const pr = 'https://github.com/example/api/pull/4';
    await expect(workspacePrStatus({ cwd, url: 'https://github.com/example/other/pull/4', publish: true })).rejects.toThrow('match the GitHub remote');
    expect((await workspacePrStatus({ cwd, url: pr })).markdown).toContain('old.ts · &#64;team');
    const output = path.join(cwd, 'comment.json');
    expect(fs.existsSync(output)).toBe(false);
    expect((await workspacePrStatus({ cwd, url: pr, publish: true })).commentUrl).toContain('issuecomment-11');
    const published = JSON.parse(fs.readFileSync(output, 'utf8'));
    expect(published.args).toEqual(['repos/example/api/issues/comments/11', '--method', 'PATCH', '--input', '-']);
    expect(published.body).toMatch(/^<!-- synapse-workspace-status:/);
  } finally {
    await app.close();
    storage.close();
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
