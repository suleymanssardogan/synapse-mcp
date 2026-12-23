import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { loadCredentials, runInit, runInvite, runJoin } from '@synapse-mcp/cli';

const ADMIN = 'admin-token-0123456789abcdef';
const AGENT = 'agent-token-0123456789abcdef';

describe('cli invite and join', () => {
  const originalHome = process.env.SYNAPSE_HOME;
  let dir: string;
  let storage: SqliteStorage;
  let app: ReturnType<typeof createHubServer>;
  let url: string;

  const machine = (name: string) => {
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd, { recursive: true });
    process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`);
    return cwd;
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-join-'));
    storage = new SqliteStorage(':memory:');
    app = createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'j' });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => {
    process.env.SYNAPSE_HOME = originalHome;
    await app.close();
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses on the admin machine without spending the code or saving a member', async () => {
    const admin = machine('admin');
    runInit({ cwd: admin, projectId: 'j', hubUrl: url, agentToken: AGENT, adminToken: ADMIN, adapters: [] });
    const { code } = await runInvite(admin, 'ayse');

    await expect(runJoin({ cwd: admin, url, code, adapters: [] })).rejects.toThrow(/admin key/);
    expect(storage.listMembers('j')).toEqual([]);
    expect(loadCredentials('j')?.adminToken).toBe(ADMIN);

    const joined = await runJoin({ cwd: machine('ayse'), url, code, adapters: [] });
    expect(joined.name).toBe('ayse');
    expect(storage.listMembers('j').map((m) => m.name)).toEqual(['ayse']);
  });

  it('prints a join command that runs from a clone, where there is no synapse command', async () => {
    const admin = machine('admin');
    runInit({ cwd: admin, projectId: 'j', hubUrl: url, agentToken: AGENT, adminToken: ADMIN, adapters: [] });
    const { command, cloneCommand, code } = await runInvite(admin, 'ayse', 'http://hub.local:4747/');

    expect(command).toBe(`synapse join http://hub.local:4747 ${code}`);
    const [node, bin, ...args] = cloneCommand.split(' ');
    expect(node).toBe('node');
    expect(args).toEqual(['join', 'http://hub.local:4747', code]);

    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const help = execFileSync(process.execPath, [bin!.replace('/path/to/synapse-mcp', repoRoot), 'join', '--help'], {
      encoding: 'utf8',
    });
    expect(help).toContain('join [options] <url> <code>');
  });
});
