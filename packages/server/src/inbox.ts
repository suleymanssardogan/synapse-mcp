import { StoragePort } from '@synapse-mcp/core';

export function buildWorkspaceInbox(storage: StoragePort, repos: readonly string[], memberId?: string) {
  const handoffs = repos.flatMap((repo) => storage.listOpenHandoffs(repo).map((handoff) => ({
    repo, id: handoff.id, title: handoff.title, fromRepo: handoff.fromProjectId,
    to: handoff.toAgentId ?? handoff.toRole, updatedAt: handoff.updatedAt,
  }))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const approvals = repos.flatMap((repo) => storage.listPendingApprovals(repo).map((item) => ({
    repo, ...item,
  }))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const freed = memberId ? repos.flatMap((repo) => storage.listWaits(repo, memberId).flatMap((wait) =>
    wait.notifiedAt ? [{ repo, file: wait.file, notifiedAt: wait.notifiedAt }] : [],
  )).sort((a, b) => b.notifiedAt.localeCompare(a.notifiedAt)) : [];
  return { handoffs, approvals, freed };
}
