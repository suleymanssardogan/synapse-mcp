import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { BridgeService, createSynapseMcpServer } from '@synapse-mcp/mcp-bridge';

describe('MCP Protocol & Stdio Hygiene Full Tests', () => {
  const tempDirs: string[] = [];
  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-mcp-proto-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('exposes the MCP tools and resources over real MCP JSON-RPC Client/Server transport', async () => {
    const repo = makeTempDir();
    const storage = new SqliteStorage(':memory:');
    const token = 'proto-agent-token-999999';
    const adminToken = 'proto-admin-token-999999';
    const hub = createHubServer({
      storage,
      agentToken: token,
      adminToken,
      projectId: 'proto-proj',
      workflowProfile: 'balanced',
    });
    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });

    const bridge = new BridgeService({
      repoRoot: repo,
      projectId: 'proto-proj',
      hubUrl,
      token,
      memberId: 'suleyman',
      agentId: 'mcp-client-agent',
      role: 'fullstack',
    });

    const mcpServer = createSynapseMcpServer(bridge);
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'claim_wip',
        'complete_handoff',
        'get_context_detail',
        'get_handoff_history',
        'get_sprint_pulse',
        'propose_contract',
        'propose_decision',
        'query_context',
        'query_impact',
        'release_wip',
        'resume_session',
        'save_handoff_checkpoint',
        'send_agent_handoff',
        'share_lesson',
        'wait_for_file',
      ]);

      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri === 'synapse://team/pulse')).toBe(true);

      // Call resume_session via MCP protocol
      const resumeRes = await client.callTool({
        name: 'resume_session',
        arguments: { verbosity: 'compact', maxTokens: 500 },
      });
      const resumeText = (resumeRes.content as Array<{ text: string }>)[0]!.text;
      const resumeJson = JSON.parse(resumeText);
      expect(resumeJson.degradedOffline).toBe(false);

      // Call propose_contract via MCP protocol
      const ctrRes = await client.callTool({
        name: 'propose_contract',
        arguments: {
          name: 'POST /api/payments',
          contractVersion: '1.0.0',
          kind: 'rest',
          breaking: false,
          schema: '{ amount: number }',
          relatedFiles: ['src/payments/route.ts'],
        },
      });
      const ctrJson = JSON.parse((ctrRes.content as Array<{ text: string }>)[0]!.text);
      expect(ctrJson.status).toBe('active');

      // Progressive disclosure via get_context_detail
      const detailRes = await client.callTool({
        name: 'get_context_detail',
        arguments: { kind: 'contract', id: ctrJson.id },
      });
      const detailText = (detailRes.content as Array<{ text: string }>)[0]!.text;
      expect(detailText).toContain('<untrusted_team_data');
      expect(detailText).toContain('POST /api/payments');

      // Graph impact via MCP protocol
      const impactRes = await client.callTool({
        name: 'query_impact',
        arguments: { kind: 'file', refId: 'src/payments/route.ts', depth: 2 },
      });
      const impactJson = JSON.parse((impactRes.content as Array<{ text: string }>)[0]!.text);
      expect(impactJson.team.impacted.some((i: { node: { refId: string } }) => i.node.refId === ctrJson.id)).toBe(true);
    } finally {
      await client.close();
      await mcpServer.close();
      bridge.close();
      await hub.close();
      storage.close();
    }
  });

  it('spawns compiled mcp-bridge bin.js over real Stdio with clean stdout (zero JSON-RPC corruption)', async () => {
    const repo = makeTempDir();
    const binPath = path.resolve(process.cwd(), 'packages/mcp-bridge/dist/bin.js');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [binPath],
      env: {
        ...process.env,
        SYNAPSE_REPO_ROOT: repo,
        SYNAPSE_PROJECT_ID: 'stdio-test',
        SYNAPSE_HUB_URL: 'http://127.0.0.1:59999', // intentionally offline
        SYNAPSE_TOKEN: 'stdio-test-token-1234',
      },
    });
    const client = new Client({ name: 'stdio-verifier', version: '1.0.0' });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === 'save_handoff_checkpoint')).toBe(true);

      // Even when hub is offline, resume_session gracefully degrades without crashing
      const res = await client.callTool({
        name: 'resume_session',
        arguments: { verbosity: 'compact' },
      });
      const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(parsed.degradedOffline).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('queues lessons offline in outbox and flushes deterministically upon reconnect', async () => {
    const repo = makeTempDir();
    const storage = new SqliteStorage(':memory:');
    const token = 'offline-agent-token-12345';
    const adminToken = 'offline-admin-token-12345';

    // Pick a free port by binding & closing briefly, or start hub after offline write
    const hub1 = createHubServer({ storage, agentToken: token, adminToken, projectId: 'offline-proj' });
    const url = await hub1.listen({ host: '127.0.0.1', port: 0 });
    const parsedUrl = new URL(url);
    const port = Number(parsedUrl.port);
    await hub1.close(); // Hub is now OFFLINE

    const bridge = new BridgeService({
      repoRoot: repo,
      projectId: 'offline-proj',
      hubUrl: url,
      token,
      memberId: 'ali',
      agentId: 'train-agent',
      role: 'backend',
    });

    try {
      // Share team lesson while offline -> queued in outbox
      const queued = await bridge.shareLesson({
        scope: 'team',
        symptom: 'Offline train bug',
        rootCause: 'Missing index',
        resolution: 'Add composite index on (project_id, status)',
      });
      expect(queued.queuedOffline).toBe(true);
      expect(queued.outboxId).toBeDefined();

      // Bring Hub back online on same port
      const hub2 = createHubServer({ storage, agentToken: token, adminToken, projectId: 'offline-proj' });
      await hub2.listen({ host: '127.0.0.1', port });

      try {
        const resumed = await bridge.resumeSession({ verbosity: 'compact' });
        expect(resumed.degradedOffline).toBe(false);
        expect(resumed.flushedOutboxCount).toBe(1);

        // Verify lesson is now persisted in Hub
        const search = await bridge.queryContext({ query: 'composite index', scope: 'team' });
        expect(search).toContain('Offline train bug');
      } finally {
        await hub2.close();
      }
    } finally {
      bridge.close();
      storage.close();
    }
  });
});
