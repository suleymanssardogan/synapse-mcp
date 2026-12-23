import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifierFromEnv } from '@synapse-mcp/server';

describe('server: chat notifications', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is off without settings', () => {
    expect(notifierFromEnv({})).toBeUndefined();
  });

  it('posts to Slack with mentions escaped', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    notifierFromEnv({ SYNAPSE_SLACK_WEBHOOK: 'https://hooks.slack.test/x' })!('<!channel> a & b');
    expect(fetchMock.mock.calls[0]![0]).toBe('https://hooks.slack.test/x');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ text: '&lt;!channel&gt; a &amp; b' });
  });
});
