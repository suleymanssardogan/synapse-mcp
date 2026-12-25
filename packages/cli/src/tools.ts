import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { bridgeServer } from './adapters.js';
import { HookTool } from './hook-events.js';

export const TOOLS: readonly HookTool[] = ['claude', 'copilot', 'cursor', 'codex', 'gemini', 'devin'];

/** Claude Code's settings file is also read by Copilot and Devin, so one entry there serves all three. */
export const HOOK_FILES: Record<HookTool, string> = {
  claude: '.claude/settings.local.json',
  copilot: '.claude/settings.local.json',
  devin: '.claude/settings.local.json',
  cursor: '.cursor/hooks.json',
  codex: '.codex/hooks.json',
  gemini: '.gemini/settings.json',
};

const MCP_FILES: Partial<Record<HookTool, { file: string; key: string }>> = {
  claude: { file: '.mcp.json', key: 'mcpServers' },
  copilot: { file: '.vscode/mcp.json', key: 'servers' },
  cursor: { file: '.cursor/mcp.json', key: 'mcpServers' },
  gemini: { file: '.gemini/settings.json', key: 'mcpServers' },
};

/** Folders in the home directory that show a tool is in use on this machine. */
const TRACES: Record<HookTool, string[]> = {
  claude: ['.claude'],
  copilot: ['.copilot', '.vscode'],
  cursor: ['.cursor'],
  codex: ['.codex'],
  gemini: ['.gemini'],
  devin: ['.config/devin', '.codeium'],
};

export function detectTools(home = os.homedir()): HookTool[] {
  const found = TOOLS.filter((tool) => TRACES[tool].some((dir) => fs.existsSync(path.join(home, dir))));
  return found.length > 0 ? found : ['claude'];
}

export function parseTools(list: string | undefined): HookTool[] {
  if (!list) return detectTools();
  if (list === 'all') return [...TOOLS];
  const names = list.split(',').map((n) => n.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(TOOLS as readonly string[]).includes(n));
  if (unknown.length > 0) throw new Error(`Unknown tool: ${unknown.join(', ')}. Use all, or some of ${TOOLS.join(', ')}.`);
  return names as HookTool[];
}

const isGuard = (entry: unknown) => JSON.stringify(entry ?? null).includes(' guard run');

export function hasGuard(file: string): boolean {
  return fs.existsSync(file) && isGuard(fs.readFileSync(file, 'utf8'));
}

type Json = Record<string, unknown>;

/** Changes a JSON settings file. Throws, without writing, when the file is not plain JSON. */
function editJson(file: string, change: (settings: Json) => void): void {
  let settings: Json = {};
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object');
    settings = parsed as Json;
  }
  change(settings);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

const CLAUDE_EDITS = 'Edit|Write|MultiEdit|NotebookEdit|edit|write|apply_patch|notebook_edit';

function hookEntries(tool: HookTool, strict: boolean): Record<string, Json> {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');
  const own = HOOK_FILES[tool] === HOOK_FILES.claude ? '' : ` --tool ${tool}`;
  const command = `node "${bin}" guard run${own}${strict ? ' --strict' : ''}`;
  if (tool === 'cursor') {
    return { preToolUse: { command, matcher: 'Write|Delete' }, afterFileEdit: { command }, sessionEnd: { command } };
  }
  const entry = (matcher?: string): Json => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] });
  if (tool === 'gemini') {
    const edits = 'write_file|replace';
    return { BeforeTool: entry(edits), AfterTool: entry(edits), SessionEnd: entry() };
  }
  const edits = tool === 'codex' ? 'Edit|Write' : CLAUDE_EDITS;
  return { PreToolUse: entry(edits), PostToolUse: entry(edits), SessionEnd: entry() };
}

function installHooks(cwd: string, tool: HookTool, strict: boolean): void {
  editJson(path.join(cwd, HOOK_FILES[tool]), (settings) => {
    if (tool === 'cursor') settings.version ??= 1;
    const hooks = (settings.hooks ??= {}) as Record<string, unknown[]>;
    for (const [event, entry] of Object.entries(hookEntries(tool, strict))) {
      // Replace an earlier guard entry and leave the person's own hooks alone.
      hooks[event] = [...(hooks[event] ?? []).filter((e) => !isGuard(e)), entry];
    }
  });
}

const TOML_START = '# synapse:start';
const TOML_END = '# synapse:end';
const CODEX_CONFIG = '.codex/config.toml';

function codexServerBlock(cwd: string): string {
  const { command, args, env } = bridgeServer(cwd);
  return [
    TOML_START,
    '[mcp_servers.synapse]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    '[mcp_servers.synapse.env]',
    ...Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    TOML_END,
  ].join('\n');
}

