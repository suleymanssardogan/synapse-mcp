import { StoragePort, TeamMember } from '@synapse-mcp/core';

export function buildWorkspaceInbox(storage: StoragePort, repos: readonly string[], member?: TeamMember) {
  const handoffs = repos.flatMap((repo) => storage.listOpenHandoffs(repo).map((handoff) => ({
    repo, id: handoff.id, title: handoff.title, fromRepo: handoff.fromProjectId,
    to: handoff.assignee?.name ?? handoff.toAgentId ?? handoff.toRole, updatedAt: handoff.updatedAt,
    assignedToMe: member !== undefined && handoff.assignee?.id === member.id,
    pullRequestState: handoff.workPullRequest?.state,
    waitingOnDependencies: storage.listHandoffDependencies(handoff.id).some((task) => task.status !== 'done'),
  }))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const approvals = repos.flatMap((repo) => storage.listPendingApprovals(repo).map((item) => ({
    repo, ...item,
  }))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const freed = member ? repos.flatMap((repo) => storage.listWaits(repo, member.name).flatMap((wait) =>
    wait.notifiedAt ? [{ repo, file: wait.file, notifiedAt: wait.notifiedAt }] : [],
  )).sort((a, b) => b.notifiedAt.localeCompare(a.notifiedAt)) : [];
  const queue = member ? repos.flatMap((repo) => storage.listFileQueue(repo, member.id).map((entry) => ({ repo, ...entry }))) : [];
  return { handoffs, approvals, freed, queue, personal: member !== undefined };
}
