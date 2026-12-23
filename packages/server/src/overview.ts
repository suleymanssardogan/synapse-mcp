import { PulseData, StoragePort, TeamMember, TeamStats, WorkflowProfile } from '@synapse-mcp/core';

export interface FileConflict {
  file: string;
  claimIds: string[];
  members: string[];
}

export interface Overview extends PulseData {
  projectId: string;
  workflowProfile: WorkflowProfile;
  members: TeamMember[];
  stats: TeamStats;
  conflicts: FileConflict[];
  memory: ReturnType<StoragePort['queryContext']>;
}

/** Everything the dashboard draws, in one consistent read. */
export function buildOverview(
  storage: StoragePort,
  projectId: string,
  workflowProfile: WorkflowProfile,
): Overview {
  const pulse = storage.getPulse(projectId);

  // A conflict is one file held by two or more different people or agents.
  const byFile = new Map<string, typeof pulse.activeWips>();
  for (const wip of pulse.activeWips) {
    for (const file of wip.files) byFile.set(file, [...(byFile.get(file) ?? []), wip]);
  }
  const conflicts = [...byFile]
    .filter(([, wips]) => new Set(wips.map((w) => `${w.memberId}/${w.agentId}`)).size > 1)
    .map(([file, wips]) => ({
      file,
      claimIds: wips.map((w) => w.id),
      members: [...new Set(wips.map((w) => w.memberId))],
    }));

  return {
    ...pulse,
    projectId,
    workflowProfile,
    members: storage.listMembers(projectId),
    stats: storage.getStats(projectId),
    conflicts,
    memory: storage.queryContext(projectId, '', 30),
  };
}
