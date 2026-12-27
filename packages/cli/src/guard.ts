import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PulseData, ReserveWipResult, WipClaim, WorkspaceIdSchema, describeOverlap, overlapsBetween } from '@synapse-mcp/core';
import { loadCredentials, loadSynapseConfig } from './commands.js';
import { Change, HookAnswer, HookInput, HookTool, Verdict, answerFor, canAsk, readHookEvent } from './hook-events.js';
import { HOOK_FILES, hasGuard } from './tools.js';
import { forkPoint, pendingSymbols, symbolsBetween } from './symbols.js';

export interface GuardOptions {
  /** Block the edit outright instead of asking the person. */
  strict?: boolean;
  /** Which tool's own hook file ran the guard. Unset for the Claude Code file, which several tools read. */
  tool?: HookTool;
}

const TIMEOUT_MS = 2500;
export const CHECKOUT_HOOK_ID_FILE = path.join('.synapse', 'checkout-id');

function readCheckoutHookId(root: string): string | undefined {
  try {
    const parsed = WorkspaceIdSchema.safeParse(fs.readFileSync(path.join(root, CHECKOUT_HOOK_ID_FILE), 'utf8').trim());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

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
  const token = process.env.SYNAPSE_AGENT_TOKEN ?? loadCredentials(cfg.projectId, cfg.workspaceId)?.agentToken;
  if (!token) throw new Error('No agent key on this machine');

  const call = async <T>(method: string, endpoint: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<T> => {
    const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/api/v1${endpoint}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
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
  const who = await call<{ projectId: string; workspaceId?: string; name: string }>('GET', '/me');
  if (who.projectId !== cfg.projectId || who.workspaceId !== cfg.workspaceId) throw new Error('Hub project differs from .synapse.json');
  const user = os.userInfo().username;
  const member = who.name === 'shared agent' ? (process.env.SYNAPSE_MEMBER_ID ?? user) : who.name;
  return { cfg, call, member, agentId: process.env.SYNAPSE_AGENT_ID ?? `agent-${user}` };
}

/** The functions an edit is about to touch, or undefined when only the whole file can be named. */
async function plannedSymbols(root: string, file: string, changes?: Change[]): Promise<string[] | undefined> {
  if (!changes) return undefined;
  let before: string;
  try {
    before = fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return undefined; // a new file
  }
  const found = new Set<string>();
  for (const change of changes) {
    let after: string;
    if ('content' in change) after = change.content;
    else if (!before.includes(change.from)) return undefined;
    else if (!change.all && before.indexOf(change.from) !== before.lastIndexOf(change.from)) return undefined;
    else if (change.all) after = before.replaceAll(change.from, () => change.to);
    else after = before.replace(change.from, () => change.to);
    const symbols = await symbolsBetween(file, before, after);
    if (!symbols) return undefined;
    symbols.forEach((s) => found.add(s));
  }
  return found.size > 0 ? [...found].sort() : undefined;
}

const ASKED_FOR_MS = 30 * 60_000;

/**
 * For tools that cannot ask the person: the first try is refused with an explanation, and the same edit
 * passes afterwards, so the person can say "go ahead". Returns true when this was already refused once.
 */
function alreadyRefused(root: string, key: string): boolean {
  const file = path.join(root, '.synapse', 'guard.json');
  let seen: Record<string, number> = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, number>;
  } catch {
    // first refusal here
  }
  const recent = Object.fromEntries(Object.entries(seen).filter(([, at]) => Date.now() - at < ASKED_FOR_MS));
  if (recent[key]) return true;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...recent, [key]: Date.now() }), 'utf8');
  return false;
}

type Hub = Awaited<ReturnType<typeof connect>>;
type PlannedEdit = { file: string; changes?: Change[] };

