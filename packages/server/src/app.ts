import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { registerDashboard } from './dashboard.js';
import { buildOverview, findFileConflicts } from './overview.js';
import { buildWorkspaceInbox } from './inbox.js';
import { buildBlockedWork } from './blocked-work.js';
import { buildWorkspaceNotices, noticePreferenceKey } from './workspace-notices.js';
import { githubRepoFromPr, githubRepoKey, readGitHubPullRequest, startPullRequestPolling } from './handoff-github.js';
import { buildSummary, dueSummary } from './summary.js';
import { Notify, describeFreed } from './notify.js';
import {
  ActorRole,
  AgentHandoff,
  ClaimWipResult,
  ContractSubscriptionSchema,
  CascadeDecisionEngine,
  DecisionEnginePort,
  GraphNodeKindSchema,
  GitHubRepoSchema,
  HandoffStatusSchema,
  HandoffCheckpointSchema,
  HookObservationSchema,
  MIN_TOKEN_LENGTH,
  PrivacyGuard,
  PrivacyMode,
  PullRequestUrlSchema,
  StoragePort,
  SynapseError,
  TeamMember,
  WorkflowProfile,
  WorkflowProfileSchema,
  RepoIdSchema,
  RepoAccessRole,
  RepoAccessRoleSchema,
  WorkspaceIdSchema,
  WorkspacePrStatus,
  WorkspaceReposSchema,
  describeOverlap,
  normalizeRepoPath,
  normalizeRepoPaths,
} from '@synapse-mcp/core';

export interface HubServerOptions {
  storage: StoragePort;
  /** Token issued to coding agents (cannot approve HITL items or force-release WIP). */
  agentToken: string;
  /** Token held by human reviewers (required for HITL approvals and force-release). */
  adminToken: string;
  projectId: string;
  privacyMode?: PrivacyMode;
  workflowProfile?: WorkflowProfile;
  /** Optional 4-layer decision engine (defaults to deterministic RuleBasedDecisionEngine). */
  decisionEngine?: DecisionEnginePort;
  logger?: boolean;
  /** Called with a short human message on overlaps and new approval requests. */
  notify?: Notify;
  /** How often to look for expired claims and freed files. */
  sweepMs?: number;
  /** How long a file must stay free before the people waiting for it are told. */
  freeGraceMs?: number;
  /** Local time such as "18:00" for a daily summary through `notify`. */
  dailySummaryAt?: string;
  /** Provides the package teammates install, built on first use. */
  teamPackage?: () => Promise<string>;
}

const WEAK_TOKENS = new Set([
  'synapse-dev-token-change-me',
  'change-this-team-token',
  'changeme',
  'secret',
  'password',
]);

