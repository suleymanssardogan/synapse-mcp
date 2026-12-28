import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { createWorkspaceServer } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { bootstrapWorkspace, CHECKOUT_HOOK_ID_FILE, runHook } from '@synapse-mcp/cli';

it('resumes a partial multi-checkout bootstrap with the same invite and verifies a real hook report', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bootstrap-'));
  const api = path.join(root, 'api');
  const web = path.join(root, 'web');
  for (const cwd of [api, web]) execFileSync('git', ['init', '-q', cwd]);
  fs.mkdirSync(path.join(web, '.cursor'));
  const broken = path.join(web, '.cursor', 'hooks.json');
  fs.writeFileSync(broken, '{broken');
  vi.stubEnv('SYNAPSE_HOME', path.join(root, 'credentials'));
  vi.stubEnv('SYNAPSE_AGENT_TOKEN', undefined);
  const storage = new SqliteStorage();
  const workspaceId = '1f4d483e-900c-4eba-acaf-af2131f65d99';
  const app = createWorkspaceServer({ storage, workspaceId, name: 'Setup', repos: ['api', 'web'],
    agentToken: 'workspace-agent-fixture-1234', adminToken: 'workspace-admin-fixture-1234' });
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const invite = storage.createInvite(`workspace:${workspaceId}`, 'sam');
    const opts = { url, code: invite.code, mappings: [`api=${api}`, `web=${web}`], tools: ['cursor' as const], strict: true, waitSeconds: 0 };
    const first = await bootstrapWorkspace(opts);
    expect(first.results[0]).toMatchObject({ projectId: 'api', report: null });
    expect(first.results[1]).toMatchObject({ projectId: 'web', error: expect.stringContaining('hooks.json') });
    const [member] = storage.listMembers(`workspace:${workspaceId}`);
    expect(storage.listCheckoutSetups('api', member.id)).toMatchObject([{ tools: ['cursor'], verifiedAt: expect.any(String) }]);
    expect(storage.listCheckoutSetups('web', member.id)).toEqual([]);
    const marker = fs.readFileSync(path.join(api, CHECKOUT_HOOK_ID_FILE), 'utf8');
    await runHook({ hook_event_name: 'PreToolUse', session_id: 'probe', cwd: api, tool_name: 'Write',
      tool_input: { file_path: 'probe.ts' } }, { tool: 'cursor', strict: true });
    const firstHook = storage.listCheckoutSetups('api', member.id)[0];
    expect(firstHook).toMatchObject({ firstClient: 'cursor', firstHookAt: expect.any(String) });
    fs.unlinkSync(broken);
    const resumed = await bootstrapWorkspace(opts);
    expect(resumed.results[0]).toMatchObject({ projectId: 'api', report: { client: 'cursor' } });
    expect(resumed.results[1]).toMatchObject({ projectId: 'web', report: null });
    expect(fs.readFileSync(path.join(api, CHECKOUT_HOOK_ID_FILE), 'utf8')).toBe(marker);
    expect(storage.listCheckoutSetups('api', member.id)[0].firstHookAt).toBe(firstHook.firstHookAt);
    expect(storage.listMembers(`workspace:${workspaceId}`)).toHaveLength(1);
  } finally {
    await app.close();
    storage.close();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
