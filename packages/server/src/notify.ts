import { FreedFile } from '@synapse-mcp/core';

export type Notify = (text: string) => void;

const post = (url: string, body: object) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined); // a chat outage must never affect the hub

/** Slack reads <!channel> and <@user> as mentions; escaping the brackets keeps them plain text. */
const escapeSlack = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** "Free" does not mean merged, so the message says how the claim ended and on which branch. */
export function describeFreed({ file, waiting, last }: FreedFile): string {
  const how = !last
    ? ''
    : last.expired
      ? ` ${last.memberId}'s claim timed out (branch ${last.branch}), so ask before you start.`
      : ` ${last.memberId} let go of it (branch ${last.branch}). The change may not be on the main branch yet.`;
  return `Synapse: ${file} is free, ${waiting.join(' and ')} ${waiting.length === 1 ? 'was' : 'were'} waiting for it.${how}`;
}

/** Slack and/or Telegram notifications, configured only through environment variables. */
export function notifierFromEnv(env: NodeJS.ProcessEnv = process.env): Notify | undefined {
  const slack = env.SYNAPSE_SLACK_WEBHOOK;
  const token = env.SYNAPSE_TELEGRAM_TOKEN;
  const chat = env.SYNAPSE_TELEGRAM_CHAT;
  if (!slack && !(token && chat)) return undefined;
  return (text) => {
    // Agent-written text must not be able to ping a whole channel.
    if (slack) void post(slack, { text: escapeSlack(text.slice(0, 3000)) });
    if (token && chat) {
      void post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text: text.slice(0, 4000) });
    }
  };
}