function assertStrongToken(name: string, value: string): void {
  if (!value || value.length < MIN_TOKEN_LENGTH || WEAK_TOKENS.has(value.toLowerCase())) {
    throw new Error(
      `${name} must be at least ${MIN_TOKEN_LENGTH} characters and not a known default placeholder`,
    );
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Run a dummy equal-length compare to avoid leaking length via timing
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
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

/** Function names per file. Leave a file out to claim all of it. */
const SymbolsBody = z.record(z.string(), z.array(z.string().min(1).max(200)).max(500)).optional();

const ClaimWipBody = z.object({
  sessionId: z.string().min(1),
  memberId: z.string().min(1),
  agentId: z.string().min(1),
  sprintId: z.string().optional(),
  storyRef: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  symbols: SymbolsBody,
  intent: z.string().min(1).max(500),
  ttlSeconds: z.number().int().positive().optional(),
});

const UpdateWipBody = z.object({
  sessionId: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  symbols: SymbolsBody,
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
  sourcePr: PullRequestUrlSchema.optional(),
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
  toRepo: RepoIdSchema.optional(),
  toMember: z.string().trim().min(1).max(128).optional(),
  sourcePr: PullRequestUrlSchema.optional(),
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
  // Note: any client-supplied actorType is ignored; server derives actorType from token role.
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

const A2ARestTaskSendBody = z.object({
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

const JsonRpcRequestBody = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const A2AMessageSendParams = z.object({
  message: z.object({
    role: z.string().default('user'),
    messageId: z.string().min(1).optional(),
    kind: z.literal('message').optional(),
    parts: z.array(
      z.object({
        kind: z.string(),
        text: z.string().optional(),
      }),
    ).min(1),
  }),
  metadata: z
    .object({
      fromAgent: z.string().optional(),
      fromMemberId: z.string().optional(),
      toRole: z.string().optional(),
      toAgentId: z.string().optional(),
      title: z.string().optional(),
      storyRef: z.string().optional(),
      relatedFiles: z.array(z.string()).optional(),
    })
    .optional(),
});

const A2ATasksGetParams = z.object({
  id: z.string().min(1),
});

function mapHandoffStatusToA2A(status: AgentHandoff['status']): string {
  switch (status) {
    case 'open':
      return 'submitted';
    case 'in_progress':
      return 'working';
    case 'pending_approval':
      return 'input-required';
    case 'done':
      return 'completed';
    case 'rejected':
      return 'rejected';
  }
}

function toA2ATask(handoff: AgentHandoff) {
  return {
    id: handoff.id,
    contextId: handoff.sprintId,
    kind: 'task',
    status: {
      state: mapHandoffStatusToA2A(handoff.status),
      timestamp: handoff.updatedAt,
    },
    metadata: {
      title: handoff.title,
      fromAgent: handoff.fromAgent,
      toRole: handoff.toRole,
      toAgentId: handoff.toAgentId,
      storyRef: handoff.storyRef,
      version: handoff.version,
      seq: handoff.seq,
    },
    artifacts: [
      {
        name: 'handoff-summary',
        parts: [{ kind: 'text', text: handoff.summary }],
      },
    ],
  };
}

interface AuthedRequest extends FastifyRequest {
  actorRole?: ActorRole;
  /** Set when the caller used a personal member key: identity comes from the key, not the body. */
  member?: TeamMember;
  repoRole?: RepoAccessRole;
  reviewRepo?: string;
}

const InviteBody = z.object({
  name: z.string().regex(/^[\p{L}\p{N}._-]{1,40}$/u, 'Use letters, digits, dot, dash or underscore'),
  ttlSeconds: z.number().int().min(60).max(604800).optional(),
});
const JoinBody = z.object({ code: z.string().min(16).max(128) });

function forbidden(reply: FastifyReply, message: string) {
  return reply.status(403).send({ error: 'FORBIDDEN', message });
}

/** Overwrite self-declared identity fields so a member cannot act in a teammate's name. */
function bindIdentity<T>(req: AuthedRequest, body: T): T {
  const name = req.member?.name;
  if (!name) return body;
  const out = { ...body } as Record<string, unknown>;
  for (const key of ['memberId', 'fromMemberId']) if (key in out) out[key] = name;
  for (const key of ['proposedBy', 'authorId']) {
    if (typeof out[key] === 'string') out[key] = `${name}/${String(out[key]).split('/').pop()}`;
  }
  return out as T;
}

function createServer(options: Pick<HubServerOptions, 'adminToken' | 'agentToken' | 'logger'>): FastifyInstance {
  assertStrongToken('agentToken', options.agentToken);
  assertStrongToken('adminToken', options.adminToken);
  if (safeEqual(options.agentToken, options.adminToken)) {
    throw new Error('agentToken and adminToken must be distinct');
  }

  const app = Fastify({ logger: options.logger ?? false });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof SynapseError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: 'VALIDATION_ERROR', message: 'Invalid request payload', details: z.flattenError(err) });
    }
    return reply.status(500).send({ error: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Unknown error' });
  });
  return app;
}

function authorize(options: Pick<HubServerOptions, 'storage' | 'adminToken' | 'agentToken'>, membershipScope: string, restricted = false) {
  return async (req: AuthedRequest, reply: FastifyReply) => {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const candidate = header.slice('Bearer '.length);
      if (safeEqual(candidate, options.adminToken)) {
        req.actorRole = 'admin';
        return;
      }
      if (!restricted && safeEqual(candidate, options.agentToken)) {
        req.actorRole = 'agent';
        return;
      }
      const member = options.storage.findMemberByToken(membershipScope, candidate);
      if (member) {
        req.actorRole = 'agent';
        req.member = member;
        return;
      }
    }
    return reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Invalid or missing Bearer token' });
  };
}

async function requireAdmin(req: AuthedRequest, reply: FastifyReply) {
  if (req.actorRole !== 'admin') return forbidden(reply, 'Human admin token is required for this operation');
}

function registerPackage(app: FastifyInstance, teamPackage: HubServerOptions['teamPackage']): void {
  let packed: Promise<string> | undefined;
  app.get('/synapse.tgz', async (req, reply) => {
    if (!teamPackage) return reply.status(404).send({ error: 'NOT_FOUND', message: 'This hub offers no package' });
    packed ??= teamPackage();
    try {
      const file = await packed;
      return await reply.header('cache-control', 'no-store').type('application/gzip').send(createReadStream(file));
    } catch (err) {
      packed = undefined;
      req.log.error(err, 'Building the team package failed');
      return reply.status(503).send({ error: 'UNAVAILABLE', message: 'The package could not be built. See the hub log.' });
    }
  });
}

function streamEvents(req: AuthedRequest, reply: FastifyReply, streams: EventEmitter[], connected: object, details: boolean): void {
  reply.hijack();
  reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  reply.raw.write(`event: connected\ndata: ${JSON.stringify(connected)}\n\n`);
  const onEvent = (event: { type: string; data: unknown }) => {
    if (reply.raw.writableEnded) return;
    if (event.type === 'member.revoked' || event.type === 'access.changed') {
      if (req.member?.id === (event.data as { id: string }).id) reply.raw.end();
      return;
    }
    reply.raw.write(details ? `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n` : 'event: changed\ndata: {}\n\n');
  };
  for (const stream of streams) stream.on('event', onEvent);
  reply.raw.once('close', () => { for (const stream of streams) stream.off('event', onEvent); });
}

export function createHubServer(options: HubServerOptions): FastifyInstance {
  if (options.storage.getWorkspaceId()) throw new Error('Use the workspace Hub to open this database');
  const app = createServer(options);
  registerDashboard(app);
  registerPackage(app, options.teamPackage);
  registerProject(app, options);
  return app;
}

export interface WorkspaceServerOptions extends Omit<HubServerOptions, 'projectId'> {
  workspaceId: string;
  name: string;
  repos: string[];
  restricted?: boolean;
  githubToken?: string;
  githubFetch?: typeof fetch;
  githubPollMs?: number;
}

interface WorkspaceRoutes {
  id: string;
  membershipScope: string;
  eventsByRepo: ReadonlyMap<string, EventEmitter>;
  restricted: boolean;
  access: (repo: string, req: Pick<AuthedRequest, 'actorRole' | 'member' | 'reviewRepo'>) => RepoAccessRole | undefined;
  authenticate: (req: AuthedRequest, reply: FastifyReply) => Promise<unknown>;
  githubRepo: (repo: string) => string | undefined;
  readPullRequest: typeof readGitHubPullRequest;
}

const repoGrantKey = (memberId: string, repo: string) => `repo-access:${memberId}:${repo}`;
const reviewerHashKey = (memberId: string, repo: string) => `repo-review:${memberId}:${repo}`;
const reviewHash = (key: string) => createHash('sha256').update(key).digest('hex');

export function createWorkspaceServer(options: WorkspaceServerOptions): FastifyInstance {
  const app = createServer(options);
  const id = WorkspaceIdSchema.parse(options.workspaceId);
  const repos = WorkspaceReposSchema.parse(options.repos);
  const { storage } = options;
  storage.bindWorkspace(id);
  const membershipScope = `workspace:${id}`;
  const authenticateMember = authorize(options, membershipScope, Boolean(options.restricted));
  async function authenticate(req: AuthedRequest, reply: FastifyReply) {
    const key = req.headers.authorization?.slice('Bearer '.length) ?? '';
    if (!req.headers.authorization?.startsWith('Bearer syn_rev_')) return authenticateMember(req, reply);
    const match = /^syn_rev_(mbr_[\w-]+)\.([a-f0-9]{48})$/.exec(key);
    const member = match && storage.listMembers(membershipScope).find((item) => item.id === match[1]);
    if (member) {
      const hash = reviewHash(key);
      const repo = repos.find((name) => storage.getHubState(membershipScope, repoGrantKey(member.id, name)) === 'maintainer' &&
        safeEqual(storage.getHubState(membershipScope, reviewerHashKey(member.id, name)) ?? '', hash));
      if (repo) {
        req.member = member;
        req.actorRole = 'agent';
        req.reviewRepo = repo;
        return;
      }
    }
    return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid reviewer key' });
  }
  const workspace: WorkspaceRoutes = {
    id, membershipScope, restricted: Boolean(options.restricted), authenticate, eventsByRepo: new Map(repos.map((repo) => [repo, new EventEmitter()])),
    githubRepo: (repo) => storage.getHubState(membershipScope, githubRepoKey(repo)),
    readPullRequest: (url) => readGitHubPullRequest(url, options.githubToken, options.githubFetch),
    access: (repo, req) => {
      if (!repos.includes(repo)) return;
      if (req.actorRole === 'admin') return 'maintainer';
      if (req.reviewRepo) return req.reviewRepo === repo ? 'maintainer' : undefined;
      if (!options.restricted) return 'member';
      if (!req.member) return;
      const grant = RepoAccessRoleSchema.safeParse(storage.getHubState(membershipScope, repoGrantKey(req.member.id, repo)));
      return grant.success ? grant.data : undefined;
    },
  };
  const visibleRepos = (req: AuthedRequest) => repos.filter((repo) => workspace.access(repo, req));

  registerDashboard(app);
  registerPackage(app, options.teamPackage);
  app.get('/health', async () => ({ status: 'ok', workspaceId: id, wipReservation: true }));
  app.get('/api/v1/workspace', { preHandler: authenticate }, async (req: AuthedRequest) => ({
    workspaceId: id,
    name: options.name,
    repos: visibleRepos(req).map((repo) => {
      const activeWips = storage.listActiveWips(repo);
      return {
        id: repo,
        activeClaims: activeWips.length,
        conflicts: findFileConflicts(activeWips).length,
        pendingApprovals: storage.listPendingApprovals(repo).length,
      };
    }),
  }));
  app.get('/api/v1/workspace/inbox', { preHandler: authenticate }, async (req: AuthedRequest) =>
    buildWorkspaceInbox(storage, visibleRepos(req), req.reviewRepo ? undefined : req.member));
  app.get('/api/v1/workspace/weekly-hotspots', { preHandler: authenticate }, async (req: AuthedRequest) => {
    const until = new Date();
    const since = new Date(until.getTime() - 7 * 86_400_000).toISOString();
    const through = until.toISOString();
    const rows = visibleRepos(req).flatMap((repo) => storage.listWeeklyFileActivity(repo, since, through)
      .map((row) => ({ repo, ...row })));
    const byPath = (a: typeof rows[number], b: typeof rows[number]) => a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file);
    const wait = (row: typeof rows[number]) => Math.max(row.longestWaitSeconds ?? 0, row.oldestCurrentWaitSeconds ?? 0);
    return {
      since, through,
      overlaps: rows.filter((row) => row.overlapWarnings >= 2)
        .sort((a, b) => b.overlapWarnings - a.overlapWarnings || byPath(a, b)).slice(0, 12),
      waits: rows.filter((row) => row.completedWaits || row.waitingNow)
        .sort((a, b) => wait(b) - wait(a) || b.completedWaits - a.completedWaits || b.waitingNow - a.waitingNow || byPath(a, b)).slice(0, 12),
    };
  });
  app.get('/api/v1/workspace/blocked-work', { preHandler: authenticate }, async (req: AuthedRequest) =>
    buildBlockedWork(storage, visibleRepos(req)));
  app.get('/api/v1/workspace/events', { preHandler: authenticate }, async (req: AuthedRequest, reply) =>
    streamEvents(req, reply, visibleRepos(req).map((repo) => workspace.eventsByRepo.get(repo)!), { workspaceId: id }, false));
  app.get('/api/v1/workspace/notifications', { preHandler: authenticate }, async (req: AuthedRequest, reply) => {
    if (!req.member) return forbidden(reply, 'Use your personal workspace key to see notifications');
    return buildWorkspaceNotices(storage, visibleRepos(req), workspace.membershipScope, req.member);
  });
  app.put('/api/v1/workspace/notification-preferences', { preHandler: authenticate }, async (req: AuthedRequest, reply) => {
    if (!req.member || req.reviewRepo) return forbidden(reply, 'Use your personal workspace key to change preferences');
    const body = z.object({ repo: RepoIdSchema, mode: z.enum(['instant', 'daily']) }).parse(req.body);
    if (!workspace.access(body.repo, req)) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Repository is not available' });
    storage.setHubState(workspace.membershipScope, noticePreferenceKey(req.member.id, body.repo), body.mode);
    return body;
  });
  app.get('/api/v1/workspace/checkout-setup', { preHandler: authenticate }, async (req: AuthedRequest) => {
    const members = storage.listMembers(workspace.membershipScope);
    return visibleRepos(req).flatMap((repo) => members.filter((member) => workspace.access(repo, { member }))
      .flatMap((member) => storage.listCheckoutSetups(repo, member.id).map((setup) => ({ repo, member: member.name, ...setup }))));
  });
  app.get('/api/v1/workspace/clients', { preHandler: authenticate }, async (req: AuthedRequest) => {
    const visible = visibleRepos(req);
    const members = storage.listMembers(workspace.membershipScope).filter((member) =>
      req.actorRole === 'admin' || visible.some((repo) => workspace.access(repo, { member })));
    const membersById = new Set(members.map((member) => member.id));
    const clients = visible.flatMap((repo) => storage.listHookObservations(repo).flatMap(({ memberKey, ...sample }) =>
      membersById.has(memberKey) || (!workspace.restricted && memberKey.startsWith('shared:')) ? [{ repo, ...sample }] : [],
    )).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    return { members: members.map((member) => member.name), clients };
  });
  app.get('/api/v1/workspace/subscriptions', { preHandler: authenticate }, async (req: AuthedRequest) =>
    storage.listContractSubscriptions().filter((item) => workspace.access(item.sourceRepo, req) && workspace.access(item.targetRepo, req)));
  app.get('/api/v1/workspace/access', { preHandler: [authenticate, requireAdmin] }, async () => {
    return storage.listMembers(membershipScope).flatMap((member) => repos.flatMap((repo) => {
      const role = RepoAccessRoleSchema.safeParse(storage.getHubState(membershipScope, repoGrantKey(member.id, repo)));
      return role.success ? [{ member: member.name, repo, role: role.data }] : [];
    }));
  });
  app.put('/api/v1/workspace/access', { preHandler: [authenticate, requireAdmin] }, async (req, reply) => {
    const body = z.object({ member: z.string().trim().min(1), repo: RepoIdSchema, role: RepoAccessRoleSchema.nullable() }).parse(req.body);
    const member = storage.listMembers(membershipScope).find((item) => item.name === body.member);
    if (!member || !repos.includes(body.repo)) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Member or repository not found' });
    storage.setHubState(membershipScope, repoGrantKey(member.id, body.repo), body.role ?? '');
    const reviewerKey = body.role === 'maintainer' ? `syn_rev_${member.id}.${randomBytes(24).toString('hex')}` : undefined;
    storage.setHubState(membershipScope, reviewerHashKey(member.id, body.repo), reviewerKey ? reviewHash(reviewerKey) : '');
    for (const stream of workspace.eventsByRepo.values()) stream.emit('event', { type: 'access.changed', data: { id: member.id } });
    return { ...body, reviewerKey };
  });
  app.put('/api/v1/workspace/github-repo', { preHandler: [authenticate, requireAdmin] }, async (req, reply) => {
    const body = z.object({ repo: RepoIdSchema, githubRepo: GitHubRepoSchema }).parse(req.body);
    if (!repos.includes(body.repo)) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Repository not found' });
    storage.setHubState(membershipScope, githubRepoKey(body.repo), body.githubRepo);
    return body;
  });
  app.post('/api/v1/workspace/subscriptions', { preHandler: [authenticate, requireAdmin] }, async (req, reply) => {
    const item = ContractSubscriptionSchema.parse(req.body);
    if (item.sourceRepo === item.targetRepo || !repos.includes(item.sourceRepo) || !repos.includes(item.targetRepo)) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Choose two different registered workspace repositories' });
    }
    storage.saveContractSubscription(item);
    return item;
  });
  app.delete('/api/v1/workspace/subscriptions', { preHandler: [authenticate, requireAdmin] }, async (req) => ({
    removed: storage.removeContractSubscription(ContractSubscriptionSchema.omit({ toRole: true }).parse(req.body)),
  }));
  app.post('/api/v1/workspace/invites', { preHandler: [authenticate, requireAdmin] }, async (req) => {
    const body = InviteBody.parse(req.body);
    return { ...storage.createInvite(workspace.membershipScope, body.name, body.ttlSeconds), name: body.name };
  });
  app.post('/api/v1/workspace/join', async (req) => {
    const { code } = JoinBody.parse(req.body);
    const { member, token } = storage.redeemInvite(workspace.membershipScope, code);
    return { workspaceId: id, name: options.name, member, token };
  });

  for (const projectId of repos) {
    const notify = options.notify;
    app.register(async (repo) => registerProject(repo, {
      ...options, projectId, notify: notify && ((message) => notify(`[${projectId}] ${message}`)),
    }, workspace), { prefix: `/repos/${projectId}` });
  }
  startPullRequestPolling({ app, storage, repos, interval: options.githubPollMs ?? 180_000, configuredRepo: workspace.githubRepo,
    read: workspace.readPullRequest, publish: (task) => workspace.eventsByRepo.get(task.projectId)?.emit('event', { type: 'handoff.updated', data: task }) });
  return app;
}

