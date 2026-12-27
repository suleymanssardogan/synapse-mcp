import { z } from 'zod';

export const WorkflowProfileSchema = z.enum(['strict-agile', 'balanced', 'flow']);
export type WorkflowProfile = z.infer<typeof WorkflowProfileSchema>;

export const PrivacyModeSchema = z.enum(['metadata-only', 'full-context']);
export type PrivacyMode = z.infer<typeof PrivacyModeSchema>;

export const VerbositySchema = z.enum(['compact', 'normal', 'full']);
export type Verbosity = z.infer<typeof VerbositySchema>;

export const GovernanceStatusSchema = z.enum([
  'draft',
  'pending_approval',
  'active',
  'rejected',
  'superseded',
  'archived',
]);
export type GovernanceStatus = z.infer<typeof GovernanceStatusSchema>;

export const HandoffStatusSchema = z.enum([
  'open',
  'in_progress',
  'pending_approval',
  'done',
  'rejected',
]);
export type HandoffStatus = z.infer<typeof HandoffStatusSchema>;

export const WipStatusSchema = z.enum(['active', 'released', 'expired']);
export type WipStatus = z.infer<typeof WipStatusSchema>;

export const SessionStatusSchema = z.enum(['active', 'idle', 'closed']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const GraphScopeSchema = z.enum(['local', 'team']);
export type GraphScope = z.infer<typeof GraphScopeSchema>;

export const GraphNodeKindSchema = z.enum([
  'story',
  'decision',
  'contract',
  'file',
  'lesson',
  'handoff',
]);
export type GraphNodeKind = z.infer<typeof GraphNodeKindSchema>;

export const GraphEdgeRelationSchema = z.enum([
  'implements',
  'affects',
  'depends_on',
  'learned_from',
  'supersedes',
  'hands_off',
]);
export type GraphEdgeRelation = z.infer<typeof GraphEdgeRelationSchema>;

export const DecisionEngineConfigSchema = z.object({
  mode: z.enum(['rules', 'http']).default('rules'),
  /** Optional URL of an open-source System-1 decision server (Laya, Clef, ModernBERT, vLLM router, Jev). */
  endpoint: z.string().url().optional(),
  confidenceThreshold: z.number().min(0.5).max(0.99).default(0.85),
});
export type DecisionEngineConfig = z.infer<typeof DecisionEngineConfigSchema>;

export const WorkspaceIdSchema = z.uuid();
export const RepoIdSchema = z.string().max(64).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
export const RepoAccessRoleSchema = z.enum(['guest', 'member', 'maintainer']);
export type RepoAccessRole = z.infer<typeof RepoAccessRoleSchema>;
export const PullRequestUrlSchema = z.string().trim()
  .regex(/^https:\/\/github\.com\/[a-z0-9][a-z0-9-]*\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*$/i, 'Expected a GitHub pull request URL')
  .transform((url) => url.toLowerCase());
export const GitHubRepoSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/i).transform((repo) => repo.toLowerCase());
export const LinkedPullRequestSchema = z.object({
  url: PullRequestUrlSchema,
  state: z.enum(['open', 'closed', 'merged']),
  headBranch: z.string().min(1),
  headRepo: GitHubRepoSchema.optional(),
  checkedAt: z.iso.datetime(),
  mergedAt: z.iso.datetime().optional(),
});
export type LinkedPullRequest = z.infer<typeof LinkedPullRequestSchema>;
export const WorkspacePrStatusSchema = z.object({
  claims: z.array(z.object({ file: z.string(), member: z.string(), branch: z.string() })),
  approvals: z.array(z.string()),
  handoffs: z.array(z.object({
    repo: RepoIdSchema, title: z.string(), status: HandoffStatusSchema,
    checklist: z.object({ verified: z.number().int().nonnegative(), total: z.number().int().nonnegative(), next: z.string().optional() }).optional(),
  })),
});
export type WorkspacePrStatus = z.infer<typeof WorkspacePrStatusSchema>;
export const HookObservationSchema = z.object({
  client: z.enum(['claude', 'copilot', 'claude-compatible', 'cursor', 'codex', 'gemini', 'devin']),
  event: z.enum(['before', 'after', 'end']),
  strict: z.boolean(),
  memberId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  checkoutId: WorkspaceIdSchema.optional(),
});
export type HookObservation = z.infer<typeof HookObservationSchema> & { memberKey: string };
export type RecordedHookObservation = HookObservation & { lastSeenAt: string };
export const ContractSubscriptionSchema = z.object({
  sourceRepo: RepoIdSchema,
  contractName: z.string().trim().min(1).max(200),
  targetRepo: RepoIdSchema,
  toRole: z.string().trim().min(1).max(80).default('developer'),
});
export type ContractSubscription = z.infer<typeof ContractSubscriptionSchema>;
export const WorkspaceReposSchema = z.array(RepoIdSchema).min(1).max(50)
  .refine((repos) => new Set(repos).size === repos.length, 'Repository IDs must be unique');

