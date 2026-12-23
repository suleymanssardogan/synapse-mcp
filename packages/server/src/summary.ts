import { StoragePort } from '@synapse-mcp/core';

const LAST_SENT = 'daily-summary';
const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Checks a time like "18:00", so a typo fails when the hub starts and not silently every evening. */
export function parseSummaryTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error(`SYNAPSE_DAILY_SUMMARY must be a time like 18:00, not "${value}"`);
  }
  return value;
}

/** What the team did in the last 24 hours, or undefined when nothing happened. File names only, no code. */
export function buildSummary(storage: StoragePort, projectId: string, now = new Date()): string | undefined {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const did = storage.getActivity(projectId, since);
  const pulse = storage.getPulse(projectId);
  const people = did.members.map((m) => {
    const names = m.files.slice(0, 5).join(', ');
    const more = m.files.length > 5 ? ` and ${m.files.length - 5} more` : '';
    return `- ${m.memberId}: ${names}${more} (${m.branches.join(', ')})`;
  });
  const facts = [
    did.warnings && `${plural(did.warnings, 'overlap')} caught before an edit`,
    did.approved && `${did.approved} approved`,
    did.rejected && `${did.rejected} rejected`,
    did.lessons && `${plural(did.lessons, 'lesson')} shared`,
  ].filter(Boolean);
  if (people.length === 0 && facts.length === 0) return undefined;
  const open = [
    pulse.pendingApprovals.length && `${plural(pulse.pendingApprovals.length, 'change')} to review`,
    pulse.openHandoffs.length && plural(pulse.openHandoffs.length, 'open handoff'),
  ].filter(Boolean);
  return [
    `Synapse: ${projectId}, last 24 hours`,
    ...people,
    facts.length > 0 && `${facts.join(', ')}.`,
    open.length > 0 && `Waiting: ${open.join(', ')}.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Returns the summary once per day, at or after `at`. A hub that was off at that time catches up the same day. */
export function dueSummary(storage: StoragePort, projectId: string, at: string, now = new Date()): string | undefined {
  const today = localDate(now);
  if (`${pad(now.getHours())}:${pad(now.getMinutes())}` < at) return undefined;
  if (storage.getHubState(projectId, LAST_SENT) === today) return undefined;
  storage.setHubState(projectId, LAST_SENT, today);
  return buildSummary(storage, projectId, now);
}
