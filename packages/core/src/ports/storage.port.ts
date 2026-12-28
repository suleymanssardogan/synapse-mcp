import {
  AgentHandoff,
  AgentSession,
  ApiContract,
  AuditEvent,
  BlastRadiusOptions,
  BlastRadiusResult,
  ConflictInfo,
  ContractSubscription,
  DecisionRecord,
  DodItem,
  GraphEdge,
  GraphEdgeRelation,
  GraphNode,
  GraphNodeKind,
  GraphScope,
  HandoffStatus,
  HandoffCheckpoint,
  HandoffCheckpointRevision,
  HookObservation,
  LinkedPullRequest,
  PendingApprovalItem,
  RecordedHookObservation,
  SharedLesson,
  WipClaim,
  WorkflowProfile,
} from '../domain/entities.js';

export interface RegisterSessionInput {
  sessionId: string;
  projectId: string;
  memberId: string;
  agentId: string;
  role: string;
  capabilities?: string[];
  ttlSeconds?: number;
}

export interface ClaimWipInput {
  projectId: string;
  sessionId: string;
  memberId: string;
  agentId: string;
  sprintId?: string;
  storyRef?: string;
  branch: string;
  files: string[];
  symbols?: Record<string, string[]>;
  intent: string;
  ttlSeconds?: number;
  workflowProfile?: WorkflowProfile;
  queueMemberId?: string;
}

export interface UpdateWipInput {
  projectId: string;
  claimId: string;
  sessionId: string;
  files: string[];
  symbols?: Record<string, string[]>;
  renew?: boolean;
}

export interface ClaimWipResult {
  claim: WipClaim;
  conflicts: ConflictInfo[];
}

export type ReserveWipResult = (ClaimWipResult & {
  created: boolean;
  nearby: Array<Pick<WipClaim, 'memberId' | 'branch' | 'intent'> & { file: string }>;
}) | {
  claim: null;
  conflicts: Array<ConflictInfo & { expiresAt: string }>;
  queuedFiles?: string[];
};

export interface FileQueueEntry {
  file: string;
  position: number;
  offerUntil?: string;
}

export interface ReleaseWipInput {
  projectId: string;
  claimId: string;
  actorId: string;
  /** Session releasing the claim. Must own the claim unless `force` is set. */
  sessionId?: string;
  /** Admin override: release a claim owned by another session. */
  force?: boolean;
}

export interface ProposeDecisionInput {
  projectId: string;
  sprintId?: string;
  storyRef?: string;
  title: string;
  context: string;
  decision: string;
  consequences?: string;
  relatedFiles?: string[];
  tags?: string[];
  proposedBy: string;
  sessionId?: string;
  workflowProfile?: WorkflowProfile;
  idempotencyKey?: string;
}

export interface ProposeContractInput {
  projectId: string;
  sprintId?: string;
  storyRef?: string;
  name: string;
  contractVersion: string;
  sourcePr?: string;
  kind: 'rest' | 'graphql' | 'rpc' | 'type' | 'event';
  breaking?: boolean;
  schema: string;
  relatedFiles?: string[];
  proposedBy: string;
  sessionId?: string;
  workflowProfile?: WorkflowProfile;
  idempotencyKey?: string;
}

export interface CreateHandoffInput {
  projectId: string;
  fromProjectId?: string;
  fromContractId?: string;
  sourcePr?: string;
  sprintId?: string;
  storyRef?: string;
  fromAgent: string;
  fromMemberId: string;
  sessionId?: string;
  toRole: string;
  toAgentId?: string;
  assignee?: Pick<TeamMember, 'id' | 'name'>;
  title: string;
  summary: string;
  snippet?: string;
  relatedFiles?: string[];
  dodChecklist?: DodItem[];
  idempotencyKey?: string;
}

export interface UpdateHandoffInput {
  projectId: string;
  handoffId: string;
  expectedVersion: number;
  status: HandoffStatus;
  dodChecklist?: DodItem[];
  actorId: string;
  actorType: 'agent' | 'human';
  sessionId?: string;
  reason?: string;
  workflowProfile?: WorkflowProfile;
}

export interface ShareLessonInput {
  projectId: string;
  scope?: GraphScope;
  authorId: string;
  sessionId?: string;
  symptom: string;
  rootCause: string;
  resolution: string;
  snippet?: string;
  relatedFiles?: string[];
  tags?: string[];
  idempotencyKey?: string;
}

export interface ApprovalDecisionInput {
  projectId: string;
  targetKind: 'decision' | 'contract' | 'handoff';
  targetId: string;
  decision: 'approve' | 'reject';
  reviewer: string;
  reason?: string;
}

export interface PulseData {
  latestSeq: number;
  sinceSeq: number;
  activeSessions: AgentSession[];
  activeWips: WipClaim[];
  pendingApprovals: PendingApprovalItem[];
  openHandoffs: AgentHandoff[];
  recentDecisions: DecisionRecord[];
  activeContracts: ApiContract[];
  deltaEvents: AuditEvent[];
}

