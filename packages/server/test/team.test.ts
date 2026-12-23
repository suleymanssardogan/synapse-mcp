import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';

const AGENT = 'agent-token-0123456789abcdef';
const ADMIN = 'admin-token-0123456789abcdef';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe('server: team members, invites and dashboard', () => {
  let storage: SqliteStorage | undefined;
  afterEach(() => storage?.close());

  const hub = () => {
    storage = new SqliteStorage(':memory:');
    return createHubServer({ storage, agentToken: AGENT, adminToken: ADMIN, projectId: 'team' });
  };

  const join = async (app: ReturnType<typeof hub>, name: string) => {
    const invite = await app.inject({ method: 'POST', url: '/api/v1/invites', headers: bearer(ADMIN), payload: { name } });
    const code = invite.json().code as string;
    const res = await app.inject({ method: 'POST', url: '/api/v1/join', payload: { code } });
    return { code, token: res.json().token as string, id: res.json().member.id as string };
  };

  const claim = (app: ReturnType<typeof hub>, token: string, sessionId: string, memberId: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/wip',
      headers: bearer(token),
      payload: { sessionId, memberId, agentId: 'claude', branch: 'main', files: ['src/a.ts'], intent: 'edit' },
    });

  it('only an admin can invite, and a code works once', async () => {
    const app = hub();
    const denied = await app.inject({ method: 'POST', url: '/api/v1/invites', headers: bearer(AGENT), payload: { name: 'x' } });
    expect(denied.statusCode).toBe(403);
    const { code } = await join(app, 'ayse');
    const again = await app.inject({ method: 'POST', url: '/api/v1/join', payload: { code } });
    expect(again.statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });

  it('binds identity to the member key and protects teammates', async () => {
    const app = hub();
    const ayse = await join(app, 'ayse');
    const mert = await join(app, 'mert');

    const first = await claim(app, ayse.token, 's-ayse', 'someone-else');
    expect(first.json().claim.memberId).toBe('ayse');

    const hijack = await claim(app, mert.token, 's-unused', 'mert');
    expect(hijack.statusCode).toBe(200);
    const release = await app.inject({
      method: 'DELETE',
      url: `/api/v1/wip/${first.json().claim.id}?sessionId=s-ayse`,
      headers: bearer(mert.token),
    });
    expect(release.statusCode).toBe(403);

    const overview = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: bearer(mert.token) });
    expect(overview.json().conflicts).toEqual([
      expect.objectContaining({ file: 'src/a.ts', members: expect.arrayContaining(['ayse', 'mert']) }),
    ]);
    await app.close();
  });

  it('stops accepting a revoked key', async () => {
    const app = hub();
    const ayse = await join(app, 'ayse');
    await app.inject({ method: 'DELETE', url: `/api/v1/members/${ayse.id}`, headers: bearer(ADMIN) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(ayse.token) });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('serves the dashboard without auth but keeps data protected', async () => {
    const app = hub();
    for (const url of ['/', '/app.js', '/style.css']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: 'GET', url: '/api/v1/overview' })).statusCode).toBe(401);
    await app.close();
  });
});
