import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderCanonicalHarnessRules, writeIdeAdapters } from '@synapse-mcp/cli';

const RULES = { projectId: 'p', workflowProfile: 'balanced', privacyMode: 'metadata-only' } as const;
const FILES = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md'];
const HEADING = '# Synapse MCP Agent Harness Rules';

describe('cli adapters: existing agent rules are kept', () => {
  let dir: string;
  const at = (file: string) => path.join(dir, file);
  const read = (file: string) => fs.readFileSync(at(file), 'utf8');
  const write = (projectId = 'p') =>
    writeIdeAdapters(dir, ['agents-md', 'cursor', 'claude', 'copilot'], { ...RULES, projectId });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-rules-'));
    fs.mkdirSync(at('.github'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('adds its section after rules the team already has', () => {
    for (const f of FILES) fs.writeFileSync(at(f), '# Our rules\n\nUse tabs.\n');
    write();
    for (const f of FILES) {
      expect(read(f).startsWith('# Our rules\n\nUse tabs.\n\n<!-- synapse:start -->\n')).toBe(true);
      expect(read(f)).toContain(HEADING);
    }
  });

  it('updates only its own section when it runs again', () => {
    fs.writeFileSync(at('CLAUDE.md'), 'before\n');
    write();
    fs.appendFileSync(at('CLAUDE.md'), '\nafter\n');
    write('renamed');
    const text = read('CLAUDE.md');
    expect(text.startsWith('before\n')).toBe(true);
    expect(text.endsWith('\nafter\n')).toBe(true);
    expect(text.split(HEADING)).toHaveLength(2);
    expect(text).toContain('(renamed)');
    write('renamed');
    expect(read('CLAUDE.md')).toBe(text);
  });

  it('replaces the unmarked text of earlier versions and keeps what was added around it', () => {
    fs.writeFileSync(at('CLAUDE.md'), `${renderCanonicalHarnessRules(RULES)}\nUse tabs.\n`);
    write();
    expect(read('CLAUDE.md').split(HEADING)).toHaveLength(2);
    expect(read('CLAUDE.md').endsWith('<!-- synapse:end -->\n\nUse tabs.\n')).toBe(true);
  });
});