async function reserve(hub: Hub, root: string, sessionId: string, edits: PlannedEdit[]): Promise<Verdict> {
  const byFile = new Map<string, Change[] | undefined>();
  for (const { file, changes } of edits) {
    byFile.set(file, byFile.has(file) ? undefined : changes);
  }
  const files = [...byFile.keys()];
  const entries = await Promise.all([...byFile].map(async ([file, changes]) =>
    [file, await plannedSymbols(root, file, changes)] as const,
  ));
  const symbols = Object.fromEntries(entries.filter(([, names]) => names !== undefined));
  const branch = currentBranch(root);
  const result = await hub.call<ReserveWipResult>('POST', '/wip/reserve', {
    sessionId,
    memberId: hub.member,
    agentId: hub.agentId,
    branch,
    files,
    symbols,
    intent: `Editing on ${branch}`,
    storyRef: branch,
    ttlSeconds: hub.cfg.defaultWipTtlSeconds,
  });
  if (result.claim) {
    const notes = result.nearby.map(({ file, memberId, branch, intent }) =>
      `Synapse: other functions in ${file} are being edited by ${memberId} on ${branch} ("${intent}").`,
    );
    return notes.length > 0 ? { kind: 'note', message: notes.join(' ') } : { kind: 'clear' };
  }
  if (result.queuedFiles?.length) {
    return { kind: 'deny', message: `Synapse: ${result.queuedFiles.join(', ')} is queued. Use synapse queue <file> and retry when offered.` };
  }

  await Promise.all(files.flatMap((file) => {
    const holders = result.conflicts.filter((conflict) => conflict.file === file);
    return holders.length ? [hub.call('POST', '/warnings', {
      memberId: hub.member,
      file,
      holders: holders.map((holder) => holder.memberId),
      symbols: symbols[file],
    }).catch(() => undefined)] : [];
  }));
  const details = result.conflicts.map((conflict) =>
    `${describeOverlap(conflict.file, conflict.symbols)} is held by ${conflict.memberId} on ${conflict.branch} (lease expires at ${conflict.expiresAt} unless renewed)`,
  );
  return { kind: 'deny', message: `Synapse: ${details.join('. ')}. Coordinate or run synapse ${hub.cfg.workspaceId ? 'queue' : 'wait'} <file> before retrying.` };
}

/** Looks for teammates in the files an edit is about to change. */
async function check(
  hub: Hub,
  root: string,
  sessionId: string,
  edits: PlannedEdit[],
  tool: HookTool,
): Promise<Verdict> {
  const pulse = await hub.call<PulseData>('GET', '/pulse');
  const describe = (wips: WipClaim[]) => wips.map((w) => `${w.memberId} on ${w.branch} ("${w.intent}")`).join('; ');
  const notes: string[] = [];
  const held: string[] = [];
  const keys: string[] = [];

  for (const { file, changes } of edits) {
    const others = pulse.activeWips.filter((w) => w.memberId !== hub.member && w.files.includes(file));
    if (others.length === 0) continue;
    const symbols = await plannedSymbols(root, file, changes);
    const plan = { files: [file], symbols: symbols && { [file]: symbols } };
    const touching = others.map((wip) => ({ wip, overlap: overlapsBetween(plan, wip)[0]! }));
    const holders = touching.filter((t) => t.overlap.level === 'same').map((t) => t.wip);
    if (holders.length === 0) {
      notes.push(
        `Synapse: other functions in ${file} are being edited by ${describe(others)}. Keep this edit small and leave their functions alone.`,
      );
      continue;
    }
    const shared = [...new Set(touching.flatMap((t) => t.overlap.symbols))];
    // Counting warnings is best effort; the warning itself must still be shown.
    await hub
      .call('POST', '/warnings', { memberId: hub.member, file, holders: holders.map((w) => w.memberId), symbols })
      .catch(() => undefined);
    held.push(`Synapse: ${describeOverlap(file, shared)} is being edited by ${describe(holders)}.`);
    keys.push([file, ...new Set(holders.map((w) => w.memberId))].join('|'));
  }

  if (held.length === 0) return notes.length > 0 ? { kind: 'note', message: notes.join(' ') } : { kind: 'clear' };
  const message = `${held.join(' ')} Coordinate before changing it.`;
  if (canAsk(tool)) return { kind: 'ask', message };
  if (alreadyRefused(root, [sessionId, ...keys.sort()].join('|'))) return { kind: 'clear' };
  return {
    kind: 'deny',
    message: `${message} Stop and ask the person you work for. If they want to go ahead, make the same edit again and it will pass.`,
  };
}