/** Codex keeps its servers in TOML, so only a marked block is written and replaced. */
function installCodexServer(cwd: string): void {
  const file = path.join(cwd, CODEX_CONFIG);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const start = existing.indexOf(TOML_START);
  const end = existing.indexOf(TOML_END, start);
  const rest = start >= 0 && end >= 0 ? existing.slice(0, start) + existing.slice(end + TOML_END.length) : existing;
  if (/^\s*\[mcp_servers\.("?)synapse\1[\].]/m.test(rest)) throw new Error('already has its own synapse server');
  const block = codexServerBlock(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Tables go last: a plain key after them would become part of the table.
  fs.writeFileSync(file, `${rest.trim() ? `${rest.trim()}\n\n` : ''}${block}\n`, 'utf8');
}

function installServer(cwd: string, tool: HookTool): void {
  if (tool === 'codex') return installCodexServer(cwd);
  const target = MCP_FILES[tool];
  if (!target) return;
  editJson(path.join(cwd, target.file), (settings) => {
    const servers = (settings[target.key] ??= {}) as Json;
    servers.synapse = { ...(tool === 'copilot' ? { type: 'stdio' } : {}), ...bridgeServer(cwd) };
  });
}

/**
 * The files hold paths of this machine, so git should not offer to commit them.
 * Returns true when the file is already committed and hiding it is not possible.
 */
function keepLocal(cwd: string, file: string): boolean {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let exclude: string;
  let line: string;
  try {
    if (git('ls-files', '--', file)) return true;
    exclude = path.resolve(cwd, git('rev-parse', '--git-path', 'info/exclude'));
    line = `/${git('rev-parse', '--show-prefix')}${file}`;
  } catch {
    return false; // not a git checkout
  }
  const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (existing.split(/\r?\n/).includes(line)) return false;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`, 'utf8');
  return false;
}

export interface SetupOptions {
  tools: readonly HookTool[];
  strict?: boolean;
  /** Also register the MCP server. */
  servers?: boolean;
}

export interface SetupResult {
  written: string[];
  /** Files left as they were, with the reason. */
  skipped: Array<{ file: string; reason: string }>;
  /** Written files that are part of the repository and would show up in a commit. */
  tracked: string[];
}

/** Connects the coding tools of this machine to the hub for one project. */
export function setupTools(cwd: string, opts: SetupOptions): SetupResult {
  const written = new Set<string>();
  const skipped = new Map<string, string>();
  const attempt = (file: string, write: () => void) => {
    try {
      write();
      written.add(file);
    } catch (err) {
      const reason = err instanceof SyntaxError ? 'it is not plain JSON' : err instanceof Error ? err.message : String(err);
      skipped.set(file, reason);
    }
  };
  for (const file of new Set(opts.tools.map((t) => HOOK_FILES[t]))) {
    const tool = opts.tools.find((t) => HOOK_FILES[t] === file)!;
    attempt(file, () => installHooks(cwd, tool, Boolean(opts.strict)));
  }
  if (opts.servers) {
    for (const tool of opts.tools) {
      const file = tool === 'codex' ? CODEX_CONFIG : MCP_FILES[tool]?.file;
      if (file) attempt(file, () => installServer(cwd, tool));
    }
  }
  return {
    written: [...written],
    skipped: [...skipped].map(([file, reason]) => ({ file, reason })),
    tracked: [...written].filter((file) => keepLocal(cwd, file)),
  };
}

export interface ToolCheck { name: string; pass: boolean; detail: string }

/** Checks the files Synapse installs. Client trust and user-level settings are controlled by the client. */
export function checkToolSetup(cwd: string, tool: HookTool): ToolCheck[] {
  const check = (name: string, file: string, inspect: (raw: string) => string | undefined): ToolCheck => {
    const result = { name: `${tool}-${name}`, pass: false, detail: `${file} is missing or unreadable` };
    try {
      const detail = inspect(fs.readFileSync(path.join(cwd, file), 'utf8'));
      if (detail) return { ...result, pass: true, detail };
      return { ...result, detail: `Synapse configuration missing, disabled or out of date in ${file}. Run synapse setup --tools ${tool}.` };
    } catch {
      return result;
    }
  };

  const checks = [check('hooks', HOOK_FILES[tool], (raw) => {
    const settings = JSON.parse(raw);
    if (settings?.disableAllHooks === true || settings?.hooksConfig?.enabled === false) return;
    const mode = [true, false].find((strict) => Object.entries(hookEntries(tool, strict)).every(([event, expected]) => {
      const entries: unknown = settings?.hooks?.[event];
      return Array.isArray(entries) && entries.some((entry) => isDeepStrictEqual(entry, expected));
    }));
    if (mode === undefined) return;
    if (tool === 'codex') {
      const config = path.join(cwd, CODEX_CONFIG);
      if (fs.existsSync(config)) {
        const features = fs.readFileSync(config, 'utf8').match(/^\[features\][^\S\n]*\r?\n([^[]*)/m)?.[1];
        if (/^\s*(?:codex_)?hooks\s*=\s*false\b/m.test(features ?? '')) return;
      }
    }
    const trust = tool === 'codex' ? ' Use /hooks in Codex to check trust.' : '';
    return `${HOOK_FILES[tool]} (${mode ? 'strict' : 'advisory'}). Confirm execution in the client.${trust}`;
  })];

  const target = MCP_FILES[tool];
  if (tool === 'codex') {
    checks.push(check('mcp', CODEX_CONFIG, (raw) => raw.replaceAll('\r\n', '\n').includes(codexServerBlock(cwd))
      ? `${CODEX_CONFIG} registers the Synapse stdio bridge`
      : undefined));
  } else if (target) {
    checks.push(check('mcp', target.file, (raw) => {
      const config = JSON.parse(raw)?.[target.key]?.synapse;
      const expected = bridgeServer(cwd);
      if (config?.command !== expected.command || !isDeepStrictEqual(config.args, expected.args)) return;
      if (Object.entries(expected.env).some(([key, value]) => config.env?.[key] !== value)) return;
      if (tool === 'copilot' && config.type !== 'stdio') return;
      return `${target.file} registers the Synapse stdio bridge`;
    }));
  }
  return checks;
}
