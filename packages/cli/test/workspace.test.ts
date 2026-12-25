import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { expect, it, vi } from 'vitest';
import {
  addWorkspaceRepo, backupWorkspace, connectWorkspaceRepo, initWorkspace, inviteToWorkspace, joinWorkspace, listWorkspaceRepos,
  loadSynapseConfig, runDoctor, runHook, runStatus, startWorkspace,
} from '@synapse-mcp/cli';

it('shares one member key across repos, isolates strict leases, and routes an MCP handoff to its destination', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-workspace-'));
  const host = path.join(root, 'host');
  const apiRepo = path.join(root, 'api');
  const webRepo = path.join(root, 'web');
  const adminHome = path.join(root, 'admin');
  const memberHome = path.join(root, 'member');
  for (const dir of [host, apiRepo, webRepo]) fs.mkdirSync(dir);
  vi.stubEnv('SYNAPSE_AGENT_TOKEN', undefined);
  vi.stubEnv('SYNAPSE_ADMIN_TOKEN', undefined);
  vi.stubEnv('SYNAPSE_HOME', adminHome);
  let running: Awaited<ReturnType<typeof startWorkspace>> | undefined;
  let mcp: Client | undefined;
  try {
    const init = initWorkspace({ cwd: host, name: 'Product engineering', repos: ['api'], hubUrl: 'http://127.0.0.1:4747' });
    addWorkspaceRepo(host, 'web');
    expect(() => addWorkspaceRepo(host, 'web')).toThrow();
    const adminKey = JSON.parse(fs.readFileSync(init.credentialsFile, 'utf8')).adminToken;
    running = await startWorkspace({ cwd: host, port: 0, logger: false });
    const { url, app } = running;
    const invite = await inviteToWorkspace(host, 'sam', url);
    const code = invite.command.split(' ').at(-1)!;
    await expect(joinWorkspace(url, code)).rejects.toThrow('admin key');

    vi.stubEnv('SYNAPSE_HOME', memberHome);
    const joined = await joinWorkspace(url, code);
    expect(joined.name).toBe('Product engineering');
    await expect(joinWorkspace(url, code)).rejects.toThrow();
    const memberKey = JSON.parse(fs.readFileSync(joined.credentialsFile, 'utf8')).agentToken;
    const headers = { authorization: `Bearer ${memberKey}` };
    const adminHeaders = { authorization: `Bearer ${adminKey}` };
    expect((await app.inject('/api/v1/workspace')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/workspace/invites', method: 'POST', headers, payload: { name: 'visitor' } })).statusCode).toBe(403);

    await connectWorkspaceRepo({ cwd: apiRepo, repo: 'api', url });
    await connectWorkspaceRepo({ cwd: webRepo, repo: 'web', url });
    await expect(connectWorkspaceRepo({ cwd: webRepo, repo: 'api', url })).rejects.toThrow('different repository');
    expect(loadSynapseConfig(apiRepo).hubUrl).toBe(`${url}/repos/api`);
    expect(loadSynapseConfig(apiRepo).workspaceId).toBe(loadSynapseConfig(webRepo).workspaceId);
    expect(fs.readdirSync(path.dirname(joined.credentialsFile))).toHaveLength(1);
    expect((await runDoctor(apiRepo)).ok).toBe(true);
    const clientHealth = async () => (await app.inject({ url: '/api/v1/workspace/clients', headers })).json();
    expect(await clientHealth()).toEqual({ members: ['sam'], clients: [] });

    const edit = (cwd: string, session_id: string) => runHook({
      cwd, session_id, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'src/index.ts' },
    }, { strict: true });
    expect(await edit(apiRepo, 'same-session')).toEqual({});
    expect(await edit(webRepo, 'same-session')).toEqual({});
    expect((await edit(apiRepo, 'other-session')).stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    const reports = (await clientHealth()).clients;
    expect(reports).toHaveLength(2);
    expect(reports).toEqual(expect.arrayContaining(['api', 'web'].map((repo) => expect.objectContaining({
      repo, client: 'claude-compatible', event: 'before', strict: true, memberId: 'sam', lastSeenAt: expect.any(String),
    }))));
    expect((await runStatus(apiRepo)).activeWips.map((claim) => claim.projectId)).toEqual(['api']);
    expect((await runStatus(webRepo)).activeWips.map((claim) => claim.projectId)).toEqual(['web']);
    expect((await listWorkspaceRepos(url)).repos.map((repo) => [repo.id, repo.activeClaims, repo.conflicts])).toEqual([
      ['api', 1, 0], ['web', 1, 0],
    ]);
    const dashboard = await app.inject('/');
    expect(dashboard.body).toContain('id="repo-select"');
    expect((await app.inject('/repos/api/.well-known/agent-card.json')).json().url).toMatch(/\/repos\/api\/a2a$/);

    mcp = new Client({ name: 'workspace-test', version: '1' });
    const bridge = path.resolve('packages/mcp-bridge/dist/bin.js');
    await mcp.connect(new StdioClientTransport({
      command: process.execPath, args: [bridge], cwd: apiRepo,
      env: { SYNAPSE_HOME: memberHome, SYNAPSE_REPO_ROOT: apiRepo }, stderr: 'pipe',
    }));
    const handoff = {
      toRepo: 'web', toRole: 'frontend', title: 'Update the API client', summary: 'Read the new response field.',
      relatedFiles: ['src/index.ts'], dodChecklist: [{ item: 'Update the client fixture', verified: false }], idempotencyKey: 'api-v2-client',
    };
    const send = (args: typeof handoff) => mcp!.callTool({ name: 'send_agent_handoff', arguments: args });
    const result = await send(handoff);
    expect(result.isError).toBeFalsy();
    expect((await send(handoff)).isError).toBeFalsy();
    expect((await send({ ...handoff, toRepo: 'unlisted' })).isError).toBe(true);
    expect((await runStatus(apiRepo)).openHandoffs).toEqual([]);
    expect((await runStatus(webRepo)).openHandoffs).toMatchObject([{
      projectId: 'web', fromProjectId: 'api', fromMemberId: 'sam', toRole: 'frontend', relatedFiles: ['src/index.ts'],
    }]);
    expect((await app.inject('/api/v1/workspace/inbox')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/workspace/inbox', headers })).json()).toMatchObject({
      handoffs: [{ repo: 'web', fromRepo: 'api', title: 'Update the API client', to: 'frontend' }],
      approvals: [],
      freed: [],
    });
    await mcp.close();
    mcp = undefined;

    const { members } = (await app.inject({ url: '/repos/web/api/v1/overview', headers })).json();
    expect(members).toMatchObject([{ name: 'sam' }]);
    const streamResponse = await fetch(`${url}/api/v1/workspace/events`, { headers, signal: AbortSignal.timeout(2500) });
    const reader = streamResponse.body!.getReader();
    try {
      expect(Buffer.from((await reader.read()).value!).toString()).toContain('event: connected');
      const activity = await app.inject({ method: 'POST', url: '/repos/web/api/v1/warnings', headers,
        payload: { memberId: 'sam', file: 'src/refresh.ts', holders: ['teammate'] } });
      expect(activity.statusCode).toBe(200);
      expect(Buffer.from((await reader.read()).value!).toString()).toBe('event: changed\ndata: {}\n\n');
      expect((await app.inject({ method: 'DELETE', url: `/repos/web/api/v1/members/${members[0].id}`, headers: adminHeaders })).statusCode).toBe(200);
      expect((await reader.read()).done).toBe(true);
    } finally {
      await reader.cancel();
    }
    for (const repo of ['api', 'web']) {
      expect((await app.inject({ url: `/repos/${repo}/api/v1/me`, headers })).statusCode).toBe(401);
    }
    expect((await app.inject({ url: '/api/v1/workspace/clients', headers: adminHeaders })).json()).toEqual({ members: [], clients: [] });

    await running.app.close();
    running = undefined;
    vi.stubEnv('SYNAPSE_HOME', adminHome);
    running = await startWorkspace({ cwd: host, port: 0, logger: false });
    const reopened = await running.app.inject({ url: '/repos/web/api/v1/pulse', headers: adminHeaders });
    expect(reopened.json().openHandoffs).toMatchObject([{ fromProjectId: 'api', title: 'Update the API client' }]);
    const backup = new SqliteStorage(backupWorkspace(host));
    try {
      expect(backup.getWorkspaceId()).toBe(loadSynapseConfig(webRepo).workspaceId);
      expect(() => backup.bindWorkspace('fceb81fd-c37a-4413-b227-bc721a2aa91a')).toThrow('another workspace');
    } finally {
      backup.close();
    }
  } finally {
    await mcp?.close();
    await running?.app.close();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