export interface ContextSearchResult {
  decisions: DecisionRecord[];
  contracts: ApiContract[];
  lessons: SharedLesson[];
  handoffs: AgentHandoff[];
}

export interface GraphPort {
  upsertGraphNode(node: Omit<GraphNode, 'id' | 'updatedAt'>): GraphNode;
  linkGraphNodes(
    projectId: string,
    fromId: string,
    toId: string,
    relation: GraphEdgeRelation,
  ): GraphEdge;
  getBlastRadius(
    projectId: string,
    nodeId: string,
    maxDepth?: number,
    options?: BlastRadiusOptions,
  ): BlastRadiusResult;
  findGraphNodeByRef(projectId: string, kind: GraphNodeKind, refId: string): GraphNode | undefined;
}

export interface TeamMember {
  id: string;
  name: string;
  createdAt: string;
}

export interface TeamPort {
  /** One-time invite code for a teammate. The plaintext code is returned only here. */
  createInvite(projectId: string, name: string, ttlSeconds?: number): { code: string; expiresAt: string };
  /** Consumes an invite and issues that member's personal agent token (returned only once). */
  redeemInvite(projectId: string, code: string): { member: TeamMember; token: string };
  findMemberByToken(projectId: string, token: string): TeamMember | undefined;
  listMembers(projectId: string): TeamMember[];
  revokeMember(projectId: string, memberId: string): boolean;
  getSessionOwner(projectId: string, sessionId: string): string | undefined;
  getWipOwner(projectId: string, claimId: string): string | undefined;
}

export interface TeamStats {
  /** Times the guard stopped an agent before it touched a teammate's file. */
  warnings: number;
  decided: number;
  averageWaitMinutes: number;
}

/** Someone who wants to know when a file is no longer held by a teammate. */
export interface FileWait {
  file: string;
  memberId: string;
  /** The functions they need. Missing means the whole file. */
  symbols?: string[];
  createdAt: string;
  /** Set once the file is free and the person has been told. */
  notifiedAt?: string;
}

export interface FreedFile {
  file: string;
  /** Everyone who was waiting for it. */
  waiting: string[];
  /** How the last claim ended. */
  last?: { memberId: string; branch: string; expired: boolean };
}

export interface WaitPort {
  /** Active claims by teammates that stand in the way of this file. */
  listHolders(projectId: string, memberId: string, file: string, symbols?: string[]): WipClaim[];
  addWait(projectId: string, memberId: string, file: string, symbols?: string[]): void;
  removeWait(projectId: string, memberId: string, file: string): boolean;
  listWaits(projectId: string, memberId?: string): FileWait[];
  /** Returns the files that have now been free for `graceMs`. Each wait is returned once. */
  sweepWaits(projectId: string, graceMs: number): FreedFile[];
}

/** What the team did in a period, without any code. */
export interface TeamActivity {
  members: Array<{ memberId: string; files: string[]; branches: string[] }>;
  warnings: number;
  approved: number;
  rejected: number;
  lessons: number;
}

export interface InsightPort {
  getActivity(projectId: string, sinceIso: string): TeamActivity;
  listWeeklyFileActivity(projectId: string, since: string, until: string): Array<{
    file: string; overlapWarnings: number; completedWaits: number; averageWaitSeconds: number | null;
    longestWaitSeconds: number | null; waitingNow: number; oldestCurrentWaitSeconds: number | null;
  }>;
  recentNoticeEvents(projectId: string, sinceIso: string): Array<Pick<AuditEvent, 'seq' | 'timestamp' | 'summary'>>;
  noticeDigest(projectId: string, sinceIso: string, untilIso: string): Array<{ action: string; count: number }>;
  /** Small values the hub must remember across restarts. */
  getHubState(projectId: string, key: string): string | undefined;
  setHubState(projectId: string, key: string, value: string): void;
  recordWarning(projectId: string, memberId: string, file: string, holders: string[]): void;
  getStats(projectId: string): TeamStats;
  exportAudit(projectId: string): AuditEvent[];
  backupTo(file: string): void;
}

export interface StoragePort extends GraphPort, TeamPort, InsightPort, WaitPort {
  /** Assigns this database to one workspace. Reopening it for that workspace is idempotent. */
  bindWorkspace(workspaceId: string): void;
  getWorkspaceId(): string | undefined;
  recordCheckoutSetup(projectId: string, memberId: string, checkoutId: string, tools: string[]): void;
  recordCheckoutFirstHook(projectId: string, memberId: string, checkoutId: string, client: string, observedAt?: string): void;
  listCheckoutSetups(projectId: string, memberId: string): Array<{
    checkoutId: string; tools: string[]; verifiedAt: string; firstClient?: string; firstHookAt?: string;
  }>;
  recordHookObservation(projectId: string, observation: HookObservation): void;
  listHookObservations(projectId: string): RecordedHookObservation[];
  registerSession(input: RegisterSessionInput): AgentSession;
  heartbeatSession(projectId: string, sessionId: string, lastSeenSeq?: number, ttlSeconds?: number): AgentSession;
  listActiveSessions(projectId: string): AgentSession[];

