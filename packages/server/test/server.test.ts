import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';

describe('server: Auth, A2A Agent Card & HITL Approval workflow', () => {
  let storage: SqliteStorage | undefined;

  afterEach(() => {
    storage?.close();
    storage = undefined;
  });

  it('exposes public A2A Agent Card and protects /api/v1 with Bearer auth', async () => {
    storage = new SqliteStorage(':memory:');
    const app = createHubServer({
      storage,
      token: 'secret-team-token',
      projectId: 'uni-capstone',
      workflowProfile: 'balanced',
    });

    const cardRes = await app.inject({ method: 'GET', url: '/.well-known/agent.json' });
    expect(cardRes.statusCode).toBe(200);
    const card = cardRes.json();
    expect(card.protocol).toBe('a2a/1.0');
    expect(card.endpoints.tasksSend).toBe('/api/v1/a2a/tasks/send');

    const unauth = await app.inject({ method: 'GET', url: '/api/v1/pulse' });
    expect(unauth.statusCode).toBe(401);

    await app.close();
  });

  it('enforces HITL approval on breaking contracts and supports A2A task send/get', async () => {
    storage = new SqliteStorage(':memory:');
    const app = createHubServer({
      storage,
      token: 'secret-team-token',
      projectId: 'uni-capstone',
      workflowProfile: 'balanced',
    });
    const headers = { authorization: 'Bearer secret-team-token' };

    // Propose breaking contract -> enters pending_approval
    const propRes = await app.inject({
      method: 'POST',
      url: '/api/v1/contracts',
      headers,
      payload: {
        name: 'GET /api/orders',
        contractVersion: '2.0.0',
        kind: 'rest',
        breaking: true,
        schema: '{ items: Order[] }',
        proposedBy: 'ali/be-agent',
      },
    });
    expect(propRes.statusCode).toBe(200);
    const proposed = propRes.json();
    expect(proposed.status).toBe('pending_approval');

    // Human approves via HITL endpoint
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${proposed.id}/decide`,
      headers,
      payload: {
        targetKind: 'contract',
        decision: 'approve',
        reviewer: 'suleyman',
      },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().status).toBe('active');
    expect(approveRes.json().approvedBy).toBe('suleyman');

    // External A2A task send & get
    const taskRes = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/tasks/send',
      headers,
      payload: {
        fromAgent: 'langgraph-planner',
        toRole: 'frontend',
        title: 'Update Order List UI',
        message: 'Consume GET /api/orders v2.0.0',
      },
    });
    expect(taskRes.statusCode).toBe(200);
    const taskId = taskRes.json().taskId;

    const getTaskRes = await app.inject({
      method: 'GET',
      url: `/api/v1/a2a/tasks/${taskId}`,
      headers,
    });
    expect(getTaskRes.statusCode).toBe(200);
    expect(getTaskRes.json().status).toBe('open');

    await app.close();
  });
});
