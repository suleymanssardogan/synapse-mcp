import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ClaimSymbols, PulseData, describeOverlap, overlapsBetween } from '@synapse-mcp/core';
import { connect, currentBranch } from './guard.js';
import { forkPoint, pendingSymbols } from './symbols.js';

/** Files Synapse itself writes; every member has them, so they are never a real overlap. */
const OWN_FILES =
  /^(\.synapse|\.claude\/|\.cursor\/|\.codex\/|\.gemini\/|\.mcp\.json$|\.vscode\/mcp\.json$|AGENTS\.md$|CLAUDE\.md$|\.github\/copilot-instructions\.md$)/;

function git(root: string, args: string[]): string[] {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Everything this checkout changed that the main branch does not have yet:
 * uncommitted edits, new files, and commits that are not merged.
 */
export function pendingFiles(root: string): string[] {
  const base = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'].find(
    (ref) => git(root, ['rev-parse', '--verify', '--quiet', ref]).length > 0,
  );
  const diff = ['diff', '--name-only', '--relative', '-z'];
  const files = [
    ...git(root, [...diff, 'HEAD']),
    ...git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
    ...(base ? git(root, [...diff, `${base}...HEAD`]) : []),
  ];
  return [...new Set(files)].filter((f) => !OWN_FILES.test(f)).sort();
}

/** Parsing a huge branch every few seconds is not worth it, so past this many files claims cover whole files. */
const MAX_PARSED_FILES = 200;

async function symbolsOf(root: string, files: string[]): Promise<ClaimSymbols> {
  const base = files.length <= MAX_PARSED_FILES ? forkPoint(root) : undefined;
  const out: ClaimSymbols = {};
  if (!base) return out;
  for (const file of files) {
    const symbols = await pendingSymbols(root, base, file);
    if (symbols) out[file] = symbols;
  }
  return out;
}

/** The same text for the same coverage, whatever order the hub returns it in. */
const fingerprint = (files: readonly string[], symbols: ClaimSymbols = {}) =>
  JSON.stringify([...files].sort().map((f) => [f, [...(symbols[f] ?? [])].sort()]));

/** One sync step: makes this checkout's claim on the hub match what git says. */
export async function syncOnce(root: string): Promise<{ files: string[]; overlaps: string[]; nearby: string[] }> {
  const hub = await connect(root);
  const id = createHash('sha256').update(`${hub.member}:${root}`).digest('hex').slice(0, 12);
  const sessionId = `watch-${id}`;
  const identity = { sessionId, memberId: hub.member, agentId: hub.agentId };
  const files = pendingFiles(root);
  const symbols = await symbolsOf(root, files);

  await hub.call('POST', '/sessions/register', { ...identity, role: 'developer' });
  const pulse = await hub.call<PulseData>('GET', '/pulse');
  const [current, ...extra] = pulse.activeWips.filter((w) => w.sessionId === sessionId);
  const release = (wipId: string) => hub.call('DELETE', `/wip/${wipId}?sessionId=${sessionId}`);
  for (const wip of extra) await release(wip.id);

  if (current && files.length === 0) {
    await release(current.id);
  } else if (current && fingerprint(current.files, current.symbols) === fingerprint(files, symbols)) {
    await hub.call('POST', `/sessions/${sessionId}/heartbeat`, {});
  } else if (current) {
    // Update in place: releasing first would tell the team these files are free.
    await hub.call('PUT', `/wip/${current.id}`, { sessionId, files, symbols });
  } else if (files.length > 0) {
    const branch = currentBranch(root);
    await hub.call('POST', '/wip', {
      ...identity,
      branch,
      files,
      symbols,
      intent: `Unmerged work on ${branch}`,
      storyRef: branch,
      ttlSeconds: hub.cfg.defaultWipTtlSeconds,
    });
  }

  const found = { same: new Set<string>(), nearby: new Set<string>() };
  for (const wip of pulse.activeWips.filter((w) => w.memberId !== hub.member)) {
    for (const o of overlapsBetween({ files, symbols }, wip)) {
      found[o.level].add(`${describeOverlap(o.file, o.symbols)} (${wip.memberId})`);
    }
  }
  return { files, overlaps: [...found.same], nearby: [...found.nearby] };
}
