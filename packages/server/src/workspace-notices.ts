import { StoragePort, TeamMember } from '@synapse-mcp/core';

export const noticePreferenceKey = (memberId: string, repo: string) => `notification:${memberId}:${repo}`;

export function buildWorkspaceNotices(storage: StoragePort, repos: readonly string[], scope: string, member: TeamMember, now = new Date()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const recentSince = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const preferences = repos.map((repo) => ({ repo,
    mode: storage.getHubState(scope, noticePreferenceKey(member.id, repo)) === 'daily' ? 'daily' as const : 'instant' as const,
  }));
  const priority = repos.flatMap((repo) => [
    ...storage.listOpenHandoffs(repo).filter((task) => task.assignee?.id === member.id && ['open', 'in_progress'].includes(task.status))
      .flatMap((task) => {
        const prerequisites = storage.listHandoffDependencies(task.id);
        if ((!prerequisites.length && task.status !== 'open') || prerequisites.some((dependency) => dependency.status !== 'done')) return [];
        return [{ key: `handoff:${repo}:${task.id}${prerequisites.length ? ':ready' : ''}`, repo,
          title: prerequisites.length ? `Ready · ${task.title}` : task.title, handoffId: task.id, timestamp: task.updatedAt }];
      }),
    ...storage.listFileQueue(repo, member.id).flatMap((item) => item.offerUntil ? [{ key: `queue:${repo}:${item.file}:${item.offerUntil}`,
      repo, title: `Your turn to edit ${item.file}`, file: item.file, offerUntil: item.offerUntil }] : []),
  ]);
  const events = preferences.filter(({ mode }) => mode === 'instant').flatMap(({ repo }) =>
    storage.recentNoticeEvents(repo, recentSince).map((event) => ({ repo, ...event })),
  ).sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 30);
  const day = new Intl.DateTimeFormat('en-CA', { dateStyle: 'medium' }).format(yesterday);
  const digests = preferences.filter(({ mode }) => mode === 'daily').flatMap(({ repo }) => {
    const counts = storage.noticeDigest(repo, yesterday.toISOString(), today.toISOString());
    return counts.length ? [{ repo, day, counts }] : [];
  });
  return { preferences, priority, events, digests };
}
