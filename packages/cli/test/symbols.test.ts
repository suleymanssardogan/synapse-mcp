import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { runHook, runJoin, symbolsAt, symbolsBetween, syncOnce } from '@synapse-mcp/cli';

const ADMIN = 'admin-token-0123456789abcdef';
const AGENT = 'agent-token-0123456789abcdef';

const SOURCE = `import fs from 'node:fs';

export function login() {
  return 1;
}

export function logout() {
  return 2;
}

export class Cart {
  add() {
    return 3;
  }

  clear() {
    return 4;
  }
}
`;

describe('cli symbols: which functions a change touches', () => {
  const nameOf = async (file: string, text: string, needle: string) => {
    const line = text.split('\n').findIndex((l) => l.includes(needle)) + 1;
    return symbolsAt(file, text, [[line, line]]);
  };

  it('tells functions and class methods apart in TypeScript', async () => {
    expect(await nameOf('a.ts', SOURCE, 'return 1')).toEqual(['login']);
    expect(await nameOf('a.ts', SOURCE, 'export function logout')).toEqual(['logout']);
    expect(await nameOf('a.ts', SOURCE, 'return 4')).toEqual(['Cart.clear']);
    expect(await nameOf('a.ts', SOURCE, 'export class Cart')).toEqual(['Cart']);
    expect(await nameOf('a.ts', SOURCE, 'import fs')).toEqual(['(imports)']);
  });

  it('reads JSX, Python, Go and Java', async () => {
    expect(await nameOf('a.tsx', 'const App = () => {\n  return <p>x</p>;\n};', '<p>')).toEqual(['App']);
    expect(await nameOf('a.py', 'class A:\n    @prop\n    def g(self):\n        return 1\n', 'return 1')).toEqual(['A.g']);
    expect(await nameOf('a.go', 'package m\n\nfunc (s *S) Get() int {\n\treturn 1\n}', 'return 1')).toEqual(['S.Get']);
    expect(await nameOf('A.java', 'class A {\n  int a, b;\n  void m() {\n    run();\n  }\n}', 'run()')).toEqual(['A.m']);
  });

  it('falls back to the whole file when it cannot be sure', async () => {
    expect(await symbolsAt('a.swift', 'func x() {}', [[1, 1]])).toBeUndefined();
    expect(await symbolsAt('a.ts', 'function (', [[1, 1]])).toBeUndefined();
  });

  it('names a renamed function by both names', async () => {
    const after = SOURCE.replace('function login', 'function signIn');
    expect(await symbolsBetween('a.ts', SOURCE, after)).toEqual(['login', 'signIn']);
  });
});

