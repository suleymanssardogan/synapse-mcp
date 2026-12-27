import { StoragePort } from '@synapse-mcp/core';

export function buildBlockedWork(storage: StoragePort, repos: readonly string[], now = new Date()) {
  const cutoff = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const queueBefore = cutoff(15);
  const reviewBefore = cutoff(24 * 60);
  const taskBefore = cutoff(48 * 60);
  const sort = <T extends { since: string }>(rows: T[]) => rows.sort((a, b) => a.since.localeCompare(b.since));

  return {
    queues: sort(repos.flatMap((repo) => storage.listAgedFileQueues(repo, queueBefore).map((row) => ({ repo, ...row })))),
    approvals: sort(repos.flatMap((repo) => storage.listPendingApprovals(repo).filter((item) => item.createdAt <= reviewBefore)
      .map((item) => ({ repo, id: item.id, title: item.title, since: item.createdAt })))),
    handoffs: sort(repos.flatMap((repo) => storage.listOpenHandoffs(repo).filter((task) => task.status === 'in_progress' && task.updatedAt <= taskBefore)
      .map((task) => ({ repo, id: task.id, title: task.title, assignee: task.assignee?.name, since: task.updatedAt })))),
    dependencies: sort(repos.flatMap((repo) => storage.listOpenHandoffs(repo)
      .filter((task) => storage.listHandoffDependencies(task.id).some((dependency) => dependency.status !== 'done'))
      .map((task) => ({ repo, id: task.id, title: task.title, since: task.updatedAt })))),
  };
}