  claimWip(input: ClaimWipInput): ClaimWipResult;
  reserveWip(input: ClaimWipInput): ReserveWipResult;
  /** Replaces what an active claim covers and renews its lease, without ever releasing it. */
  updateWip(input: UpdateWipInput): ClaimWipResult;
  releaseWip(input: ReleaseWipInput): WipClaim;
  listSessionClaims(projectId: string, sessionId: string, ids: string[]): WipClaim[];
  lastFileEnding(projectId: string, file: string): {
    memberId: string; branch: string; reason: 'released' | 'expired'; at: string;
  } | undefined;
  listFileHandoffs(projectId: string, file: string): AgentHandoff[];
  listActiveWips(projectId: string, sprintId?: string): WipClaim[];
  joinFileQueue(projectId: string, file: string, memberId: string): FileQueueEntry;
  leaveFileQueue(projectId: string, file: string, memberId: string): void;
  listFileQueue(projectId: string, memberId: string): FileQueueEntry[];
  listAgedFileQueues(projectId: string, before: string): Array<{ file: string; waiting: number; since: string }>;
  sweepFileQueue(projectId: string): Array<{ memberId: string; file: string; offerUntil: string }>;
  releaseOwnedFile(projectId: string, memberName: string, file: string): WipClaim[];
  expireStaleWips(projectId?: string): number;

  proposeDecision(input: ProposeDecisionInput): DecisionRecord;
  getDecision(projectId: string, id: string): DecisionRecord | undefined;

  proposeContract(input: ProposeContractInput): ApiContract;
  getContract(projectId: string, id: string): ApiContract | undefined;
  listPrContracts(projectId: string, sourcePr: string): ApiContract[];
  listContractSubscriptions(): ContractSubscription[];
  saveContractSubscription(subscription: ContractSubscription): void;
  removeContractSubscription(subscription: Omit<ContractSubscription, 'toRole'>): boolean;

  createHandoff(input: CreateHandoffInput): AgentHandoff;
  assignHandoff(input: {
    projectId: string; handoffId: string; expectedVersion: number;
    assignee?: Pick<TeamMember, 'id' | 'name'>;
  }): AgentHandoff;
  workOnHandoff(input: {
    projectId: string; handoffId: string; expectedVersion: number;
    member: Pick<TeamMember, 'id' | 'name'>;
    change: { branch: string } | { checks: boolean[] };
  }): AgentHandoff;
  saveHandoffCheckpoint(input: { projectId: string; handoffId: string; expectedVersion: number;
    memberId?: string; actorName: string; admin: boolean; checkpoint: HandoffCheckpoint }): AgentHandoff;
  listHandoffCheckpointRevisions(projectId: string, handoffId: string, limit: number, before?: number): HandoffCheckpointRevision[];
  setHandoffPullRequest(projectId: string, handoffId: string, expectedVersion: number, pullRequest: LinkedPullRequest): AgentHandoff;
  listTrackedHandoffPullRequests(projectId: string): AgentHandoff[];
  listOpenHandoffs(projectId: string, limit?: number): AgentHandoff[];
  listHandoffDependencies(handoffId: string): Array<Pick<AgentHandoff, 'id' | 'projectId' | 'title' | 'status'>>;
  listHandoffDependents(handoffId: string): Array<Pick<AgentHandoff, 'id' | 'projectId' | 'title' | 'status'>>;
  setHandoffDependency(input: { projectId: string; handoffId: string; expectedVersion: number;
    prerequisiteRepo: string; prerequisiteId: string; remove: boolean; actorId: string }): AgentHandoff;
  listPrHandoffs(sourceRepo: string, sourcePr: string): AgentHandoff[];
  updateHandoff(input: UpdateHandoffInput): AgentHandoff;
  getHandoff(projectId: string, id: string): AgentHandoff | undefined;

  shareLesson(input: ShareLessonInput): SharedLesson;
  getLesson(projectId: string, id: string): SharedLesson | undefined;

  listPendingApprovals(projectId: string): PendingApprovalItem[];
  decideApproval(input: ApprovalDecisionInput): DecisionRecord | ApiContract | AgentHandoff;
  decideWorkspaceApproval(input: ApprovalDecisionInput, repos: readonly string[]): {
    approval: DecisionRecord | ApiContract | AgentHandoff;
    handoffs: AgentHandoff[];
  };

  getPulse(projectId: string, sinceSeq?: number, sprintId?: string): PulseData;
  queryContext(projectId: string, query: string, limit?: number): ContextSearchResult;
  listAuditEvents(projectId: string, sinceSeq?: number, limit?: number): AuditEvent[];
  close(): void;
}
