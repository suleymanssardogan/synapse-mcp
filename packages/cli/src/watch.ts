import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PulseData } from '@synapse-mcp/core';
import { connect, currentBranch } from './guard.js';

/** Files Synapse itself writes; every member has them, so they are never a real overlap. */
const OWN_FILES = /^(\.synapse|\.claude\/|\.cursor\/|AGENTS\.md$|CLAUDE\.md$|\.github\/copilot-instructions\.md$)/;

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

/** One sync step: makes this checkout's claim on the hub match what git says. */
export async function syncOnce(root: string): Promise<{ files: string[]; overlaps: string[] }> {
  const hub = await connect(root);
  const id = createHash('sha256').update(`${hub.member}:${root}`).digest('hex').slice(0, 12);
  const sessionId = `watch-${id}`;
  const identity = { sessionId, memberId: hub.member, agentId: hub.agentId };
  const files = pendingFiles(root);

  await hub.call('POST', '/sessions/register', { ...identity, role: 'developer' });
  const pulse = await hub.call<PulseData>('GET', '/pulse');
  const mine = pulse.activeWips.filter((w) => w.sessionId === sessionId);
  const unchanged = mine.length === 1 && [...mine[0]!.files].sort().join('\n') === files.join('\n');

  if (unchanged) {
    await hub.call('POST', `/sessions/${sessionId}/heartbeat`, {});
  } else {
    for (const wip of mine) await hub.call('DELETE', `/wip/${wip.id}?sessionId=${sessionId}`);
    if (files.length > 0) {
      const branch = currentBranch(root);
      await hub.call('POST', '/wip', {
        ...identity,
        branch,
        files,
        intent: `Unmerged work on ${branch}`,
        storyRef: branch,
        ttlSeconds: hub.cfg.defaultWipTtlSeconds,
      });
    }
  }

  const held = pulse.activeWips.filter((w) => w.memberId !== hub.member);
  const overlaps = files.flatMap((f) =>
    held.filter((w) => w.files.includes(f)).map((w) => `${f} (${w.memberId})`),
  );
  return { files, overlaps: [...new Set(overlaps)] };
}
