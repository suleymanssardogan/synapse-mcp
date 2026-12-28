import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  GraphNodeKindSchema,
  GraphScopeSchema,
  HandoffStatusSchema,
  HandoffCheckpointSchema,
  VerbositySchema,
} from '@synapse-mcp/core';
import { BridgeService } from './bridge-service.js';

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

export function createSynapseMcpServer(bridge: BridgeService): McpServer {
  const server = new McpServer({
    name: 'synapse-mcp',
    version: '0.1.0',
  });

  server.tool(
    'resume_session',
    'Register/resume this agent session, flush offline outbox, check branch drift, review expired reservations and local checkpoint drafts, and fetch delta team pulse.',
    {
      verbosity: VerbositySchema.optional(),
      maxTokens: z.number().int().min(100).max(8000).optional(),
    },
    async (args) => jsonResult(await bridge.resumeSession(args)),
  );

  server.tool(
    'get_sprint_pulse',
    'Get token-budgeted sprint pulse (active sessions, WIP claims, pending HITL approvals, open handoffs, contracts, delta events).',
    {
      sinceSeq: z.number().int().nonnegative().optional(),
      sprintId: z.string().optional(),
      verbosity: VerbositySchema.optional(),
      maxTokens: z.number().int().min(100).max(8000).optional(),
    },
    async (args) => textResult(await bridge.getSprintPulse(args)),
  );

  server.tool(
    'get_context_detail',
    'Progressive Disclosure: fetch the full record for a specific decision, contract, handoff, or lesson by ID.',
    {
      kind: z.enum(['decision', 'contract', 'handoff', 'lesson']),
      id: z.string().min(1),
    },
    async (args) => textResult(await bridge.getContextDetail(args.kind, args.id)),
  );

  server.tool(
    'claim_wip',
    'Claim active WIP lease on repository files before editing. Returns deterministic conflicts if another session is touching the same files.',
    {
      files: z.array(z.string()).optional(),
      intent: z.string().min(1).max(500),
      storyRef: z.string().optional(),
      sprintId: z.string().optional(),
      branch: z.string().optional(),
      ttlSeconds: z.number().int().min(60).max(86400).optional(),
    },
    async (args) => jsonResult(await bridge.claimWip(args)),
  );

  server.tool(
    'release_wip',
    'Release an active WIP claim when finished or switching tasks.',
    {
      claimId: z.string().min(1),
    },
    async (args) => jsonResult(await bridge.releaseWip(args.claimId)),
  );

  server.tool(
    'wait_for_file',
    'Ask for a file a teammate holds. Returns "free", or "waiting" with the holders; then the team is notified when it is free. Work on something else meanwhile and call again later instead of polling.',
    {
      file: z.string().min(1).max(500),
    },
    async (args) => jsonResult(await bridge.waitForFile(args.file)),
  );

  server.tool(
    'propose_decision',
    'Propose an Architecture Decision Record (ADR). Subject to HITL approval depending on workflowProfile.',
    {
      title: z.string().min(1).max(200),
      context: z.string().min(1).max(2000),
      decision: z.string().min(1).max(2000),
      consequences: z.string().max(1000).optional(),
      storyRef: z.string().optional(),
      relatedFiles: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonResult(await bridge.proposeDecision(args)),
  );

  server.tool(
    'propose_contract',
    'Propose an API or schema contract update. Breaking contracts require human approval in balanced/strict-agile profiles.',
    {
      name: z.string().min(1).max(200),
      contractVersion: z.string().min(1).max(32),
      sourcePr: z.string().optional().describe('GitHub pull request URL for the proposed API change'),
      kind: z.enum(['rest', 'graphql', 'rpc', 'type', 'event']),
      breaking: z.boolean().optional(),
      schema: z.string().min(1).max(8000),
      storyRef: z.string().optional(),
      relatedFiles: z.array(z.string()).optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonResult(await bridge.proposeContract(args)),
  );

  server.tool(
    'send_agent_handoff',
    'Send a task handoff with a Definition of Done checklist. Use toRepo to send it to another repository in the workspace.',
    {
      toRole: z.string().min(1),
      toRepo: z.string().optional().describe('Destination workspace repository ID. Related paths are relative to this repository.'),
      toMember: z.string().optional().describe('Exact name of a workspace member to assign the handoff to'),
      sourcePr: z.string().optional().describe('GitHub pull request URL for this handoff'),
      toAgentId: z.string().optional(),
      title: z.string().min(1).max(200),
      summary: z.string().min(1).max(2000),
      snippet: z.string().max(4000).optional(),
      storyRef: z.string().optional(),
      relatedFiles: z.array(z.string()).optional(),
      dodChecklist: z
        .array(z.object({ item: z.string().min(1), verified: z.boolean().default(false) }))
        .optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonResult(await bridge.sendAgentHandoff(args)),
  );

  server.tool(
    'get_handoff_history',
    'Read one saved handoff revision. Pass nextBefore as before to fetch the preceding revision.',
    { handoffId: z.string().min(1), before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() },
    async ({ handoffId, before }) => textResult(await bridge.getHandoffHistory(handoffId, before)),
  );

  server.tool(
    'save_handoff_checkpoint',
    'Save the continuation card for an assigned workspace handoff. A connection failure keeps a local draft for review in resume_session.',
    {
      handoffId: z.string().min(1), expectedVersion: z.number().int().positive(),
      checkpoint: HandoffCheckpointSchema.extend({ files: HandoffCheckpointSchema.shape.files.unwrap().optional() }),
    },
    async ({ handoffId, expectedVersion, checkpoint }) => jsonResult(await bridge.saveHandoffCheckpoint(handoffId, expectedVersion, checkpoint)),
  );

  server.tool(
    'complete_handoff',
    'Transition a handoff status (in_progress, pending_approval, done, rejected) with optimistic locking and DoD verification.',
    {
      handoffId: z.string().min(1),
      expectedVersion: z.number().int().positive(),
      status: HandoffStatusSchema,
      dodChecklist: z.array(z.object({ item: z.string().min(1), verified: z.boolean() })).optional(),
      reason: z.string().optional(),
    },
    async (args) => jsonResult(await bridge.updateHandoff(args)),
  );

  server.tool(
    'share_lesson',
    'Record a debugging or environment lesson in either the local personal graph or the shared team graph.',
    {
      scope: GraphScopeSchema.optional(),
      symptom: z.string().min(1).max(1000),
      rootCause: z.string().min(1).max(1000),
      resolution: z.string().min(1).max(2000),
      snippet: z.string().max(4000).optional(),
      relatedFiles: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonResult(await bridge.shareLesson(args)),
  );

  server.tool(
    'query_context',
    'Search decisions, contracts, handoffs, and lessons across local and/or team memory with token budgeting.',
    {
      query: z.string().min(1),
      scope: z.enum(['local', 'team', 'both']).optional(),
      verbosity: VerbositySchema.optional(),
      maxTokens: z.number().int().min(100).max(8000).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async (args) => textResult(await bridge.queryContext(args)),
  );

  server.tool(
    'query_impact',
    'Query the Dual-Layer Graph Brain for deterministic 1-3 hop Blast Radius impact analysis on a file, decision, contract, or story.',
    {
      kind: GraphNodeKindSchema,
      refId: z.string().min(1),
      depth: z.number().int().min(1).max(3).optional(),
      scope: z.enum(['local', 'team', 'both']).optional(),
    },
    async (args) => jsonResult(await bridge.queryImpact(args)),
  );

  // MCP Resources (for clients that support Resources)
  server.resource('team-pulse', 'synapse://team/pulse', async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: 'text/plain',
        text: await bridge.getSprintPulse({ verbosity: 'compact', maxTokens: 1000 }),
      },
    ],
  }));

  return server;
}
