import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HandoffCheckpoint, PulseData } from '@synapse-mcp/core';

export interface OutboxEntry {
  id: string;
  endpoint: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  body: unknown;
  createdAt: string;
  error?: string;
}

export interface CheckpointDraft {
  id: string;
  handoffId: string;
  expectedVersion: number;
  checkpoint: HandoffCheckpoint;
  savedLocallyAt: string;
}

export interface LocalSessionState {
  sessionId: string;
  lastSeenSeq: number;
  activeClaimIds: string[];
  lastBranch?: string;
  cachedPulse?: PulseData;
  checkpointDrafts: CheckpointDraft[];
  outbox: OutboxEntry[];
  deadLetter: OutboxEntry[];
  updatedAt: string;
}

// Tracks lockfiles acquired by this Node process so concurrent in-process instances
// also receive distinct session slots.
const inProcessLocks = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class SessionStore {
  private readonly filePath: string;
  private readonly lockPath: string;
  private lockReleased = false;

  constructor(repoRoot: string, sessionKey = 'default') {
    const dir = path.join(repoRoot, '.synapse');
    fs.mkdirSync(dir, { recursive: true });
    const safeKey = sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_');

    const { stateFile, lockFile } = SessionStore.acquireSlot(dir, safeKey);
    this.filePath = stateFile;
    this.lockPath = lockFile;
  }

  private static acquireSlot(dir: string, safeKey: string): { stateFile: string; lockFile: string } {
    for (let slot = 0; slot < 64; slot += 1) {
      const suffix = slot === 0 ? '' : `-${slot + 1}`;
      const lockFile = path.join(dir, `state-${safeKey}${suffix}.lock`);
      const stateFile = path.join(dir, `state-${safeKey}${suffix}.json`);

      if (inProcessLocks.has(lockFile)) {
        continue;
      }

      if (fs.existsSync(lockFile)) {
        try {
          const content = fs.readFileSync(lockFile, 'utf8').trim();
          const ownerPid = Number.parseInt(content, 10);
          if (ownerPid !== process.pid && isProcessAlive(ownerPid)) {
            continue;
          }
          // Stale lock from a dead process: reclaim it
          fs.unlinkSync(lockFile);
        } catch {
          continue;
        }
      }

      try {
        const fd = fs.openSync(lockFile, 'wx');
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        fs.closeSync(fd);
        inProcessLocks.add(lockFile);
        return { stateFile, lockFile };
      } catch {
        continue;
      }
    }

    // Fallback if all 64 slots are busy
    const fallbackId = randomUUID().slice(0, 8);
    const lockFile = path.join(dir, `state-${safeKey}-${fallbackId}.lock`);
    const stateFile = path.join(dir, `state-${safeKey}-${fallbackId}.json`);
    fs.writeFileSync(lockFile, `${process.pid}\n`, 'utf8');
    inProcessLocks.add(lockFile);
    return { stateFile, lockFile };
  }

  release(): void {
    if (this.lockReleased) return;
    this.lockReleased = true;
    inProcessLocks.delete(this.lockPath);
    try {
      if (fs.existsSync(this.lockPath)) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }

  load(): LocalSessionState {
    if (!fs.existsSync(this.filePath)) {
      const initial: LocalSessionState = {
        sessionId: `sess_${randomUUID().slice(0, 10)}`,
        lastSeenSeq: 0,
        activeClaimIds: [],
        checkpointDrafts: [],
        outbox: [],
        deadLetter: [],
        updatedAt: new Date().toISOString(),
      };
      this.save(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalSessionState>;
      return {
        sessionId: parsed.sessionId ?? `sess_${randomUUID().slice(0, 10)}`,
        lastSeenSeq: parsed.lastSeenSeq ?? 0,
        activeClaimIds: parsed.activeClaimIds ?? [],
        lastBranch: parsed.lastBranch,
        cachedPulse: parsed.cachedPulse,
        checkpointDrafts: parsed.checkpointDrafts ?? [],
        outbox: parsed.outbox ?? [],
        deadLetter: parsed.deadLetter ?? [],
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    } catch {
      const fallback: LocalSessionState = {
        sessionId: `sess_${randomUUID().slice(0, 10)}`,
        lastSeenSeq: 0,
        activeClaimIds: [],
        checkpointDrafts: [],
        outbox: [],
        deadLetter: [],
        updatedAt: new Date().toISOString(),
      };
      this.save(fallback);
      return fallback;
    }
  }

  save(state: LocalSessionState): void {
    const next: LocalSessionState = { ...state, updatedAt: new Date().toISOString() };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  enqueueOutbox(entry: Omit<OutboxEntry, 'id' | 'createdAt'>): OutboxEntry {
    const state = this.load();
    const full: OutboxEntry = {
      ...entry,
      id: `obx_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
    };
    state.outbox.push(full);
    this.save(state);
    return full;
  }
}
