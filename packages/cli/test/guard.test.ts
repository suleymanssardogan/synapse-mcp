import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { handleHook, installGuard, runInit, runJoin } from '@synapse-mcp/cli';

const ADMIN = 'admin-token-0123456789abcdef';
const AGENT = 'agent-token-0123456789abcdef';

describe('cli guard: hooks that warn, claim and release', () => {
  let dir: string;
  let storage: SqliteStorage;
  let app: ReturnType<typeof createHubServer>;
  let url: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-guard-'));
    storage = new SqliteStorage(':memory:');
    app = createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'g' });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => {
    delete process.env.SYNAPSE_HOME;
    await app.close();
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const teammate = async (name: string) => {
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd);
    process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`);
    await runJoin({ cwd, url, code: storage.createInvite('g', name).code, adapters: [] });
    return (event: string, file?: string, strict = false) => {
      process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`);
      return handleHook(
        { hook_event_name: event, session_id: name, cwd, tool_input: file ? { file_path: path.join(cwd, file) } : undefined },
        { strict },
      );
    };
  };

  it('claims after an edit, warns a teammate, and releases at session end', async () => {
    const mert = await teammate('mert');
    const ahmet = await teammate('ahmet');

    expect(await mert('PreToolUse', 'src/a.ts')).toBeUndefined();
    await mert('PostToolUse', 'src/a.ts');
    await mert('PostToolUse', 'src/a.ts');
    expect(storage.getPulse('g').activeWips).toHaveLength(1);
    expect(await mert('PreToolUse', 'src/a.ts')).toBeUndefined();

    expect(JSON.stringify(await ahmet('PreToolUse', 'src/a.ts'))).toContain('"permissionDecision":"ask"');
    expect(JSON.stringify(await ahmet('PreToolUse', 'src/a.ts', true))).toContain('"permissionDecision":"deny"');

    await mert('SessionEnd');
    expect(await ahmet('PreToolUse', 'src/a.ts')).toBeUndefined();
  });

  it('keeps every claim of the session alive while edits continue', async () => {
    const mert = await teammate('mert');
    const expiry = (file: string) =>
      Date.parse(storage.getPulse('g').activeWips.find((w) => w.files.includes(file))!.expiresAt);
    const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

    await mert('PostToolUse', 'a.ts');
    const first = expiry('a.ts');
    await wait();
    await mert('PostToolUse', 'a.ts');
    const second = expiry('a.ts');
    expect(second).toBeGreaterThan(first);

    await wait();
    await mert('PostToolUse', 'b.ts');
    expect(expiry('a.ts')).toBeGreaterThan(second);
    expect(storage.getPulse('g').activeWips).toHaveLength(2);
  });

  it('ignores files outside the project', async () => {
    const mert = await teammate('mert');
    await mert('PostToolUse', '../outside.ts');
    expect(storage.getPulse('g').activeWips).toHaveLength(0);
  });

  it('installs once and keeps other hooks', () => {
    runInit({ cwd: dir, projectId: 'g', agentToken: AGENT, adapters: [] });
    const file = path.join(dir, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }));
    installGuard(dir);
    installGuard(dir, { strict: true });
    const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse;
    expect(hooks).toHaveLength(2);
    expect(hooks[0].hooks[0].command).toBe('mine');
    expect(hooks[1].hooks[0].command).toContain('--strict');
  });
});