function registerProject(app: FastifyInstance, options: HubServerOptions, workspace?: WorkspaceRoutes): void {
  const { storage, projectId } = options;
  const membershipScope = workspace?.membershipScope ?? projectId;
  const privacy = new PrivacyGuard(options.privacyMode ?? 'metadata-only');
  const workflowProfile: WorkflowProfile = WorkflowProfileSchema.parse(
    options.workflowProfile ?? 'balanced',
  );
  const decisionEngine: DecisionEnginePort = options.decisionEngine ?? new CascadeDecisionEngine();
  const events = workspace?.eventsByRepo.get(projectId) ?? new EventEmitter();
  events.setMaxListeners(100);
  const notifyDependents = (handoffId: string) => {
    if (!workspace) return;
    for (const task of storage.listHandoffDependents(handoffId)) {
      if (task.status !== 'done' && storage.listHandoffDependencies(task.id).every((dependency) => dependency.status === 'done')) {
        workspace.eventsByRepo.get(task.projectId)?.emit('event', { type: 'handoff.ready', data: { id: task.id } });
      }
    }
  };

  // Tell people once per overlap, not on every re-claim.
  const announced = new Set<string>();
  events.on('event', (evt: { type: string; data: unknown }) => {
    if (!options.notify) return;
    if (evt.type === 'wip.conflict') {
      const { claim, conflicts } = evt.data as ClaimWipResult;
      for (const c of conflicts.filter((c) => c.memberId !== claim.memberId)) {
        const what = describeOverlap(c.file, c.symbols);
        const key = `${what}|${[c.memberId, claim.memberId].sort().join()}`;
        if (announced.has(key)) continue;
        announced.add(key);
        options.notify(`Synapse: ${claim.memberId} and ${c.memberId} are both editing ${what}`);
      }
    }
    if (evt.type === 'contract.proposed' || evt.type === 'decision.proposed') {
      const item = evt.data as { status: string; name?: string; title?: string; proposedBy: string };
      if (item.status === 'pending_approval') {
        options.notify(`Synapse: "${item.name ?? item.title}" from ${item.proposedBy} is waiting for review`);
      }
    }
  });

  // Claims can also end by timing out, which no request announces, so look regularly.
  const sweep = setInterval(() => {
    try {
      if (workspace) for (const offer of storage.sweepFileQueue(projectId)) events.emit('event', { type: 'queue.offered', data: { file: offer.file } });
      for (const freed of storage.sweepWaits(projectId, options.freeGraceMs ?? 60_000)) {
        events.emit('event', { type: 'file.free', data: freed });
        options.notify?.(describeFreed(freed));
      }
      if (options.notify && options.dailySummaryAt) {
        const summary = dueSummary(storage, projectId, options.dailySummaryAt);
        if (summary) options.notify(summary);
      }
    } catch (err) {
      app.log.error(err, 'The regular check failed');
    }
  }, options.sweepMs ?? 15_000);
  sweep.unref();

  app.addHook('onClose', async () => clearInterval(sweep));

  const buildAgentCard = (req: FastifyRequest) => {
    const host = req.headers.host ?? '127.0.0.1:4747';
    const proto = (req.headers['x-forwarded-proto'] as string | undefined) ?? 'http';
    const base = `${proto}://${host}`;
    return {
      name: `Synapse Hub (${projectId})`,
      description:
        'Deterministic Shared Context MCP + A2A Harness Hub for multi-agent software engineering teams.',
      url: `${base}${app.prefix}/a2a`,
      version: '0.1.0',
      protocolVersion: '0.3.0',
      preferredTransport: 'JSONRPC',
      defaultInputModes: ['text/plain', 'application/json'],
      defaultOutputModes: ['text/plain', 'application/json'],
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
      security: [{ bearerAuth: [] }],
      skills: [
        {
          id: 'wip-coordination',
          name: 'WIP Lease & Conflict Detection',
          description: 'Claim and release repository file leases with deterministic conflict detection.',
          tags: ['wip', 'conflicts', 'coordination'],
        },
        {
          id: 'handoff-routing',
          name: 'A2A Handoff & DoD Verification',
          description: 'Route tasks between agents with optimistic locking and Definition of Done gates.',
          tags: ['a2a', 'handoff', 'agile'],
        },
        {
          id: 'graph-impact',
          name: 'Deterministic Graph Blast Radius',
          description: 'Compute bounded 1-3 hop impact analysis across files, decisions, contracts, and lessons.',
          tags: ['graph', 'impact', 'memory'],
        },
        {
          id: 'hitl-governance',
          name: 'Human-in-the-Loop Contract & Decision Approval',
          description: 'Enforce admin-only human approval gates on breaking contracts and architectural decisions.',
          tags: ['hitl', 'governance', 'approvals'],
        },
      ],
    };
  };

  // Public health endpoint
  app.get('/health', async () => ({
    status: 'ok',
    projectId,
    workspaceId: workspace?.id,
    wipReservation: true,
    privacyMode: privacy.getMode(),
    workflowProfile,
    timestamp: new Date().toISOString(),
  }));

  // Public A2A Agent Card (both spec-current /.well-known/agent-card.json and legacy /.well-known/agent.json)
  app.get('/.well-known/agent-card.json', async (req) => buildAgentCard(req));
  app.get('/.well-known/agent.json', async (req) => buildAgentCard(req));

  const authenticateMember = workspace?.authenticate ?? authorize(options, membershipScope);
  const authenticate = async (req: AuthedRequest, reply: FastifyReply) => {
    await authenticateMember(req, reply);
    if (reply.sent || !workspace) return;
    req.repoRole = workspace.access(projectId, req);
    if (!req.repoRole) return forbidden(reply, 'Repository access is required');
    if (req.reviewRepo && !['GET', 'HEAD'].includes(req.method) && !req.url.split('?')[0]?.match(/\/api\/v1\/approvals\/[^/]+\/decide$/)) {
      return forbidden(reply, 'Use a member key for repository writes');
    }
    if (req.repoRole === 'guest' && req.method !== 'GET' && req.method !== 'HEAD') {
      return forbidden(reply, 'Guest access is read-only');
    }
  };

  // Public: the one-time invite code is the credential.
  if (!workspace) app.post('/api/v1/join', async (req) => {
    const { code } = JoinBody.parse(req.body);
    const { member, token } = storage.redeemInvite(projectId, code);
    events.emit('event', { type: 'member.joined', data: member });
    return { projectId, member, token, workflowProfile, privacyMode: privacy.getMode() };
  });

  // Standard A2A JSON-RPC 2.0 endpoint
  app.post('/a2a', { preHandler: authenticate }, async (req: AuthedRequest, reply) => {
    const parsed = JsonRpcRequestBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' },
      });
    }
    const { id = null, method, params } = parsed.data;

    if (method === 'message/send') {
      const p = A2AMessageSendParams.safeParse(params ?? {});
      if (!p.success) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params for message/send', data: z.flattenError(p.error) },
        };
      }
      const text = p.data.message.parts
        .map((part) => part.text ?? '')
        .filter(Boolean)
        .join('\n')
        .trim();
      const meta = p.data.metadata ?? {};
      const handoff = storage.createHandoff({
        projectId,
        storyRef: meta.storyRef,
        fromAgent: meta.fromAgent ?? 'external-a2a',
        fromMemberId: req.member?.name ?? meta.fromMemberId ?? 'external-a2a',
        toRole: meta.toRole ?? 'developer',
        toAgentId: meta.toAgentId,
        title: meta.title ?? (text.slice(0, 80) || 'A2A Task'),
        summary: privacy.sanitizeText(text || 'A2A message'),
        relatedFiles: meta.relatedFiles,
        idempotencyKey: p.data.message.messageId,
      });
      events.emit('event', { type: 'a2a.task.created', data: handoff });
      return { jsonrpc: '2.0', id, result: toA2ATask(handoff) };
    }

    if (method === 'tasks/get') {
      const p = A2ATasksGetParams.safeParse(params ?? {});
      if (!p.success) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params for tasks/get' },
        };
      }
      const handoff = storage.getHandoff(projectId, p.data.id);
      if (!handoff) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: `Task "${p.data.id}" not found` },
        };
      }
      return { jsonrpc: '2.0', id, result: toA2ATask(handoff) };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method "${method}" not found` },
    };
  });

  // Protected /api/v1 routes
  app.register(async (api) => {
    api.addHook('preHandler', authenticate);

    // ---- Sessions ----
    const ownsSession = (req: AuthedRequest, sessionId: string) => {
      const owner = storage.getSessionOwner(projectId, sessionId);
      return !req.member || !owner || owner === req.member.name;
    };

    api.post('/sessions/register', async (req: AuthedRequest, reply) => {
      const body = bindIdentity(req, RegisterSessionBody.parse(req.body));
      if (!ownsSession(req, body.sessionId)) return forbidden(reply, 'Session belongs to another member');
      const session = storage.registerSession({ ...body, projectId });
      events.emit('event', { type: 'session.registered', data: session });
      return session;
    });

    api.post('/sessions/:sessionId/claims/status', async (req: AuthedRequest, reply) => {
      const { sessionId } = z.object({ sessionId: z.string().min(1).max(128) }).parse(req.params);
      if (!ownsSession(req, sessionId)) return forbidden(reply, 'Session belongs to another member');
      const { ids } = z.object({ ids: z.array(z.string().min(1).max(128)).max(100) }).parse(req.body);
      return storage.listSessionClaims(projectId, sessionId, ids);
    });

    api.post('/sessions/:sessionId/heartbeat', async (req: AuthedRequest, reply) => {
      const { sessionId } = req.params as { sessionId: string };
      if (!ownsSession(req, sessionId)) return forbidden(reply, 'Session belongs to another member');
      const body = HeartbeatBody.parse(req.body ?? {});
      return storage.heartbeatSession(projectId, sessionId, body.lastSeenSeq, body.ttlSeconds);
    });

    // ---- Team ----
    api.get('/me', async (req: AuthedRequest) => ({
      projectId,
      workspaceId: workspace?.id,
      role: req.actorRole,
      personal: workspace ? Boolean(req.member && !req.reviewRepo) : undefined,
      memberId: workspace ? req.member?.id : undefined,
      repoRole: req.repoRole,
      canReviewContracts: workspace ? Boolean(req.reviewRepo) : undefined,
      name: req.member?.name ?? (req.actorRole === 'admin' ? 'admin' : 'shared agent'),
    }));

    api.get('/conflict-resolution', async (req) => {
      const file = normalizeRepoPath(z.object({ file: z.string() }).parse(req.query).file);
      if (!file) throw new z.ZodError([{ code: 'custom', path: ['file'], message: 'Expected a repository file path' }]);
      const holders = storage.listActiveWips(projectId).filter((claim) => claim.files.includes(file))
        .map((claim) => ({
          member: claim.memberId, agent: claim.agentId, branch: claim.branch,
          symbols: claim.symbols?.[file] ?? [], expiresAt: claim.expiresAt,
        }));
      const lastEnding = storage.lastFileEnding(projectId, file);
      const tasks = storage.listFileHandoffs(projectId, file);
      const branches = new Set([...holders.map((holder) => holder.branch), lastEnding?.branch]);
      const continuation = tasks.find((task) => task.checkpoint && task.status !== 'done'
        && (!task.checkpoint.branch || branches.has(task.checkpoint.branch)));
      const merged = tasks.filter((task) => task.workPullRequest?.state === 'merged'
        && branches.has(task.workPullRequest.headBranch)).map((task) => task.workPullRequest);
      return {
        holders, lastEnding, merged,
        continuation: continuation && { id: continuation.id, title: continuation.title, repo: projectId },
      };
    });

    api.get('/overview', async (req: AuthedRequest) => {
      const overview = buildOverview(storage, projectId, workflowProfile, membershipScope);
      if (workspace?.restricted && req.actorRole !== 'admin') {
        overview.members = overview.members.filter((member) => workspace.access(projectId, { member }));
      }
      return overview;
    });

    const checkoutReportKey = (memberId: string, checkoutId: string) => `checkout-hook:${memberId}:${checkoutId}`;
    if (workspace) api.post('/checkout-setup', async (req: AuthedRequest, reply) => {
      if (!req.member || req.reviewRepo || req.repoRole === 'guest') return forbidden(reply, 'Use your personal workspace key with write access');
      const { checkoutId, tools } = z.object({
        checkoutId: WorkspaceIdSchema, tools: z.array(HookObservationSchema.shape.client).min(1).max(6),
      }).parse(req.body);
      storage.recordCheckoutSetup(projectId, req.member.id, checkoutId, [...new Set(tools)]);
      const existing = storage.getHubState(projectId, checkoutReportKey(req.member.id, checkoutId));
      if (existing) {
        const report = JSON.parse(existing) as { client: string; lastSeenAt: string };
        storage.recordCheckoutFirstHook(projectId, req.member.id, checkoutId, report.client, report.lastSeenAt);
      }
      return { ok: true };
    });
    if (workspace) api.post('/hook-observations', async (req: AuthedRequest) => {
      const item = bindIdentity(req, HookObservationSchema.parse(req.body));
      storage.recordHookObservation(projectId, { ...item, memberKey: req.member?.id ?? `shared:${item.memberId}` });
      if (req.member && item.checkoutId && item.event === 'before') {
        storage.recordCheckoutFirstHook(projectId, req.member.id, item.checkoutId, item.client);
        storage.setHubState(projectId, checkoutReportKey(req.member.id, item.checkoutId), JSON.stringify({
          client: item.client, lastSeenAt: new Date().toISOString(),
        }));
      }
      return { ok: true };
    });
    if (workspace) api.get('/hook-observations/checkout/:id', async (req: AuthedRequest, reply) => {
      if (!req.member || req.reviewRepo) return forbidden(reply, 'Use a personal workspace key to check checkout activity');
      const { id } = z.object({ id: WorkspaceIdSchema }).parse(req.params);
      const report = storage.getHubState(projectId, checkoutReportKey(req.member.id, id));
      return { report: report ? JSON.parse(report) as { client: string; lastSeenAt: string } : null };
    });

    if (workspace) api.post('/pr-status', async (req: AuthedRequest): Promise<WorkspacePrStatus> => {
      const input = z.object({ sourcePr: PullRequestUrlSchema, files: z.array(z.string()).max(6000) }).parse(req.body);
      const files = new Set(normalizeRepoPaths(input.files));
      const claims = storage.listActiveWips(projectId).flatMap((claim) => claim.files.filter((file) => files.has(file))
        .map((file) => ({ file, member: claim.memberId, branch: claim.branch })));
      const approvals = storage.listPrContracts(projectId, input.sourcePr).filter((contract) => contract.status === 'pending_approval')
        .map((contract) => `${contract.name}@${contract.contractVersion}`);
      const handoffs = storage.listPrHandoffs(projectId, input.sourcePr).filter((task) => workspace.access(task.projectId, req))
        .map((task) => ({ repo: task.projectId, title: task.title, status: task.status, checklist: {
          verified: task.dodChecklist.filter((item) => item.verified).length,
          total: task.dodChecklist.length,
          next: task.dodChecklist.find((item) => !item.verified)?.item,
        } }));
      return { claims, approvals, handoffs };
    });

    api.post('/invites', { preHandler: requireAdmin }, async (req) => {
      const body = InviteBody.parse(req.body);
      return { ...storage.createInvite(membershipScope, body.name, body.ttlSeconds), name: body.name };
    });

    api.delete('/members/:id', { preHandler: requireAdmin }, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!storage.revokeMember(membershipScope, id)) {
        return reply.status(404).send({ error: 'NOT_FOUND', message: 'Member not found' });
      }
      const streams = workspace?.eventsByRepo.values() ?? [events];
      for (const stream of streams) stream.emit('event', { type: 'member.revoked', data: { id } });
      return { ok: true };
    });

    // ---- Insights ----
    api.post('/warnings', async (req) => {
      const WarningBody = z.object({
        memberId: z.string().min(1).max(128),
        file: z.string().min(1).max(500),
        holders: z.array(z.string().min(1).max(128)).min(1).max(20),
        symbols: z.array(z.string().min(1).max(200)).max(500).optional(),
      });
      const body = bindIdentity(req as AuthedRequest, WarningBody.parse(req.body));
      storage.recordWarning(projectId, body.memberId, body.file, body.holders);
      // Whoever was warned probably wants to know when the file is free. Editing it anyway cancels this.
      storage.addWait(projectId, body.memberId, body.file, body.symbols);
      events.emit('event', { type: 'guard.warned', data: body });
      return { ok: true };
    });

    // ---- Waiting for a file ----
    const WaitBody = z.object({
      memberId: z.string().min(1).max(128),
      file: z.string().min(1).max(500).transform(normalizeRepoPath),
    });

    /** Asks for a file: answers at once when it is free, otherwise remembers who to tell. */
    api.post('/waits', async (req: AuthedRequest) => {
      const { memberId, file } = bindIdentity(req, WaitBody.parse(req.body));
      const holders = storage.listHolders(projectId, memberId, file);
      if (holders.length === 0) storage.removeWait(projectId, memberId, file);
      else if (!storage.listWaits(projectId, memberId).some((w) => w.file === file && !w.notifiedAt)) {
        storage.addWait(projectId, memberId, file);
      }
      return {
        file,
        state: holders.length === 0 ? 'free' : 'waiting',
        holders: holders.map((w) => ({ memberId: w.memberId, branch: w.branch, intent: w.intent })),
      };
    });

    api.get('/waits', async (req: AuthedRequest) => {
      const { memberId } = bindIdentity(req, WaitBody.pick({ memberId: true }).parse(req.query));
      return storage.listWaits(projectId, memberId);
    });

    api.delete('/waits', async (req: AuthedRequest) => {
      const { memberId, file } = bindIdentity(req, WaitBody.parse(req.query));
      return { removed: storage.removeWait(projectId, memberId, file) };
    });

    api.get('/summary', async () => ({ text: buildSummary(storage, projectId) ?? 'Nothing happened in the last 24 hours.' }));

    api.get('/audit/export', { preHandler: requireAdmin }, async () => storage.exportAudit(projectId));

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

    api.get('/context/:kind/:id', async (req: AuthedRequest, reply) => {
      const { kind, id } = req.params as { kind: string; id: string };
      let item: unknown;
      if (kind === 'decision') item = storage.getDecision(projectId, id);
      else if (kind === 'contract') item = storage.getContract(projectId, id);
      else if (kind === 'handoff') {
        const task = storage.getHandoff(projectId, id);
        if (task) {
          const dependencies = workspace ? storage.listHandoffDependencies(task.id) : [];
          item = { ...task, githubRepo: workspace?.githubRepo(projectId),
            canWorkHere: workspace ? req.repoRole !== 'guest' && !req.reviewRepo : undefined,
            dependencies: workspace ? dependencies.filter((dependency) => workspace.access(dependency.projectId, req)) : undefined,
            waitingOnDependencies: workspace ? dependencies.some((dependency) => dependency.status !== 'done') : undefined };
        }
      }
      else if (kind === 'lesson') item = storage.getLesson(projectId, id);
      else return reply.status(400).send({ error: 'INVALID_KIND', message: `Unsupported kind "${kind}"` });

      if (!item) return reply.status(404).send({ error: 'NOT_FOUND', message: `${kind} "${id}" not found` });
      return item;
    });

    // ---- WIP Claims ----
    if (workspace) {
      const FileBody = z.object({ file: z.string().min(1).max(500).transform(normalizeRepoPath).pipe(z.string().min(1)) });
      api.post('/file-queue', async (req: AuthedRequest, reply) => {
        if (!req.member) return forbidden(reply, 'Use your personal workspace key to join the queue');
        const { file } = FileBody.parse(req.body);
        return storage.joinFileQueue(projectId, file, req.member.id);
      });
      api.delete('/file-queue', async (req: AuthedRequest, reply) => {
        if (!req.member) return forbidden(reply, 'Use your personal workspace key');
        const { file } = FileBody.parse(req.body);
        storage.leaveFileQueue(projectId, file, req.member.id);
        return { ok: true };
      });
      api.post('/file-release', async (req: AuthedRequest, reply) => {
        if (!req.member) return forbidden(reply, 'Use your personal workspace key to release your file');
        const { file } = FileBody.parse(req.body);
        const claims = storage.releaseOwnedFile(projectId, req.member.name, file);
        if (claims.length) events.emit('event', { type: 'wip.file-released', data: { file } });
        return { changed: claims.length };
      });
    }
    api.post('/wip/reserve', async (req: AuthedRequest, reply) => {
      const body = bindIdentity(req, ClaimWipBody.parse(req.body));
      if (!ownsSession(req, body.sessionId)) return forbidden(reply, 'Session belongs to another member');
      const result = storage.reserveWip({ ...body, projectId, intent: privacy.sanitizeText(body.intent), workflowProfile, queueMemberId: req.member?.id });
      if (result.claim && result.created) {
        events.emit('event', { type: 'wip.claimed', data: result.claim });
      }
      return result;
    });

    api.post('/wip', async (req: AuthedRequest, reply) => {
      const body = bindIdentity(req, ClaimWipBody.parse(req.body));
      if (!ownsSession(req, body.sessionId)) return forbidden(reply, 'Session belongs to another member');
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

    api.put('/wip/:id', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const body = UpdateWipBody.parse(req.body);
      const owner = storage.getWipOwner(projectId, id);
      if (req.member && owner && owner !== req.member.name) {
        return forbidden(reply, 'WIP claim belongs to another member');
      }
      const result = storage.updateWip({ ...body, projectId, claimId: id });
      if (result.conflicts.length > 0) {
        events.emit('event', { type: 'wip.conflict', data: result });
      } else {
        events.emit('event', { type: 'wip.updated', data: result.claim });
      }
      return result;
    });

    api.delete('/wip/:id', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const q = req.query as { actorId?: string; sessionId?: string; force?: string };
      const force = q.force === 'true' || q.force === '1';
      if (force && req.actorRole !== 'admin') {
        return reply.status(403).send({
          error: 'FORBIDDEN',
          message: 'Only admin token may force-release another session WIP claim',
        });
      }
      const owner = storage.getWipOwner(projectId, id);
      if (req.member && owner && owner !== req.member.name) {
        return forbidden(reply, 'WIP claim belongs to another member');
      }
      const released = storage.releaseWip({
        projectId,
        claimId: id,
        actorId: req.member?.name ?? q.actorId ?? 'unknown',
        sessionId: q.sessionId,
        force,
      });
      events.emit('event', { type: 'wip.released', data: released });
      return released;
    });

    // ---- Decisions ----
    api.post('/decisions', async (req) => {
      const body = bindIdentity(req as AuthedRequest, ProposeDecisionBody.parse(req.body));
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

    // ---- Contracts (with 4-layer Decision Cascade risk gating) ----
    api.post('/contracts', async (req) => {
      const body = bindIdentity(req as AuthedRequest, ProposeContractBody.parse(req.body));
      const sanitizedSchema = privacy.sanitizeStructured(body.schema);
      const existingActive = storage
        .getPulse(projectId)
        .activeContracts.find((c) => c.name === body.name);

      const riskEval = await decisionEngine.decide({
        actionKind: 'contract_risk',
        question: `Is contract "${body.name}@${body.contractVersion}" breaking or high-risk?`,
        context: {
          breaking: Boolean(body.breaking),
          schema: sanitizedSchema,
          previousSchema: existingActive?.schema,
        },
        choices: ['low_risk', 'medium_risk', 'high_risk'],
      });

      // Even if an agent sets breaking=false, escalate to breaking/HITL if the decision cascade flags risk
      const effectiveBreaking = Boolean(body.breaking) || riskEval.escalateToHuman;
      const subscribed = effectiveBreaking && workspace && storage.listContractSubscriptions().some((item) =>
        item.sourceRepo === projectId && item.contractName === body.name && workspace.eventsByRepo.has(item.targetRepo));

      const record = storage.proposeContract({
        ...body,
        breaking: effectiveBreaking,
        projectId,
        schema: sanitizedSchema,
        workflowProfile: (subscribed || (workspace?.restricted && effectiveBreaking)) && workflowProfile === 'flow' ? 'balanced' : workflowProfile,
      });
      events.emit('event', { type: 'contract.proposed', data: { ...record, riskEval } });
      return record;
    });

    // ---- 4-Layer Decision Cascade Endpoint ----
    api.post('/decide', async (req) => {
      const DecideBody = z.object({
        actionKind: z.enum(['contract_risk', 'context_relevance', 'prompt_safety', 'dod_check']),
        question: z.string().min(1).max(500),
        context: z.record(z.string(), z.unknown()).default({}),
        choices: z.array(z.string().min(1)).min(1).max(16),
      });
      const body = DecideBody.parse(req.body);
      return decisionEngine.decide(body);
    });

    // ---- Handoffs ----
    if (workspace) api.get('/handoffs/:id/checkpoints', async (req, reply) => {
      const { id } = req.params as { id: string };
      const { before, limit } = z.object({ before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
        limit: z.coerce.number().int().min(1).max(20).default(6) }).parse(req.query);
      if (!storage.getHandoff(projectId, id)) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Handoff not found' });
      const rows = storage.listHandoffCheckpointRevisions(projectId, id, limit + 1, before);
      const revisions = rows.slice(0, limit);
      return { revisions, nextBefore: rows.length > limit ? revisions.at(-1)?.revision : undefined };
    });
    if (workspace) api.put('/handoffs/:id/dependency', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const body = z.object({ expectedVersion: z.number().int().positive(), prerequisiteRepo: RepoIdSchema,
        prerequisiteId: z.string().min(1).max(100), remove: z.boolean().default(false) }).parse(req.body);
      const task = storage.getHandoff(projectId, id);
      if (!task) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Handoff not found' });
      if (req.actorRole !== 'admin' && (!req.member || task.assignee?.id !== req.member.id)) {
        return forbidden(reply, 'Only the assignee or an admin can change prerequisites');
      }
      if (!workspace.access(body.prerequisiteRepo, req)) return forbidden(reply, 'Access to the prerequisite repository is required');
      const updated = storage.setHandoffDependency({ ...body, projectId, handoffId: id, actorId: req.member?.name ?? 'admin' });
      events.emit('event', { type: 'handoff.updated', data: updated });
      return updated;
    });
    if (workspace) api.put('/handoffs/:id/pull-request', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const body = z.object({ url: PullRequestUrlSchema, expectedVersion: z.number().int().positive() }).parse(req.body);
      const task = storage.getHandoff(projectId, id);
      if (!task) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Handoff not found' });
      if (req.actorRole !== 'admin' && (!req.member || task.assignee?.id !== req.member.id)) return forbidden(reply, 'Only the assignee or an admin can link a pull request');
      if (body.expectedVersion !== task.version) return reply.code(409).send({ error: 'CONCURRENCY_CONFLICT', message: 'Handoff changed' });
      const repo = githubRepoFromPr(body.url);
      if (workspace.githubRepo(projectId) !== repo) return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'The pull request must belong to this repository’s configured GitHub repo' });
      const branch = task.workBranch ?? task.checkpoint?.branch;
      if (!branch) return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Record the working branch before linking a pull request' });
      const pullRequest = await workspace.readPullRequest(body.url);
      if (req.member && (!storage.listMembers(membershipScope).some((member) => member.id === req.member?.id) ||
        !['member', 'maintainer'].includes(workspace.access(projectId, req) ?? ''))) return forbidden(reply, 'Repository write access is required');
      if (workspace.githubRepo(projectId) !== repo || pullRequest.headBranch !== branch) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'The GitHub pull request must match the current repository and working branch' });
      }
      const updated = storage.setHandoffPullRequest(projectId, id, body.expectedVersion, pullRequest);
      events.emit('event', { type: 'handoff.updated', data: updated });
      return updated;
    });
    if (workspace) api.put('/handoffs/:id/checkpoint', async (req: AuthedRequest) => {
      const { id } = req.params as { id: string };
      const { expectedVersion, checkpoint } = z.object({ expectedVersion: z.number().int().positive(), checkpoint: HandoffCheckpointSchema }).parse(req.body);
      const record = storage.saveHandoffCheckpoint({ projectId, handoffId: id, expectedVersion, memberId: req.member?.id,
        actorName: req.member?.name ?? 'admin', admin: req.actorRole === 'admin', checkpoint: {
          ...checkpoint, nextStep: privacy.sanitizeText(checkpoint.nextStep), decisions: checkpoint.decisions.map((item) => privacy.sanitizeText(item)),
          tests: checkpoint.tests.map((test) => ({ ...test, name: privacy.sanitizeText(test.name) })),
        } });
      events.emit('event', { type: 'handoff.updated', data: record });
      return record;
    });
    api.post('/handoffs', async (req: AuthedRequest, reply) => {
      const { toRepo, toMember, ...body } = bindIdentity(req, CreateHandoffBody.parse(req.body));
      const target = toRepo ?? projectId;
      const targetEvents = target === projectId ? events : workspace?.eventsByRepo.get(target);
      if (!targetEvents) return reply.status(404).send({ error: 'NOT_FOUND', message: 'Repository is not in this workspace' });
      if (workspace && !['member', 'maintainer'].includes(workspace.access(target, req) ?? '')) {
        return forbidden(reply, 'Write access to the destination repository is required');
      }
      if (body.sessionId && !ownsSession(req, body.sessionId)) return forbidden(reply, 'Session belongs to another member');
      const assignee = toMember && workspace ? storage.listMembers(membershipScope).find((member) => member.name === toMember) : undefined;
      if (toMember && (!assignee || !['member', 'maintainer'].includes(workspace?.access(target, { member: assignee }) ?? ''))) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Choose an active member with write access to the destination' });
      }
      const record = storage.createHandoff({
        ...body,
        projectId: target,
        assignee: assignee && { id: assignee.id, name: assignee.name },
        fromProjectId: target === projectId ? undefined : projectId,
        summary: privacy.sanitizeText(body.summary),
        snippet: privacy.sanitizeSnippet(body.snippet),
      });
      targetEvents.emit('event', { type: 'handoff.assigned', data: record });
      return record;
    });

    if (workspace) api.patch('/handoffs/:id/assignee', { preHandler: requireAdmin }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { memberId, expectedVersion } = z.object({ memberId: z.string().min(1).nullable(), expectedVersion: z.number().int().positive() }).parse(req.body);
      const assignee = memberId ? storage.listMembers(membershipScope).find((member) => member.id === memberId) : undefined;
      if (memberId && (!assignee || !['member', 'maintainer'].includes(workspace.access(projectId, { member: assignee }) ?? ''))) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Choose an active member with write access to this repository' });
      }
      const record = storage.assignHandoff({ projectId, handoffId: id, expectedVersion,
        assignee: assignee && { id: assignee.id, name: assignee.name } });
      events.emit('event', { type: 'handoff.assigned', data: record });
      return record;
    });

    if (workspace) api.patch('/handoffs/:id/work', async (req: AuthedRequest, reply) => {
      if (!req.member) return forbidden(reply, 'Use your personal workspace key to work on a handoff');
      const { id } = req.params as { id: string };
      const body = z.object({ expectedVersion: z.number().int().positive(), change: z.union([
        z.strictObject({ branch: z.string().trim().min(1).max(255).regex(/^[^\s]+$/) }),
        z.strictObject({ checks: z.array(z.boolean()) }),
      ]) }).parse(req.body);
      const record = storage.workOnHandoff({ ...body, projectId, handoffId: id, member: req.member });
      events.emit('event', { type: 'handoff.updated', data: record });
      return record;
    });

    api.patch('/handoffs/:id', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const body = UpdateHandoffBody.parse(req.body);
      const assignedTo = workspace && storage.getHandoff(projectId, id)?.assignee?.id;
      if (assignedTo && req.actorRole !== 'admin' && req.member?.id !== assignedTo) {
        return forbidden(reply, 'This handoff is assigned to another member');
      }
      // Security: actorType is NEVER trusted from client body; it is derived strictly from token role.
      const actorType = req.actorRole === 'admin' ? 'human' : 'agent';
      const updated = storage.updateHandoff({
        ...body,
        actorId: req.member ? `${req.member.name}/${body.actorId.split('/').pop()}` : body.actorId,
        actorType,
        projectId,
        handoffId: id,
        workflowProfile,
      });
      events.emit('event', { type: 'handoff.updated', data: updated });
      if (updated.status === 'done') notifyDependents(updated.id);
      return updated;
    });

    // ---- Lessons ----
    api.post('/lessons', async (req) => {
      const body = bindIdentity(req as AuthedRequest, ShareLessonBody.parse(req.body));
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

    // ---- HITL Approvals (ADMIN ONLY for decisions) ----
    api.get('/approvals/pending', async () => storage.listPendingApprovals(projectId));

    api.post('/approvals/:id/decide', async (req: AuthedRequest, reply) => {
      const { id } = req.params as { id: string };
      const body = ApprovalDecideBody.parse(req.body);
      if (req.actorRole !== 'admin' && !(req.reviewRepo === projectId && body.targetKind === 'contract' && storage.getContract(projectId, id)?.breaking)) {
        return forbidden(reply, 'Only an admin or this repository’s maintainer can approve a breaking contract');
      }
      const input = {
        projectId,
        targetKind: body.targetKind,
        targetId: id,
        decision: body.decision,
        reviewer: req.member?.name ?? body.reviewer,
        reason: body.reason,
      };
      const { approval, handoffs } = workspace
        ? storage.decideWorkspaceApproval(input, [...workspace.eventsByRepo.keys()])
        : { approval: storage.decideApproval(input), handoffs: [] };
      for (const handoff of handoffs) workspace?.eventsByRepo.get(handoff.projectId)?.emit('event', { type: 'handoff.assigned', data: handoff });
      if (body.targetKind === 'handoff' && approval.status === 'done') notifyDependents(approval.id);
      events.emit('event', {
        type: 'approval.resolved',
        data: { targetKind: body.targetKind, id, decision: body.decision },
      });
      return approval;
    });

    // ---- Graph Blast Radius ----
    api.get('/graph/impact', async (req, reply) => {
      const q = req.query as {
        kind?: string;
        refId?: string;
        nodeId?: string;
        depth?: string;
        limit?: string;
        includeInactive?: string;
      };
      const depth = q.depth ? Number.parseInt(q.depth, 10) || 2 : 2;
      const limit = q.limit ? Number.parseInt(q.limit, 10) || 100 : 100;
      const includeInactive = q.includeInactive === 'true' || q.includeInactive === '1';

      let targetNodeId = q.nodeId;
      if (!targetNodeId && q.kind && q.refId) {
        const parsedKind = GraphNodeKindSchema.parse(q.kind);
        const node = storage.findGraphNodeByRef(projectId, parsedKind, q.refId);
        if (!node) {
          return { rootNodeId: `${q.kind}:${q.refId}`, maxDepth: depth, impacted: [], truncated: false };
        }
        targetNodeId = node.id;
      }
      if (!targetNodeId) {
        return reply.status(400).send({ error: 'VALIDATION_ERROR', message: 'Provide nodeId or (kind + refId)' });
      }
      return storage.getBlastRadius(projectId, targetNodeId, depth, { limit, includeInactive });
    });

    // ---- Audit Log ----
    api.get('/audit', async (req) => {
      const q = req.query as { sinceSeq?: string; limit?: string };
      const sinceSeq = q.sinceSeq ? Number.parseInt(q.sinceSeq, 10) || 0 : 0;
      const limit = q.limit ? Math.min(Number.parseInt(q.limit, 10) || 50, 200) : 50;
      return storage.listAuditEvents(projectId, sinceSeq, limit);
    });

    // ---- Convenience REST A2A Task Endpoints ----
    api.post('/a2a/tasks/send', async (req) => {
      const body = bindIdentity(req as AuthedRequest, A2ARestTaskSendBody.parse(req.body));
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
    api.get('/events', async (req: AuthedRequest, reply) => streamEvents(req, reply, [events], { projectId }, true));
  }, { prefix: '/api/v1' });

}
