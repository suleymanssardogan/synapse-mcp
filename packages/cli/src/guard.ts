import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PulseData, describeOverlap, overlapsBetween } from '@synapse-mcp/core';
import { loadCredentials, loadSynapseConfig } from './commands.js';
import { forkPoint, pendingSymbols, symbolsBetween } from './symbols.js';

/** The fields of a Claude Code hook payload that the guard reads. */
export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_input?: {
    file_path?: string;
    notebook_path?: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    content?: string;
  };
}

export interface GuardOptions {
  /** Block the edit outright instead of asking the person. */
  strict?: boolean;
}

const TIMEOUT_MS = 2500;

export function findRepoRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.synapse.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function currentBranch(root: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

export async function connect(root: string) {
  const cfg = loadSynapseConfig(root);
  const token = process.env.SYNAPSE_AGENT_TOKEN ?? loadCredentials(cfg.projectId)?.agentToken;
  if (!token) throw new Error('No agent key on this machine');

  const call = async <T>(method: string, endpoint: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/api/v1${endpoint}`, {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Hub HTTP ${res.status}`);
    return (await res.json()) as T;
  };

  // A personal key names its owner. The shared key does not, so fall back to the bridge's default.
  const who = await call<{ name: string }>('GET', '/me');
  const user = os.userInfo().username;
  const member = who.name === 'shared agent' ? (process.env.SYNAPSE_MEMBER_ID ?? user) : who.name;
  return { cfg, call, member, agentId: process.env.SYNAPSE_AGENT_ID ?? `agent-${user}` };
}

/** The functions an edit is about to touch, or undefined when only the whole file can be named. */
async function plannedSymbols(root: string, file: string, input: HookInput): Promise<string[] | undefined> {
  const { old_string: from, new_string: to, replace_all: all, content } = input.tool_input ?? {};
  let before: string;
  try {
    before = fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return undefined; // a new file
  }
  if (content !== undefined) return symbolsBetween(file, before, content);
  if (!from || to === undefined || !before.includes(from)) return undefined;
  return symbolsBetween(file, before, all ? before.replaceAll(from, () => to) : before.replace(from, () => to));
}

/**
 * Runs one hook event and returns what to print, if anything.
 * PreToolUse warns, PostToolUse claims the edited file, SessionEnd releases the claims.
 */
export async function handleHook(input: HookInput, opts: GuardOptions = {}): Promise<object | undefined> {
  const root = findRepoRoot(input.cwd ?? process.cwd());
  if (!root || !input.session_id) return undefined;
  const sessionId = `guard-${input.session_id}`;
  const event = input.hook_event_name;

  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const file = target ? path.relative(root, path.resolve(root, target)).split(path.sep).join('/') : '';
  if (event !== 'SessionEnd' && (!file || file.startsWith('..') || path.isAbsolute(file))) return undefined;

  const hub = await connect(root);
  const pulse = await hub.call<PulseData>('GET', '/pulse');

  if (event === 'PreToolUse') {
    const others = pulse.activeWips.filter((w) => w.memberId !== hub.member && w.files.includes(file));
    if (others.length === 0) return undefined;
    const symbols = await plannedSymbols(root, file, input);
    const plan = { files: [file], symbols: symbols && { [file]: symbols } };
    const touching = others.map((wip) => ({ wip, overlap: overlapsBetween(plan, wip)[0]! }));
    const describe = (wips: typeof others) =>
      wips.map((w) => `${w.memberId} on ${w.branch} ("${w.intent}")`).join('; ');
    const holders = touching.filter((t) => t.overlap.level === 'same').map((t) => t.wip);
    if (holders.length === 0) {
      // Other functions of the same file: tell the agent, but do not interrupt the person.
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: `Synapse: other functions in ${file} are being edited by ${describe(others)}. Keep this edit small and leave their functions alone.`,
        },
      };
    }
    const shared = [...new Set(touching.flatMap((t) => t.overlap.symbols))];
    // Counting warnings is best effort; the warning itself must still be shown.
    await hub
      .call('POST', '/warnings', { memberId: hub.member, file, holders: holders.map((w) => w.memberId) })
      .catch(() => undefined);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: opts.strict ? 'deny' : 'ask',
        permissionDecisionReason: `Synapse: ${describeOverlap(file, shared)} is being edited by ${describe(holders)}. Coordinate before changing it.`,
      },
    };
  }

  if (event === 'PostToolUse') {
    const mine = pulse.activeWips.filter((w) => w.sessionId === sessionId);
    // A heartbeat renews all of this session's claims, so they do not lapse during a long session.
    if (mine.length > 0) await hub.call('POST', `/sessions/${encodeURIComponent(sessionId)}/heartbeat`, {});
    const base = forkPoint(root);
    const symbols = base ? await pendingSymbols(root, base, file) : undefined;
    const covers = { files: [file], symbols: symbols && { [file]: symbols } };
    const held = mine.find((w) => w.files.includes(file));
    if (held) {
      if (JSON.stringify(held.symbols?.[file]) !== JSON.stringify(symbols)) {
        await hub.call('PUT', `/wip/${held.id}`, { sessionId, ...covers });
      }
      return undefined;
    }
    const identity = { sessionId, memberId: hub.member, agentId: hub.agentId };
    await hub.call('POST', '/sessions/register', { ...identity, role: 'developer' });
    const branch = currentBranch(root);
    await hub.call('POST', '/wip', {
      ...identity,
      branch,
      ...covers,
      intent: `Editing on ${branch}`,
      storyRef: branch,
      ttlSeconds: hub.cfg.defaultWipTtlSeconds,
    });
  }

  if (event === 'SessionEnd') {
    for (const wip of pulse.activeWips.filter((w) => w.sessionId === sessionId)) {
      await hub.call('DELETE', `/wip/${wip.id}?sessionId=${encodeURIComponent(sessionId)}`);
    }
  }
  return undefined;
}

const EDIT_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit';
type HookEntry = { matcher?: string; hooks: Array<{ type: string; command: string }> };

/** Adds the guard to this machine's (uncommitted) Claude Code settings for the project. */
export function installGuard(cwd: string, opts: GuardOptions = {}): string {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');
  const command = `node "${bin}" guard run${opts.strict ? ' --strict' : ''}`;
  const file = path.join(cwd, '.claude', 'settings.local.json');
  const settings = (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) as {
    hooks?: Record<string, HookEntry[]>;
  };
  settings.hooks ??= {};
  for (const event of ['PreToolUse', 'PostToolUse', 'SessionEnd']) {
    // Replace an earlier guard entry and leave the person's own hooks alone.
    const others = (settings.hooks[event] ?? []).filter(
      (entry) => !entry.hooks.some((h) => h.command.includes(' guard run')),
    );
    settings.hooks[event] = [
      ...others,
      { ...(event === 'SessionEnd' ? {} : { matcher: EDIT_TOOLS }), hooks: [{ type: 'command', command }] },
    ];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  return file;
}
