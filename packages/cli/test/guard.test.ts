import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { HookInput, HookTool, askForFile, collectFreed, runDoctor, runHook, runInit, runJoin, setupTools } from '@synapse-mcp/cli';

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
    const hook = async (event: string, file?: string, strict = false) => {
      process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`);
      const answer = await runHook(
        { hook_event_name: event, session_id: name, cwd, tool_input: file ? { file_path: path.join(cwd, file) } : undefined },
        { strict },
      );
      return answer.stdout;
    };
    // Runs something on this teammate's machine.
    const at = <T>(work: () => Promise<T>) => {
      process.env.SYNAPSE_HOME = path.join(dir, `${name}-home`);
      return work();
    };
    const run = (input: HookInput, opts: { tool?: HookTool; strict?: boolean } = {}) => at(() => runHook(input, opts));
    return Object.assign(hook, { cwd, at, run });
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

  it('lets only one simultaneous strict edit reach disk and allows the other after release', async () => {
    const mert = await teammate('mert');
    const ahmet = await teammate('ahmet');
    const tryEdit = async (person: typeof mert) => {
      const decision = await person('PreToolUse', 'shared.ts', true);
      if (!decision) fs.writeFileSync(path.join(person.cwd, 'shared.ts'), 'edited');
      return { person, decision };
    };
    const results = await Promise.all([tryEdit(mert), tryEdit(ahmet)]);
    const blocked = results.filter((result) => result.decision);
    expect(blocked).toHaveLength(1);
    const loser = blocked[0]!;
    const winner = results.find((result) => !result.decision)!;
    expect(loser.decision).toMatchObject({ hookSpecificOutput: {
      permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('lease expires at'),
    } });
    expect(fs.existsSync(path.join(loser.person.cwd, 'shared.ts'))).toBe(false);
    expect(storage.getPulse('g').activeWips).toHaveLength(1);
    expect(await winner.person('PreToolUse', 'shared.ts', true)).toBeUndefined();
    expect(storage.getPulse('g').activeWips).toHaveLength(1);
    expect(await loser.person('PreToolUse', 'shared.ts', true)).toBeDefined();
    await winner.person('SessionEnd', undefined, true);
    expect((await tryEdit(loser.person)).decision).toBeUndefined();
  });

  it('rejects a conflicting multi-file edit atomically, including across sessions of the same member', async () => {
    const mert = await teammate('mert');
    await mert('PreToolUse', 'held.ts', true);
    const patch = '*** Begin Patch\n*** Add File: free.ts\n+x\n*** Add File: held.ts\n+y\n*** End Patch';
    const reply = await mert.run({ hook_event_name: 'PreToolUse', session_id: 'second', cwd: mert.cwd,
      tool_name: 'apply_patch', tool_input: { command: patch } }, { tool: 'codex', strict: true });
    expect(reply.stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(storage.getPulse('g').activeWips.flatMap((claim) => claim.files)).toEqual(['held.ts']);
  });

  it('reserves different functions independently and keeps both claims through post-edit hooks', async () => {
    const mert = await teammate('mert');
    const ahmet = await teammate('ahmet');
    const source = 'export function one() { return 1; }\nexport function two() { return 2; }\n';
    for (const person of [mert, ahmet]) fs.writeFileSync(path.join(person.cwd, 'shared.ts'), source);
    const edit = (person: typeof mert, event: string, session_id: string, old_string: string) => person.run({
      hook_event_name: event, session_id, cwd: person.cwd, tool_name: 'Edit',
      tool_input: { file_path: 'shared.ts', old_string, new_string: 'return 3' },
    }, { strict: true });
    expect(await edit(mert, 'PreToolUse', 'one', 'return 1')).toEqual({});
    expect((await edit(ahmet, 'PreToolUse', 'two', 'return 2')).stdout).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining('other functions') },
    });
    await edit(mert, 'PostToolUse', 'one', 'return 1');
    expect(storage.getPulse('g').activeWips.map((claim) => claim.symbols?.['shared.ts']).sort()).toEqual([['one'], ['two']]);
  });

  it('denies strict edits while the Hub cannot confirm a reservation and resumes when it can', async () => {
    const mert = await teammate('mert');
    const config = path.join(mert.cwd, '.synapse.json');
    const original = fs.readFileSync(config, 'utf8');
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(original), hubUrl: 'http://127.0.0.1:1' }));
    expect(await mert('PreToolUse', 'shared.ts', true)).toMatchObject({ hookSpecificOutput: {
      permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('could not confirm'),
    } });
    expect(storage.getPulse('g').activeWips).toHaveLength(0);
    fs.writeFileSync(config, original);
    expect(await mert('PreToolUse', 'shared.ts', true)).toBeUndefined();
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

  it('warns every tool in the format it reads', async () => {
    const mert = await teammate('mert');
    const ahmet = await teammate('ahmet');
    await mert('PostToolUse', 'a.ts');
    const file = path.join(ahmet.cwd, 'a.ts');
    const run = (tool: HookTool | undefined, input: HookInput, strict = false) => ahmet.run(input, { tool, strict });
    const PATCH = '*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch';

    const cursor = { hook_event_name: 'preToolUse', conversation_id: 'c1', tool_name: 'Write', tool_input: { file_path: file } };
    expect((await run('cursor', cursor)).stdout).toMatchObject({ permission: 'deny', agent_message: expect.stringContaining('mert') });
    // The person said "go ahead": the same edit passes, unless the team chose to block.
    expect((await run('cursor', cursor)).stdout).toEqual({ permission: 'allow' });
    expect((await run('cursor', cursor, true)).stdout).toMatchObject({ permission: 'deny' });

    const codex = { hook_event_name: 'PreToolUse', session_id: 'x1', cwd: ahmet.cwd, tool_name: 'apply_patch', tool_input: { command: PATCH } };
    expect((await run('codex', codex)).stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect((await run('codex', codex)).stdout).toBeUndefined();
    expect((await run('codex', codex, true)).stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });

    const gemini = { hook_event_name: 'BeforeTool', session_id: 'g1', cwd: ahmet.cwd, tool_name: 'write_file', tool_input: { file_path: 'a.ts', content: 'x' } };
    expect((await run('gemini', gemini)).stdout).toMatchObject({ decision: 'deny' });
    expect((await run('gemini', gemini, true)).stdout).toMatchObject({ decision: 'deny' });

    const copilot = { hook_event_name: 'PreToolUse', session_id: 'p1', cwd: ahmet.cwd, tool_name: 'Edit', tool_input: { path: file, old_str: 'x', new_str: 'y' } };
    expect((await run(undefined, copilot)).stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
    expect((await run('copilot', copilot, true)).stdout).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await run(undefined, { ...copilot, tool_name: 'Read' })).toEqual({});

    process.env.DEVIN_PROJECT_DIR = ahmet.cwd;
    expect(await run(undefined, { ...copilot, session_id: 'd1', tool_name: 'edit' })).toMatchObject({ exitCode: 2 });
    delete process.env.DEVIN_PROJECT_DIR;
  });

  it('checks each client configuration, authenticates to the Hub and initializes the local MCP bridge', async () => {
    const mert = await teammate('mert');
    const tools = ['claude', 'cursor', 'copilot', 'codex', 'gemini'] as const;
    // The fixture joins without generating its project instruction files.
    fs.writeFileSync(path.join(mert.cwd, 'AGENTS.md'), 'Fixture instructions');
    setupTools(mert.cwd, { tools, strict: true, servers: true });
    const report = await mert.at(() => runDoctor(mert.cwd, tools));
    expect(report.checks.filter((check) => !check.pass)).toEqual([]);
    expect(report.checks.map((check) => check.name)).toEqual(expect.arrayContaining([
      'hub-auth', 'hub-reservation', 'mcp-bridge', ...tools.flatMap((tool) => [`${tool}-hooks`, `${tool}-mcp`]),
    ]));

    fs.rmSync(path.join(mert.cwd, '.cursor', 'hooks.json'));
    const broken = await mert.at(() => runDoctor(mert.cwd, ['cursor']));
    expect(broken.ok).toBe(false);
    expect(broken.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'cursor-hooks', pass: false }),
      expect.objectContaining({ name: 'cursor-mcp', pass: true }),
    ]));
  });

  it('claims what Cursor and Codex changed and releases it at the end', async () => {
    const mert = await teammate('mert');
    const files = () => storage.getPulse('g').activeWips.flatMap((w) => w.files).sort();
    await mert.run({ hook_event_name: 'afterFileEdit', conversation_id: 'c', file_path: path.join(mert.cwd, 'a.ts'), edits: [] }, { tool: 'cursor' });
    const patch = '*** Begin Patch\n*** Add File: b.ts\n+x\n*** Delete File: c.ts\n*** End Patch';
    await mert.run({ hook_event_name: 'PostToolUse', session_id: 'x', cwd: mert.cwd, tool_name: 'apply_patch', tool_input: { command: patch } }, { tool: 'codex' });
    expect(files()).toEqual(['a.ts', 'b.ts', 'c.ts']);
    await mert.run({ hook_event_name: 'sessionEnd', conversation_id: 'c', workspace_roots: [mert.cwd] }, { tool: 'cursor' });
    expect(files()).toEqual(['b.ts', 'c.ts']);
  });

  it('answers once in Cursor, which also reads the Claude Code file', async () => {
    const mert = await teammate('mert');
    const input = { hook_event_name: 'PostToolUse', conversation_id: 'c', cursor_version: '3', tool_name: 'Write', tool_input: { file_path: path.join(mert.cwd, 'a.ts') } };
    setupTools(mert.cwd, { tools: ['claude', 'cursor'] });
    await mert.run(input);
    expect(storage.getPulse('g').activeWips).toHaveLength(0);
    fs.rmSync(path.join(mert.cwd, '.cursor'), { recursive: true });
    await mert.run(input);
    expect(storage.getPulse('g').activeWips).toHaveLength(1);
  });

  it('tells the person who was warned when the file is free, unless they went ahead', async () => {
    const mert = await teammate('mert');
    const ahmet = await teammate('ahmet');
    await mert('PostToolUse', 'a.ts');
    await mert('PostToolUse', 'b.ts');
    await ahmet('PreToolUse', 'a.ts');
    await ahmet('PreToolUse', 'b.ts');
    await ahmet('PostToolUse', 'b.ts');
    expect(storage.listWaits('g', 'ahmet').map((w) => w.file)).toEqual(['a.ts']);
    expect((await ahmet.at(() => askForFile(ahmet.cwd, 'a.ts'))).state).toBe('waiting');

    storage.sweepWaits('g', 0);
    expect(await ahmet.at(() => collectFreed(ahmet.cwd))).toEqual([]);
    await mert('SessionEnd');
    storage.sweepWaits('g', 0);
    expect(await ahmet.at(() => collectFreed(ahmet.cwd))).toEqual(['a.ts']);
    expect(await ahmet.at(() => collectFreed(ahmet.cwd))).toEqual([]);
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
    setupTools(dir, { tools: ['claude'] });
    setupTools(dir, { tools: ['claude', 'copilot', 'devin'], strict: true });
    const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse;
    expect(hooks).toHaveLength(2);
    expect(hooks[0].hooks[0].command).toBe('mine');
    expect(hooks[1].hooks[0].command).toContain('--strict');
  });
});