/** Claims an edited file for this session, or extends what the session already holds. */
async function claim(hub: Hub, root: string, sessionId: string, file: string): Promise<void> {
  const pulse = await hub.call<PulseData>('GET', '/pulse');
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
    return;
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

/** Cursor and Devin also run the hooks in Claude Code's settings file. */
function detectTool(input: HookInput): HookTool {
  if (input.cursor_version !== undefined) return 'cursor';
  if (process.env.DEVIN_PROJECT_DIR) return 'devin';
  return 'claude';
}

/**
 * Runs one hook event and returns what to answer.
 * Strict hooks reserve before editing. Advisory hooks check before editing and claim afterwards.
 */
export async function runHook(input: HookInput, opts: GuardOptions = {}): Promise<HookAnswer> {
  const tool = opts.tool ?? detectTool(input);
  const answer = (verdict: Verdict) => answerFor(tool, verdict, opts.tool ? 'own' : 'claude');
  const event = readHookEvent(input);
  if (!event) return {};
  const cwd = event.cwd ?? process.cwd();

  // The edited file decides the project: the tool may have been started somewhere else.
  const byRoot = new Map<string, PlannedEdit[]>();
  for (const edit of event.edits) {
    const target = path.resolve(cwd, edit.path);
    const root = findRepoRoot(path.dirname(target));
    if (!root) continue;
    const file = path.relative(root, target).split(path.sep).join('/');
    byRoot.set(root, [...(byRoot.get(root) ?? []), { file, changes: edit.changes }]);
  }
  if (event.kind === 'end') {
    const root = findRepoRoot(cwd);
    if (root) byRoot.set(root, []);
  }

  const clear = () => (event.kind === 'before' ? answer({ kind: 'clear' }) : {});
  const strictBefore = opts.strict && event.kind === 'before' && byRoot.size > 0;
  const deny = (message: string) => answer({ kind: 'deny', message: `Synapse: ${message}` });
  if (!event.sessionId) return strictBefore ? deny('Cannot reserve an edit without a session ID.') : clear();
  if (strictBefore && byRoot.size > 1) return deny('Edit one Synapse project at a time in strict mode.');
  const sessionId = `guard-${event.sessionId}`;
  for (const [root, edits] of byRoot) {
    // Cursor reads both files; its own one answers in a format it fully supports.
    if (!opts.tool && tool === 'cursor' && hasGuard(path.join(root, HOOK_FILES.cursor))) continue;
    if (opts.strict && event.kind === 'after') continue;
    try {
      const hub = await connect(root);
      const observation = hub.cfg.workspaceId ? hub.call('POST', '/hook-observations', {
        client: !opts.tool && tool === 'claude' ? 'claude-compatible' : tool,
        event: event.kind,
        strict: Boolean(opts.strict),
        memberId: hub.member,
        agentId: hub.agentId,
        checkoutId: readCheckoutHookId(root),
      }, 400).catch(() => undefined) : undefined;
      try {
        if (strictBefore) return answer(await reserve(hub, root, sessionId, edits));
        if (event.kind === 'before') {
          const verdict = await check(hub, root, sessionId, edits, tool);
          if (verdict.kind !== 'clear') return answer(verdict);
        } else if (event.kind === 'after') {
          for (const file of new Set(edits.map((e) => e.file))) await claim(hub, root, sessionId, file);
        } else {
          const pulse = await hub.call<PulseData>('GET', '/pulse');
          for (const wip of pulse.activeWips.filter((w) => w.sessionId === sessionId)) {
            await hub.call('DELETE', `/wip/${wip.id}?sessionId=${encodeURIComponent(sessionId)}`);
          }
        }
      } finally {
        await observation;
      }
    } catch (err) {
      if (strictBefore) return deny('The Hub could not confirm the edit reservation. Check synapse doctor and retry.');
      throw err;
    }
  }
  return clear();
}
