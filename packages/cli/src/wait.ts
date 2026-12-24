import path from 'node:path';
import { FileWait } from '@synapse-mcp/core';
import { connect, findRepoRoot } from './guard.js';

interface WaitAnswer {
  file: string;
  state: 'free' | 'waiting';
  holders: Array<{ memberId: string; branch: string; intent: string }>;
}

/** Asks for a file. The hub tells the team when it is free, even if this process is gone by then. */
export async function askForFile(cwd: string, target: string): Promise<WaitAnswer> {
  const absolute = path.resolve(cwd, target);
  const root = findRepoRoot(path.dirname(absolute));
  if (!root) throw new Error('No .synapse.json here. Run "synapse init" or "synapse join" first.');
  const hub = await connect(root);
  const file = path.relative(root, absolute).split(path.sep).join('/');
  return hub.call<WaitAnswer>('POST', '/waits', { memberId: hub.member, file });
}

/** Files this person waited for that are free now. Each one is reported once. */
export async function collectFreed(root: string): Promise<string[]> {
  const hub = await connect(root);
  const mine = `memberId=${encodeURIComponent(hub.member)}`;
  // A hub from before this feature has no such list.
  const waits = await hub.call<FileWait[]>('GET', `/waits?${mine}`).catch(() => []);
  const freed = waits.filter((w) => w.notifiedAt);
  for (const w of freed) await hub.call('DELETE', `/waits?${mine}&file=${encodeURIComponent(w.file)}`);
  return freed.map((w) => w.file);
}
