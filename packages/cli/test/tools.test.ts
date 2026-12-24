import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOOLS, detectTools, parsePatch, parseTools, setupTools } from '@synapse-mcp/cli';

describe('cli tools: connecting every coding tool', () => {
  let dir: string;
  const at = (file: string) => path.join(dir, file);
  const json = (file: string) => JSON.parse(fs.readFileSync(at(file), 'utf8'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-tools-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes hooks and servers for all tools, twice without duplicates, and hides them from git', () => {
    git('init', '-q');
    put('.gemini/settings.json', JSON.stringify({ theme: 'x', mcpServers: { other: {} } }));
    put('.codex/config.toml', 'model = "m"\n');
    const opts = { tools: TOOLS, servers: true };
    setupTools(dir, opts);
    const result = setupTools(dir, opts);
    expect(result).toMatchObject({ skipped: [], tracked: [] });
    expect(git('status', '--porcelain')).toBe('');

    expect(json('.cursor/hooks.json')).toMatchObject({ version: 1, hooks: { preToolUse: [{ matcher: 'Write|Delete' }] } });
    expect(json('.cursor/hooks.json').hooks.afterFileEdit).toHaveLength(1);
    expect(json('.codex/hooks.json').hooks.PreToolUse).toHaveLength(1);
    expect(json('.claude/settings.local.json').hooks.SessionEnd).toHaveLength(1);
    expect(json('.gemini/settings.json')).toMatchObject({ theme: 'x', mcpServers: { other: {}, synapse: { command: 'node' } } });
    expect(json('.gemini/settings.json').hooks.BeforeTool).toHaveLength(1);
    expect(json('.vscode/mcp.json').servers.synapse.type).toBe('stdio');
    const toml = fs.readFileSync(at('.codex/config.toml'), 'utf8');
    expect(toml.startsWith('model = "m"\n\n# synapse:start\n[mcp_servers.synapse]\n')).toBe(true);
    expect(toml.split('[mcp_servers.synapse]')).toHaveLength(2);
  });

  it('leaves files it cannot read alone and points out committed ones', () => {
    git('init', '-q');
    put('.vscode/mcp.json', '{ // our servers\n}');
    put('.mcp.json', '{}');
    git('add', '.mcp.json');
    const result = setupTools(dir, { tools: ['claude', 'copilot'], servers: true });
    expect(result.skipped).toEqual([{ file: '.vscode/mcp.json', reason: 'it is not plain JSON' }]);
    expect(fs.readFileSync(at('.vscode/mcp.json'), 'utf8')).toBe('{ // our servers\n}');
    expect(result.tracked).toEqual(['.mcp.json']);
  });

  it('finds the tools of this machine and rejects unknown names', () => {
    expect(detectTools(dir)).toEqual(['claude']);
    fs.mkdirSync(at('.cursor'));
    fs.mkdirSync(at('.codex'));
    expect(detectTools(dir)).toEqual(['cursor', 'codex']);
    expect(parseTools('all')).toEqual(TOOLS);
    expect(() => parseTools('cursor,emacs')).toThrow(/emacs/);
  });

  it('reads the files and lines of a patch', () => {
    const patch = '*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@ x\n same\n-old\n+new\n*** Add File: c.ts\n+hi\n*** End Patch\n';
    expect(parsePatch(patch).map((e) => e.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(parsePatch(patch.replace('*** Move to: b.ts\n', ''))[0]!.changes).toEqual([{ from: 'same\nold', to: 'same\nnew' }]);
  });
});