describe('cli: conflicts per function', () => {
  let dir: string;
  let storage: SqliteStorage;
  let app: ReturnType<typeof createHubServer>;
  let url: string;
  let messages: string[];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-fn-'));
    storage = new SqliteStorage(':memory:');
    messages = [];
    app = createHubServer({
      storage,
      agentToken: AGENT,
      adminToken: ADMIN,
      projectId: 'f',
      notify: (text) => messages.push(text),
    });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => {
    delete process.env.SYNAPSE_HOME;
    await app.close();
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A teammate with their own checkout on their own branch. */
  const teammate = async (name: string) => {
    const cwd = path.join(dir, name);
    const file = path.join(cwd, 'a.ts');
    const home = () => (process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`));
    fs.mkdirSync(cwd);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
    git('init', '-b', 'main');
    fs.writeFileSync(file, SOURCE);
    git('add', '.');
    git('commit', '-m', 'first');
    git('checkout', '-b', `${name}-work`);
    home();
    await runJoin({ cwd, url, code: storage.createInvite('f', name).code, adapters: [] });

    const hook = async (event: string, from: string, to: string, strict = false) => {
      home();
      const answer = await runHook(
        { hook_event_name: event, session_id: name, cwd, tool_input: { file_path: file, old_string: from, new_string: to } },
        { strict },
      );
      return answer.stdout;
    };
    return {
      plan: async (from: string, to: string, strict = false) =>
        JSON.stringify((await hook('PreToolUse', from, to, strict)) ?? null),
      edit: async (from: string, to: string) => {
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(from, to));
        await hook('PostToolUse', from, to);
      },
      sync: () => {
        home();
        return syncOnce(cwd);
      },
    };
  };
  const wipsOf = (member: string) => storage.getPulse('f').activeWips.filter((w) => w.memberId === member);

  it('guard asks for the same function and only notes a different one', async () => {
    const mert = await teammate('mert');
    const ayse = await teammate('ayse');
    await mert.edit('return 1', 'return 10');
    expect(wipsOf('mert')[0]!.symbols).toEqual({ 'a.ts': ['login'] });

    const same = await ayse.plan('return 1', 'return 11');
    expect(same).toContain('"permissionDecision":"ask"');
    expect(same).toContain('login in a.ts');
    expect(await ayse.plan('return 1', 'return 11', true)).toContain('"permissionDecision":"deny"');

    const other = await ayse.plan('return 2', 'return 20', true);
    expect(other).not.toContain('permissionDecision');
    expect(other).toContain('additionalContext');
    expect(storage.getStats('f').warnings).toBe(2);

    await ayse.edit('return 2', 'return 20');
    expect(messages).toEqual([]);
    const overview = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: { authorization: `Bearer ${AGENT}` } });
    expect(overview.json().conflicts).toEqual([]);
  });

  it('guard adds a second function to the claim it already holds', async () => {
    const mert = await teammate('mert');
    const ayse = await teammate('ayse');
    await ayse.edit('return 4', 'return 40');
    await mert.edit('return 1', 'return 10');
    await mert.edit('return 4', 'return 41');

    expect(wipsOf('mert')).toHaveLength(1);
    expect(wipsOf('mert')[0]!.symbols).toEqual({ 'a.ts': ['Cart.clear', 'login'] });
    expect(messages).toEqual(['Synapse: mert and ayse are both editing Cart.clear in a.ts']);
    const overview = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: { authorization: `Bearer ${AGENT}` } });
    expect(overview.json().conflicts).toEqual([
      expect.objectContaining({ file: 'a.ts', symbols: ['Cart.clear'] }),
    ]);
  });

  it('watch updates its claim in place and separates nearby work from overlaps', async () => {
    const events: string[] = [];
    const mert = await teammate('mert');
    const ayse = await teammate('ayse');
    await mert.edit('return 1', 'return 10');

    await ayse.edit('return 2', 'return 20');
    const first = await ayse.sync();
    expect(first.overlaps).toEqual([]);
    expect(first.nearby).toEqual(['a.ts (mert)']);
    const claimId = wipsOf('ayse').find((w) => w.sessionId.startsWith('watch-'))!.id;

    await ayse.edit('return 1', 'return 11');
    expect((await ayse.sync()).overlaps).toEqual(['login in a.ts (mert)']);
    expect(wipsOf('ayse').find((w) => w.sessionId.startsWith('watch-'))!.id).toBe(claimId);
    events.push(...storage.exportAudit('f').map((e) => e.action));
    expect(events).not.toContain('wip.released');
  });

  it('treats a claim without function names as the whole file', async () => {
    const ayse = await teammate('ayse');
    storage.registerSession({ projectId: 'f', sessionId: 's', memberId: 'mert', agentId: 'x', role: 'developer' });
    storage.claimWip({ projectId: 'f', sessionId: 's', memberId: 'mert', agentId: 'x', branch: 'b', files: ['a.ts'], intent: 'i' });
    expect(await ayse.plan('return 2', 'return 20')).toContain('"permissionDecision":"ask"');
  });

  it('only lets the owner change a claim', async () => {
    const mert = await teammate('mert');
    await mert.edit('return 1', 'return 10');
    const wip = wipsOf('mert')[0]!;
    const { token } = storage.redeemInvite('f', storage.createInvite('f', 'deniz').code);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/wip/${wip.id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { sessionId: wip.sessionId, files: ['b.ts'] },
    });
    expect(res.statusCode).toBe(403);
  });
});
