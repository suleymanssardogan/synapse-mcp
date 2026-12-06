import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import {
  GraphNodeKindSchema,
  HandoffStatusSchema,
  PrivacyGuard,
  PrivacyMode,
  StoragePort,
  SynapseError,
  WorkflowProfile,
  WorkflowProfileSchema,
} from '@synapse-mcp/core';

export interface HubServerOptions {
  storage: StoragePort;
  token: string;
  projectId: string;
  privacyMode?: PrivacyMode;
  workflowProfile?: WorkflowProfile;
  logger?: boolean;
}

const RegisterSessionBody = z.object({
  sessionId: z.string().min(1),
  memberId: z.string().min(1),
  agentId: z.string().min(1),
  role: z.string().min(1),
  capabilities: z.array(z.string()).optional(),
  ttlSeconds: z.number().int().positive().optional(),
});

const HeartbeatBody = z.object({
  lastSeenSeq: z.number().int().nonnegative().optional(),
  ttlSeconds: z.number().int().positive().optional(),
});

const ClaimWipBody = z.object({
  sessionId: z.string().min(1),
  memberId: z.string().min(1),
  agentId: z.string().min(1),
  sprintId: z.string().optional(),
  storyRef: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  intent: z.string().min(1).max(500),
  ttlSeconds: z.number().int().positive().optional(),
});

