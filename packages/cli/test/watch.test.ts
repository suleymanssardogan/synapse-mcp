import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { pendingFiles, runInit, syncOnce } from '@synapse-mcp/cli';

const ADMIN = 'admin-token-0123456789abcdef';
const AGENT = 'agent-token-0123456789abcdef';

describe('cli watch: claims follow git, not the editor', () => {
  let dir: string;
  afterEach(() => {
    delete process.env.SYNAPSE_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('claims unmerged work, reports overlaps and releases after merge', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-watch-'));
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.ts'), '1');
    git('add', 'a.ts');
    git('commit', '-m', 'first');

    const storage = new SqliteStorage(':memory:');
    const messages: string[] = [];
    const app = createHubServer({
      storage,
      agentToken: AGENT,
      adminToken: ADMIN,
      projectId: 'w',
      notify: (text) => messages.push(text),
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.SYNAPSE_HOME = path.join(dir, 'home');
    runInit({ cwd: repo, projectId: 'w', hubUrl: url, agentToken: AGENT, adapters: ['agents-md'] });
    storage.registerSession({ projectId: 'w', sessionId: 's', memberId: 'mert', agentId: 'x', role: 'developer' });
    storage.claimWip({ projectId: 'w', sessionId: 's', memberId: 'mert', agentId: 'x', branch: 'b', files: ['a.ts'], intent: 'i' });

    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'a.ts'), '2');
    fs.writeFileSync(path.join(repo, 'ğ.ts'), 'new');
    expect(pendingFiles(repo)).toEqual(['.gitignore', 'a.ts', 'ğ.ts']);

    const first = await syncOnce(repo);
    expect(first.overlaps).toEqual(['a.ts (mert)']);
    await syncOnce(repo);
    expect(storage.getPulse('w').activeWips.filter((w) => w.memberId !== 'mert')).toHaveLength(1);
    expect(messages).toHaveLength(1);

    git('add', 'a.ts', 'ğ.ts', '.gitignore');
    git('commit', '-m', 'work');
    expect((await syncOnce(repo)).files).toContain('a.ts');
    git('checkout', 'main');
    git('merge', 'feat');
    expect((await syncOnce(repo)).files).toEqual([]);
    expect(storage.getPulse('w').activeWips).toHaveLength(1);

    storage.recordWarning('w', 'mert', 'a.ts', ['ahmet']);
    expect(storage.getStats('w').warnings).toBe(1);
    expect(storage.exportAudit('w').length).toBeGreaterThan(3);
    const copy = path.join(dir, 'copy.db');
    storage.backupTo(copy);
    expect(fs.statSync(copy).size).toBeGreaterThan(0);

    await app.close();
    storage.close();
  });
});
