import {
  FileWait,
  PulseData,
  StoragePort,
  TeamMember,
  TeamStats,
  WipClaim,
  WorkflowProfile,
  overlapsBetween,
} from '@synapse-mcp/core';

export interface FileConflict {
  file: string;
  /** The shared functions. Empty when someone claims the whole file. */
  symbols: string[];
  claimIds: string[];
  members: string[];
}

export interface Overview extends PulseData {
  projectId: string;
  workflowProfile: WorkflowProfile;
  members: TeamMember[];
  stats: TeamStats;
  conflicts: FileConflict[];
  waits: FileWait[];
  memory: ReturnType<StoragePort['queryContext']>;
}

/** Everything the dashboard draws, in one consistent read. */
export function findFileConflicts(activeWips: WipClaim[]): FileConflict[] {
  // A conflict is one file where two different people or agents touch the same function.
  const byFile = new Map<string, { claims: Map<string, WipClaim>; symbols: Set<string> }>();
  activeWips.forEach((a, i) => {
    for (const b of activeWips.slice(i + 1)) {
      if (a.sessionId === b.sessionId) continue;
      for (const o of overlapsBetween(a, b).filter((o) => o.level === 'same')) {
        const entry = byFile.get(o.file) ?? { claims: new Map(), symbols: new Set() };
        entry.claims.set(a.id, a).set(b.id, b);
        o.symbols.forEach((s) => entry.symbols.add(s));
        byFile.set(o.file, entry);
      }
    }
  });
  return [...byFile].map(([file, { claims, symbols }]) => ({
    file,
    symbols: [...symbols],
    claimIds: [...claims.keys()],
    members: [...new Set([...claims.values()].map((w) => w.memberId))],
  }));
}

export function buildOverview(
  storage: StoragePort,
  projectId: string,
  workflowProfile: WorkflowProfile,
  membershipScope = projectId,
): Overview {
  const pulse = storage.getPulse(projectId);
  return {
    ...pulse,
    projectId,
    workflowProfile,
    members: storage.listMembers(membershipScope),
    stats: storage.getStats(projectId),
    conflicts: findFileConflicts(pulse.activeWips),
    waits: storage.listWaits(projectId),
    memory: storage.queryContext(projectId, '', 30),
  };
}