const ProposeDecisionBody = z.object({
  sprintId: z.string().optional(),
  storyRef: z.string().optional(),
  title: z.string().min(1).max(200),
  context: z.string().min(1).max(2000),
  decision: z.string().min(1).max(2000),
  consequences: z.string().max(1000).optional(),
  relatedFiles: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  proposedBy: z.string().min(1),
  sessionId: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

const ProposeContractBody = z.object({
  sprintId: z.string().optional(),
  storyRef: z.string().optional(),
  name: z.string().min(1).max(200),
  contractVersion: z.string().min(1).max(32),
  kind: z.enum(['rest', 'graphql', 'rpc', 'type', 'event']),
  breaking: z.boolean().optional(),
  schema: z.string().min(1).max(8000),
  relatedFiles: z.array(z.string()).optional(),
  proposedBy: z.string().min(1),
  sessionId: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

const CreateHandoffBody = z.object({
  sprintId: z.string().optional(),
  storyRef: z.string().optional(),
  fromAgent: z.string().min(1),
  fromMemberId: z.string().min(1),
  sessionId: z.string().optional(),
  toRole: z.string().min(1),
  toAgentId: z.string().optional(),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(2000),
  snippet: z.string().max(4000).optional(),
  relatedFiles: z.array(z.string()).optional(),
  dodChecklist: z.array(z.object({ item: z.string().min(1), verified: z.boolean().default(false) })).optional(),
  idempotencyKey: z.string().optional(),
});

const UpdateHandoffBody = z.object({
  expectedVersion: z.number().int().positive(),
  status: HandoffStatusSchema,
  dodChecklist: z.array(z.object({ item: z.string().min(1), verified: z.boolean() })).optional(),
  actorId: z.string().min(1),
  actorType: z.enum(['agent', 'human']).default('agent'),
  sessionId: z.string().optional(),
  reason: z.string().optional(),
});

const ShareLessonBody = z.object({
  authorId: z.string().min(1),
  sessionId: z.string().optional(),
  symptom: z.string().min(1).max(1000),
  rootCause: z.string().min(1).max(1000),
  resolution: z.string().min(1).max(2000),
  snippet: z.string().max(4000).optional(),
  relatedFiles: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  idempotencyKey: z.string().optional(),
});

const ApprovalDecideBody = z.object({
  targetKind: z.enum(['decision', 'contract', 'handoff']),
  decision: z.enum(['approve', 'reject']),
  reviewer: z.string().min(1),
  reason: z.string().max(500).optional(),
});

const A2ATaskSendBody = z.object({
  id: z.string().optional(),
  fromAgent: z.string().min(1),
  fromMemberId: z.string().default('external-a2a'),
  toRole: z.string().min(1),
  toAgentId: z.string().optional(),
  title: z.string().min(1),
  message: z.string().min(1),
  storyRef: z.string().optional(),
  relatedFiles: z.array(z.string()).optional(),
  dodChecklist: z.array(z.object({ item: z.string().min(1), verified: z.boolean().default(false) })).optional(),
});

export function createHubServer(options: HubServerOptions): FastifyInstance {
  const { storage, token, projectId } = options;
  const privacy = new PrivacyGuard(options.privacyMode ?? 'metadata-only');
  const workflowProfile: WorkflowProfile = WorkflowProfileSchema.parse(
    options.workflowProfile ?? 'balanced',
  );
  const events = new EventEmitter();
  events.setMaxListeners(100);

  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof SynapseError) {
      return reply.status(err.statusCode).send({
        error: err.code,
        message: err.message,
        details: err.details,
      });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Invalid request payload',
        details: err.flatten(),
      });
    }
    return reply.status(500).send({
      error: 'INTERNAL_ERROR',
      message: err instanceof Error ? err.message : 'Unknown error',
    });
  });

  // Public health endpoint
  app.get('/health', async () => ({
    status: 'ok',
    projectId,
    privacyMode: privacy.getMode(),
    workflowProfile,
    timestamp: new Date().toISOString(),
  }));

  // Public A2A Agent Card (/.well-known/agent.json)
  app.get('/.well-known/agent.json', async () => ({
    name: `Synapse Hub (${projectId})`,
    description:
      'Deterministic Shared Context MCP + A2A Harness Hub for multi-agent software engineering teams.',
    version: '0.1.0',
    protocol: 'a2a/1.0',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
      humanInTheLoop: true,
    },
    authentication: {
      schemes: ['bearer'],
    },
    endpoints: {
      tasksSend: '/api/v1/a2a/tasks/send',
      tasksGet: '/api/v1/a2a/tasks/{id}',
      eventsSse: '/api/v1/events',
      pulse: '/api/v1/pulse',
    },
    skills: [
      { id: 'wip-coordination', name: 'WIP Lease & Conflict Detection' },
      { id: 'handoff-routing', name: 'A2A Handoff & DoD Verification' },
      { id: 'graph-impact', name: 'Deterministic Graph Blast Radius' },
      { id: 'hitl-governance', name: 'Human-in-the-Loop Contract & Decision Approval' },
    ],
  }));

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || authHeader !== `Bearer ${token}`) {
      return reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Invalid or missing Bearer token' });
    }
  };

  // Protected /api/v1 routes
  app.register(async (api) => {
    api.addHook('preHandler', requireAuth);

    // ---- Sessions ----
    api.post('/sessions/register', async (req) => {
      const body = RegisterSessionBody.parse(req.body);
      const session = storage.registerSession({ ...body, projectId });
      events.emit('event', { type: 'session.registered', data: session });
      return session;
    });

    api.post('/sessions/:sessionId/heartbeat', async (req) => {
      const { sessionId } = req.params as { sessionId: string };
      const body = HeartbeatBody.parse(req.body ?? {});
      return storage.heartbeatSession(projectId, sessionId, body.lastSeenSeq, body.ttlSeconds);
    });

    // ---- Pulse & Search ----
    api.get('/pulse', async (req) => {
      const q = req.query as { sinceSeq?: string; sprintId?: string };
      const sinceSeq = q.sinceSeq ? Number.parseInt(q.sinceSeq, 10) || 0 : 0;
      return storage.getPulse(projectId, sinceSeq, q.sprintId);
    });

    api.get('/context/search', async (req) => {
      const q = req.query as { q?: string; limit?: string };
      const query = q.q ?? '';
      const limit = q.limit ? Math.min(Number.parseInt(q.limit, 10) || 10, 50) : 10;
      return storage.queryContext(projectId, query, limit);
    });

    api.get('/context/:kind/:id', async (req, reply) => {
      const { kind, id } = req.params as { kind: string; id: string };
      let item: unknown;
      if (kind === 'decision') item = storage.getDecision(projectId, id);
      else if (kind === 'contract') item = storage.getContract(projectId, id);
      else if (kind === 'handoff') item = storage.getHandoff(projectId, id);
      else if (kind === 'lesson') item = storage.getLesson(projectId, id);
      else return reply.status(400).send({ error: 'INVALID_KIND', message: `Unsupported kind "${kind}"` });

      if (!item) return reply.status(404).send({ error: 'NOT_FOUND', message: `${kind} "${id}" not found` });
      return item;
    });

    // ---- WIP Claims ----
    api.post('/wip', async (req) => {
      const body = ClaimWipBody.parse(req.body);
      const result = storage.claimWip({
        ...body,
        projectId,
        intent: privacy.sanitizeText(body.intent),
        workflowProfile,
      });
      if (result.conflicts.length > 0) {
        events.emit('event', { type: 'wip.conflict', data: result });
      } else {
        events.emit('event', { type: 'wip.claimed', data: result.claim });
      }
      return result;
    });

    api.delete('/wip/:id', async (req) => {
      const { id } = req.params as { id: string };
      const q = req.query as { actorId?: string; sessionId?: string };
      const released = storage.releaseWip(projectId, id, q.actorId ?? 'unknown', q.sessionId);
      events.emit('event', { type: 'wip.released', data: released });
      return released;
    });

    // ---- Decisions ----
    api.post('/decisions', async (req) => {
      const body = ProposeDecisionBody.parse(req.body);
      const record = storage.proposeDecision({
        ...body,
        projectId,
        context: privacy.sanitizeText(body.context),
        decision: privacy.sanitizeText(body.decision),
        consequences: body.consequences ? privacy.sanitizeText(body.consequences) : undefined,
        workflowProfile,
      });
      events.emit('event', { type: 'decision.proposed', data: record });
      return record;
    });

    // ---- Contracts ----
    api.post('/contracts', async (req) => {
      const body = ProposeContractBody.parse(req.body);
      const record = storage.proposeContract({
        ...body,
        projectId,
        schema: privacy.sanitizeText(body.schema),
        workflowProfile,
      });
      events.emit('event', { type: 'contract.proposed', data: record });
      return record;
    });

    // ---- Handoffs ----
    api.post('/handoffs', async (req) => {
      const body = CreateHandoffBody.parse(req.body);
      const record = storage.createHandoff({
        ...body,
        projectId,
        summary: privacy.sanitizeText(body.summary),
        snippet: privacy.sanitizeSnippet(body.snippet),
      });
      events.emit('event', { type: 'handoff.assigned', data: record });
      return record;
    });

    api.patch('/handoffs/:id', async (req) => {
      const { id } = req.params as { id: string };
      const body = UpdateHandoffBody.parse(req.body);
      const updated = storage.updateHandoff({
        ...body,
        projectId,
        handoffId: id,
        workflowProfile,
      });
      events.emit('event', { type: 'handoff.updated', data: updated });
      return updated;
    });

    // ---- Lessons ----
    api.post('/lessons', async (req) => {
      const body = ShareLessonBody.parse(req.body);
      const record = storage.shareLesson({
        ...body,
        projectId,
        scope: 'team',
        symptom: privacy.sanitizeText(body.symptom),
        rootCause: privacy.sanitizeText(body.rootCause),
        resolution: privacy.sanitizeText(body.resolution),
        snippet: privacy.sanitizeSnippet(body.snippet),
      });
      events.emit('event', { type: 'lesson.shared', data: record });
      return record;
    });

    // ---- HITL Approvals ----
    api.get('/approvals/pending', async () => storage.listPendingApprovals(projectId));

    api.post('/approvals/:id/decide', async (req) => {
      const { id } = req.params as { id: string };
      const body = ApprovalDecideBody.parse(req.body);
      const result = storage.decideApproval({
        projectId,
        targetKind: body.targetKind,
        targetId: id,
        decision: body.decision,
        reviewer: body.reviewer,
        reason: body.reason,
      });
      events.emit('event', { type: 'approval.resolved', data: { targetKind: body.targetKind, id, decision: body.decision } });
      return result;
    });

    // ---- Graph Blast Radius ----
    api.get('/graph/impact', async (req, reply) => {
      const q = req.query as { kind?: string; refId?: string; nodeId?: string; depth?: string };
      const depth = q.depth ? Number.parseInt(q.depth, 10) || 2 : 2;
      let targetNodeId = q.nodeId;
      if (!targetNodeId && q.kind && q.refId) {
        const parsedKind = GraphNodeKindSchema.parse(q.kind);
        const node = storage.findGraphNodeByRef(projectId, parsedKind, q.refId);
        if (!node) {
          return { rootNodeId: `${q.kind}:${q.refId}`, maxDepth: depth, impacted: [] };
        }
        targetNodeId = node.id;
      }
      if (!targetNodeId) {
        return reply.status(400).send({ error: 'VALIDATION_ERROR', message: 'Provide nodeId or (kind + refId)' });
      }
      return storage.getBlastRadius(projectId, targetNodeId, depth);
    });

    // ---- Audit Log ----
    api.get('/audit', async (req) => {
      const q = req.query as { sinceSeq?: string; limit?: string };
      const sinceSeq = q.sinceSeq ? Number.parseInt(q.sinceSeq, 10) || 0 : 0;
      const limit = q.limit ? Math.min(Number.parseInt(q.limit, 10) || 50, 200) : 50;
      return storage.listAuditEvents(projectId, sinceSeq, limit);
    });

    // ---- A2A Standard Task Endpoints ----
    api.post('/a2a/tasks/send', async (req) => {
      const body = A2ATaskSendBody.parse(req.body);
      const handoff = storage.createHandoff({
        projectId,
        storyRef: body.storyRef,
        fromAgent: body.fromAgent,
        fromMemberId: body.fromMemberId,
        toRole: body.toRole,
        toAgentId: body.toAgentId,
        title: body.title,
        summary: privacy.sanitizeText(body.message),
        relatedFiles: body.relatedFiles,
        dodChecklist: body.dodChecklist,
        idempotencyKey: body.id,
      });
      events.emit('event', { type: 'a2a.task.created', data: handoff });
      return {
        taskId: handoff.id,
        status: handoff.status,
        seq: handoff.seq,
        handoff,
      };
    });

    api.get('/a2a/tasks/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const handoff = storage.getHandoff(projectId, id);
      if (!handoff) {
        return reply.status(404).send({ error: 'NOT_FOUND', message: `A2A task "${id}" not found` });
      }
      return {
        taskId: handoff.id,
        status: handoff.status,
        version: handoff.version,
        seq: handoff.seq,
        handoff,
      };
    });

    // ---- SSE Live Event Stream ----
    api.get('/events', async (req, reply) => {
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      reply.raw.write(`event: connected\ndata: ${JSON.stringify({ projectId })}\n\n`);

      const onEvent = (evt: { type: string; data: unknown }) => {
        reply.raw.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
      };
      events.on('event', onEvent);

      req.raw.on('close', () => {
        events.off('event', onEvent);
      });
      return reply;
    });
  }, { prefix: '/api/v1' });

  return app;
}
