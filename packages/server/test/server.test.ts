import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';

const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const ADMIN_TOKEN = 'admin-token-0123456789abcdef';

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
      agentToken: AGENT_TOKEN,
      adminToken: ADMIN_TOKEN,
      projectId: 'uni-capstone',
      workflowProfile: 'balanced',
    });

    const cardRes = await app.inject({ method: 'GET', url: '/.well-known/agent.json' });
    expect(cardRes.statusCode).toBe(200);
    const card = cardRes.json();
    expect(card.preferredTransport).toBe('JSONRPC');
    expect(card.url).toContain('/a2a');

    const unauth = await app.inject({ method: 'GET', url: '/api/v1/pulse' });
    expect(unauth.statusCode).toBe(401);

    await app.close();
  });

  it('enforces HITL approval on breaking contracts (admin only) and supports REST A2A task send/get', async () => {
    storage = new SqliteStorage(':memory:');
    const app = createHubServer({
      storage,
      agentToken: AGENT_TOKEN,
      adminToken: ADMIN_TOKEN,
      projectId: 'uni-capstone',
      workflowProfile: 'balanced',
    });
    const agentHeaders = { authorization: `Bearer ${AGENT_TOKEN}` };
    const adminHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` };

    // Propose breaking contract -> enters pending_approval
    const propRes = await app.inject({
      method: 'POST',
      url: '/api/v1/contracts',
      headers: agentHeaders,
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

    // Human approves via HITL endpoint with admin token
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${proposed.id}/decide`,
      headers: adminHeaders,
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
      headers: agentHeaders,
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
      headers: agentHeaders,
    });
    expect(getTaskRes.statusCode).toBe(200);
    expect(getTaskRes.json().status).toBe('open');

    await app.close();
  });
});