// Committable project config. Contains NO secrets; tokens live in credentials outside the repo.
export const SynapseConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  projectId: z.string().min(1).max(128),
  workspaceId: WorkspaceIdSchema.optional(),
  hubUrl: z.string().url().default('http://127.0.0.1:4747'),
  privacyMode: PrivacyModeSchema.default('metadata-only'),
  workflowProfile: WorkflowProfileSchema.default('balanced'),
  defaultSprintId: z.string().min(1).max(64).default('sprint-1'),
  defaultWipTtlSeconds: z.number().int().min(60).max(86400).default(1800),
  decisionEngine: DecisionEngineConfigSchema.optional(),
});
export type SynapseConfig = z.infer<typeof SynapseConfigSchema>;

export const MIN_TOKEN_LENGTH = 16;

// Per-user secrets. agentToken is given to coding agents; adminToken is for humans only (HITL).
export const SynapseCredentialsSchema = z.object({
  agentToken: z.string().min(MIN_TOKEN_LENGTH),
  adminToken: z.string().min(MIN_TOKEN_LENGTH).optional(),
});
export type SynapseCredentials = z.infer<typeof SynapseCredentialsSchema>;

export type ActorRole = 'agent' | 'admin';

export const AgentSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  memberId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  role: z.string().min(1).max(64),
  capabilities: z.array(z.string().min(1).max(64)).default([]),
  lastSeenSeq: z.number().int().nonnegative().default(0),
  status: SessionStatusSchema.default('active'),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const WipClaimSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  memberId: z.string().min(1),
  agentId: z.string().min(1),
  sprintId: z.string().min(1).default('sprint-1'),
  storyRef: z.string().max(64).optional(),
  branch: z.string().min(1).max(128),
  files: z.array(z.string().min(1)).min(1),
  /** Functions touched per file. Files without an entry are claimed as a whole. */
  symbols: z.record(z.string(), z.array(z.string())).optional(),
  intent: z.string().min(1).max(500),
  status: WipStatusSchema,
  version: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type WipClaim = z.infer<typeof WipClaimSchema>;

export const ConflictInfoSchema = z.object({
  file: z.string(),
  /** The functions both sides touch, when both claims name them. */
  symbols: z.array(z.string()).optional(),
  conflictingClaimId: z.string(),
  memberId: z.string(),
  agentId: z.string(),
  sessionId: z.string(),
  branch: z.string(),
  intent: z.string(),
  storyRef: z.string().optional(),
});
export type ConflictInfo = z.infer<typeof ConflictInfoSchema>;

export const DecisionRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sprintId: z.string().min(1).default('sprint-1'),
  storyRef: z.string().max(64).optional(),
  title: z.string().min(1).max(200),
  context: z.string().min(1).max(2000),
  decision: z.string().min(1).max(2000),
  consequences: z.string().max(1000).optional(),
  relatedFiles: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  status: GovernanceStatusSchema,
  version: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  proposedBy: z.string(),
  approvedBy: z.string().optional(),
  rejectionReason: z.string().optional(),
  idempotencyKey: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

export const ApiContractSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sprintId: z.string().min(1).default('sprint-1'),
  storyRef: z.string().max(64).optional(),
  name: z.string().min(1).max(200),
  contractVersion: z.string().min(1).max(32),
  sourcePr: PullRequestUrlSchema.optional(),
  kind: z.enum(['rest', 'graphql', 'rpc', 'type', 'event']),
  breaking: z.boolean().default(false),
  schema: z.string().min(1).max(8000),
  relatedFiles: z.array(z.string()).default([]),
  status: GovernanceStatusSchema,
  version: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  proposedBy: z.string(),
  approvedBy: z.string().optional(),
  rejectionReason: z.string().optional(),
  idempotencyKey: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ApiContract = z.infer<typeof ApiContractSchema>;

