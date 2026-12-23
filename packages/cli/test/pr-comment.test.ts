import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installPrComment } from '@synapse-mcp/cli';

describe('cli pr-comment: the GitHub workflow script', () => {
  let dir: string;
  let server: http.Server;
  let comments: Array<{ id: number; body: string; user: { type: string } }>;
  const repo = () => path.join(dir, 'work');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo(), encoding: 'utf8', stdio: 'pipe' }).trim();
  const branch = (name: string, files: Record<string, string>) => {
    git('checkout', '-q', '-B', name, 'main');
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(repo(), file), text);
    git('add', '.');
    git('commit', '-q', '-m', name);
    git('push', '-q', '-f', 'origin', name);
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-pr-'));
    execFileSync('git', ['init', '-q', '--bare', path.join(dir, 'origin.git')]);
    execFileSync('git', ['init', '-q', '-b', 'main', repo()]);
    git('remote', 'add', 'origin', path.join(dir, 'origin.git'));
    installPrComment(repo());
    fs.writeFileSync(path.join(repo(), 'a.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('push', '-q', 'origin', 'main');

    comments = [];
    server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const url = req.url!;
      const body = raw ? (JSON.parse(raw) as { body: string }).body : '';
      let answer: unknown = [];
      if (req.method === 'POST') comments.push({ id: 1, body, user: { type: 'Bot' } });
      else if (req.method === 'PATCH') comments[0]!.body = body;
      else if (url.includes('/comments')) answer = comments;
      else if (url.includes('/pulls')) answer = [{ number: 7, user: { login: 'mert' }, head: { ref: 'clash', repo: { full_name: 'o/r' } } }];
      res.end(JSON.stringify(answer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterEach(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = () =>
    promisify(execFile)(process.execPath, ['.github/synapse-overlap.mjs'], {
      cwd: repo(),
      env: {
        ...process.env,
        GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_TOKEN: 't',
        PR_NUMBER: '9',
        HEAD_REF: 'mine',
        HEAD_SHA: git('rev-parse', 'mine'),
        BASE_REF: 'main',
      },
    });

  it('names real conflicts, keeps one comment and clears it when the overlap is gone', async () => {
    branch('clash', { 'a.txt': 'X\n2\n3\n4\n5\n6\n7\n8\n9\n' });
    branch('far_away', { 'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\nZ\n' });
    branch('other', { 'b.txt': 'b\n' });
    branch('mine', { 'a.txt': 'Y\n2\n3\n4\n5\n6\n7\n8\n9\n' });
    await run();
    await run();
    expect(comments).toHaveLength(1);
    const lines = comments[0]!.body.split('\n');
    expect(lines[1]).toContain('2 other branches change the same files');
    expect(lines[3]).toMatch(/pull\/7.*clash.*mert.*\*\*Conflicts in <code>a\.txt<\/code>\.\*\*/);
    expect(lines[4]).toMatch(/far&#95;away.*Git can merge them/);
    expect(comments[0]!.body).not.toContain('other<');

    branch('clash', { 'c.txt': 'c\n' });
    branch('far_away', { 'c.txt': 'c\n' });
    await run();
    expect(comments[0]!.body).toContain('no other recent branch');
  });

  it('stays silent when nothing overlaps', async () => {
    branch('other', { 'b.txt': 'b\n' });
    branch('mine', { 'c.txt': 'c\n' });
    await run();
    expect(comments).toEqual([]);
  });
});
