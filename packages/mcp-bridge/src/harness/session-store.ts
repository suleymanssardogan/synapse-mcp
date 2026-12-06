import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PulseData } from '@synapse-mcp/core';

export interface OutboxEntry {
  id: string;
  endpoint: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  body: unknown;
  createdAt: string;
}

export interface LocalSessionState {
  sessionId: string;
  lastSeenSeq: number;
  activeClaimIds: string[];
  lastBranch?: string;
  cachedPulse?: PulseData;
  outbox: OutboxEntry[];
  updatedAt: string;
}

export class SessionStore {
  private readonly filePath: string;

  constructor(repoRoot: string, sessionKey = 'default') {
    const dir = path.join(repoRoot, '.synapse');
    fs.mkdirSync(dir, { recursive: true });
    const safeKey = sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.filePath = path.join(dir, `state-${safeKey}.json`);
  }

  load(): LocalSessionState {
    if (!fs.existsSync(this.filePath)) {
      const initial: LocalSessionState = {
        sessionId: `sess_${randomUUID().slice(0, 10)}`,
        lastSeenSeq: 0,
        activeClaimIds: [],
        outbox: [],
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
        outbox: parsed.outbox ?? [],
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    } catch {
      const fallback: LocalSessionState = {
        sessionId: `sess_${randomUUID().slice(0, 10)}`,
        lastSeenSeq: 0,
        activeClaimIds: [],
        outbox: [],
        updatedAt: new Date().toISOString(),
      };
      this.save(fallback);
      return fallback;
    }
  }

  save(state: LocalSessionState): void {
    const next: LocalSessionState = { ...state, updatedAt: new Date().toISOString() };
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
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