export const DodItemSchema = z.object({
  item: z.string().min(1).max(200),
  verified: z.boolean().default(false),
});
export type DodItem = z.infer<typeof DodItemSchema>;

export const HandoffCheckpointSchema = z.object({
  decisions: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
  files: z.array(z.string().min(1).max(500)).max(40).default([]),
  tests: z.array(z.object({ name: z.string().trim().min(1).max(180), result: z.enum(['passed', 'failed', 'skipped']) })).max(16).default([]),
  nextStep: z.string().trim().min(1).max(600),
});
export type HandoffCheckpoint = z.infer<typeof HandoffCheckpointSchema>;
const HandoffCheckpointSnapshotSchema = HandoffCheckpointSchema.extend({
  savedBy: z.string(), savedAt: z.string(), branch: z.string().optional(),
});
export interface HandoffCheckpointRevision {
  revision: number;
  checkpoint: z.infer<typeof HandoffCheckpointSnapshotSchema>;
}

export const AgentHandoffSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  fromProjectId: RepoIdSchema.optional(),
  fromContractId: z.string().optional(),
  sourcePr: PullRequestUrlSchema.optional(),
  sprintId: z.string().min(1).default('sprint-1'),
  storyRef: z.string().max(64).optional(),
  fromAgent: z.string().min(1),
  fromMemberId: z.string().min(1),
  toRole: z.string().min(1),
  toAgentId: z.string().optional(),
  assignee: z.object({ id: z.string(), name: z.string() }).optional(),
  workBranch: z.string().optional(),
  checkpoint: HandoffCheckpointSnapshotSchema.optional(),
  workPullRequest: LinkedPullRequestSchema.optional(),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(2000),
  snippet: z.string().max(4000).optional(),
  relatedFiles: z.array(z.string()).default([]),
  dodChecklist: z.array(DodItemSchema).default([]),
  status: HandoffStatusSchema,
  version: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  approvedBy: z.string().optional(),
  rejectionReason: z.string().optional(),
  idempotencyKey: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentHandoff = z.infer<typeof AgentHandoffSchema>;

export const SharedLessonSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  scope: GraphScopeSchema.default('team'),
  authorId: z.string().min(1),
  symptom: z.string().min(1).max(1000),
  rootCause: z.string().min(1).max(1000),
  resolution: z.string().min(1).max(2000),
  snippet: z.string().max(4000).optional(),
  relatedFiles: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  seq: z.number().int().nonnegative(),
  idempotencyKey: z.string().optional(),
  createdAt: z.string(),
});
export type SharedLesson = z.infer<typeof SharedLessonSchema>;

export const AuditEventSchema = z.object({
  seq: z.number().int().positive(),
  eventId: z.string().min(1),
  projectId: z.string().min(1),
  actorType: z.enum(['agent', 'human', 'system']),
  actorId: z.string().min(1),
  sessionId: z.string().optional(),
  action: z.string().min(1),
  targetKind: z.string().min(1),
  targetId: z.string().min(1),
  payloadHash: z.string().min(1),
  summary: z.string().max(500),
  timestamp: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  scope: GraphScopeSchema,
  kind: GraphNodeKindSchema,
  refId: z.string().min(1),
  label: z.string().min(1).max(240),
  metadata: z.record(z.string(), z.unknown()).default({}),
  updatedAt: z.string(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  fromId: z.string().min(1),
  toId: z.string().min(1),
  relation: GraphEdgeRelationSchema,
  createdAt: z.string(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export interface BlastRadiusItem {
  node: GraphNode;
  depth: number;
  viaRelation: GraphEdgeRelation;
}

export interface BlastRadiusResult {
  rootNodeId: string;
  maxDepth: number;
  impacted: BlastRadiusItem[];
  truncated: boolean;
}

export interface BlastRadiusOptions {
  /** Include rejected / superseded / archived nodes (and traverse through them). Default false. */
  includeInactive?: boolean;
  /** Maximum number of impacted nodes returned. Default 100, max 500. */
  limit?: number;
}

export const INACTIVE_GRAPH_STATUSES = ['rejected', 'superseded', 'archived'] as const;

export interface PendingApprovalItem {
  kind: 'decision' | 'contract' | 'handoff';
  id: string;
  title: string;
  proposedBy: string;
  storyRef?: string;
  breaking?: boolean;
  createdAt: string;
  seq: number;
}
