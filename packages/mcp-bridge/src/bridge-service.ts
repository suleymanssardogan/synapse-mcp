import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AgentHandoff,
  ApiContract,
  BlastRadiusResult,
  ClaimWipResult,
  ContextSearchResult,
  DecisionRecord,
  DodItem,
  GraphNodeKind,
  GraphScope,
  HandoffStatus,
  HandoffCheckpoint,
  PrivacyGuard,
  PrivacyMode,
  PromptSanitizer,
  PulseData,
  SharedLesson,
  SynapseError,
  Verbosity,
  WipClaim,
  normalizeRepoPath,
  normalizeRepoPaths,
} from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { CircuitBreaker } from './harness/guardrails.js';
import { ContextBudgeter } from './harness/context-budgeter.js';
import { LocalSessionState, SessionStore } from './harness/session-store.js';
import { readGitSnapshot } from './git-context.js';
import { HubClient, isHubNetworkError } from './hub-client.js';

export interface BridgeServiceOptions {
  repoRoot: string;
  projectId: string;
  hubUrl: string;
  token: string;
  memberId: string;
  agentId: string;
  role: string;
  capabilities?: string[];
  privacyMode?: PrivacyMode;
  defaultSprintId?: string;
  sessionKey?: string;
  circuitBreakerMaxCalls?: number;
}

export class BridgeService {
  private readonly client: HubClient;
  private readonly sessionStore: SessionStore;
  private readonly localGraph: SqliteStorage;
  private readonly breaker: CircuitBreaker;
  private readonly privacy: PrivacyGuard;
  private readonly options: BridgeServiceOptions;

  constructor(options: BridgeServiceOptions) {
    this.options = options;
    this.client = new HubClient(options.hubUrl, options.token);
    this.sessionStore = new SessionStore(options.repoRoot, options.sessionKey ?? options.agentId);
    const localDbPath = path.join(options.repoRoot, '.synapse', 'local-graph.db');
    this.localGraph = new SqliteStorage(localDbPath);
    this.breaker = new CircuitBreaker({
      maxCallsPerWindow: options.circuitBreakerMaxCalls ?? 20,
      windowMs: 60_000,
    });
    this.privacy = new PrivacyGuard(options.privacyMode ?? 'metadata-only');
  }

  getSessionId(): string {
    return this.sessionStore.load().sessionId;
  }

  getLocalState(): LocalSessionState {
    return this.sessionStore.load();
  }

  mutateLocalState(mutator: (state: LocalSessionState) => void): LocalSessionState {
    const state = this.sessionStore.load();
    mutator(state);
    this.sessionStore.save(state);
    return state;
  }

  close(): void {
    this.sessionStore.release();
    this.localGraph.close();
  }

  private async flushOutbox(): Promise<{ flushedOutboxCount: number; deadLetteredCount: number }> {
    const state = this.sessionStore.load();
    if (state.outbox.length === 0) {
      return { flushedOutboxCount: 0, deadLetteredCount: 0 };
    }

    let flushedOutboxCount = 0;
    let deadLetteredCount = 0;
    const remaining = [];
    for (const item of state.outbox) {
      try {
        await this.client.request(item.method, item.endpoint, item.body);
        flushedOutboxCount += 1;
      } catch (err) {
        if (isHubNetworkError(err)) {
          // Transient connectivity error: keep in outbox for next reconnect
          remaining.push(item);
        } else if (err instanceof SynapseError && err.statusCode >= 400 && err.statusCode < 500) {
          // Permanent client/validation error (poison message): move to dead-letter queue
          state.deadLetter.push({ ...item, error: `${err.code}: ${err.message}` });
          deadLetteredCount += 1;
        } else {
          remaining.push(item);
        }
      }
    }
    state.outbox = remaining;
    this.sessionStore.save(state);
    return { flushedOutboxCount, deadLetteredCount };
  }

  async resumeSession(params: { verbosity?: Verbosity; maxTokens?: number } = {}): Promise<{
    sessionId: string;
    branchChangedWarning?: string;
    flushedOutboxCount: number;
    deadLetteredCount: number;
    degradedOffline: boolean;
    pulseText: string;
  }> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:resume_session`);
    const state = this.sessionStore.load();
    const git = readGitSnapshot(this.options.repoRoot);

    let branchChangedWarning: string | undefined;
    if (state.lastBranch && state.lastBranch !== git.branch && state.activeClaimIds.length > 0) {
      branchChangedWarning = `Git branch changed from "${state.lastBranch}" to "${git.branch}" while ${state.activeClaimIds.length} WIP claim(s) remain active. Consider releasing stale claims.`;
    }

    try {
      await this.client.request('POST', '/api/v1/sessions/register', {
        sessionId: state.sessionId,
        memberId: this.options.memberId,
        agentId: this.options.agentId,
        role: this.options.role,
        capabilities: this.options.capabilities ?? [],
      });
      const { flushedOutboxCount, deadLetteredCount } = await this.flushOutbox();
      const pulse = await this.client.request<PulseData>(
        'GET',
        `/api/v1/pulse?sinceSeq=${state.lastSeenSeq}`,
      );

      const refreshedState = this.sessionStore.load();
      refreshedState.lastSeenSeq = pulse.latestSeq;
      refreshedState.lastBranch = git.branch;
      refreshedState.cachedPulse = pulse;
      this.sessionStore.save(refreshedState);

      await this.client.request('POST', `/api/v1/sessions/${state.sessionId}/heartbeat`, {
        lastSeenSeq: pulse.latestSeq,
      });

      return {
        sessionId: state.sessionId,
        branchChangedWarning,
        flushedOutboxCount,
        deadLetteredCount,
        degradedOffline: false,
        pulseText: ContextBudgeter.formatPulse(pulse, params),
      };
    } catch (err) {
      // Never swallow auth (401/403) or validation (400) errors as "offline"!
      if (!isHubNetworkError(err)) {
        throw err;
      }
      const fallbackPulse: PulseData = state.cachedPulse ?? {
        latestSeq: state.lastSeenSeq,
        sinceSeq: state.lastSeenSeq,
        activeSessions: [],
        activeWips: [],
        pendingApprovals: [],
        openHandoffs: [],
        recentDecisions: [],
        activeContracts: [],
        deltaEvents: [],
      };
      return {
        sessionId: state.sessionId,
        branchChangedWarning,
        flushedOutboxCount: 0,
        deadLetteredCount: 0,
        degradedOffline: true,
        pulseText: ContextBudgeter.formatPulse(fallbackPulse, params),
      };
    }
  }

  async getSprintPulse(params: {
    sinceSeq?: number;
    sprintId?: string;
    verbosity?: Verbosity;
    maxTokens?: number;
  } = {}): Promise<string> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:get_sprint_pulse`);

    const sinceSeq = params.sinceSeq ?? state.lastSeenSeq;
    const query = new URLSearchParams({ sinceSeq: String(sinceSeq) });
    if (params.sprintId) query.set('sprintId', params.sprintId);

    try {
      const pulse = await this.client.request<PulseData>('GET', `/api/v1/pulse?${query.toString()}`);
      state.lastSeenSeq = Math.max(state.lastSeenSeq, pulse.latestSeq);
      state.cachedPulse = pulse;
      this.sessionStore.save(state);
      return ContextBudgeter.formatPulse(pulse, {
        verbosity: params.verbosity,
        maxTokens: params.maxTokens,
      });
    } catch (err) {
      if (!isHubNetworkError(err)) {
        throw err;
      }
      if (state.cachedPulse) {
        return `[OFFLINE_CACHE]\n${ContextBudgeter.formatPulse(state.cachedPulse, params)}`;
      }
      throw new Error('Hub unreachable and no cached pulse available');
    }
  }

  async getContextDetail(kind: 'decision' | 'contract' | 'handoff' | 'lesson', id: string): Promise<string> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:get_context_detail`);
    if (kind === 'lesson') {
      const localLesson = this.localGraph.getLesson(this.options.projectId, id);
      if (localLesson) {
        return PromptSanitizer.wrapUntrustedData(`local_${kind}_${id}`, localLesson, 6000);
      }
    }
    const detail = await this.client.request<unknown>('GET', `/api/v1/context/${kind}/${encodeURIComponent(id)}`);
    return PromptSanitizer.wrapUntrustedData(`team_${kind}_${id}`, detail, kind === 'handoff' ? 32_000 : 6000);
  }

  async claimWip(params: {
    files?: string[];
    intent: string;
    storyRef?: string;
    sprintId?: string;
    branch?: string;
    ttlSeconds?: number;
  }): Promise<ClaimWipResult> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:claim_wip`);

    const git = readGitSnapshot(this.options.repoRoot);
    const files = normalizeRepoPaths(
      params.files && params.files.length > 0 ? params.files : git.modifiedFiles,
    );
    const branch = params.branch ?? git.branch;

    const result = await this.client.request<ClaimWipResult>('POST', '/api/v1/wip', {
      sessionId: state.sessionId,
      memberId: this.options.memberId,
      agentId: this.options.agentId,
      sprintId: params.sprintId ?? this.options.defaultSprintId ?? 'sprint-1',
      storyRef: params.storyRef,
      branch,
      files,
      intent: this.privacy.sanitizeText(params.intent),
      ttlSeconds: params.ttlSeconds,
    });

    state.activeClaimIds = [...new Set([...state.activeClaimIds, result.claim.id])];
    state.lastBranch = branch;
    this.sessionStore.save(state);
    return result;
  }

  async releaseWip(claimId: string): Promise<WipClaim> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:release_wip`);

    const released = await this.client.request<WipClaim>(
      'DELETE',
      `/api/v1/wip/${claimId}?actorId=${encodeURIComponent(this.options.agentId)}&sessionId=${encodeURIComponent(state.sessionId)}`,
    );
    state.activeClaimIds = state.activeClaimIds.filter((id) => id !== claimId);
    this.sessionStore.save(state);
    return released;
  }

  /** Says whether a file is free. If not, the hub remembers to tell this person when it is. */
  async waitForFile(file: string): Promise<{ file: string; state: 'free' | 'waiting'; holders: unknown[] }> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:wait_for_file`);
    return this.client.request('POST', '/api/v1/waits', {
      memberId: this.options.memberId,
      file: normalizeRepoPath(file),
    });
  }

  async proposeDecision(params: {
    title: string;
    context: string;
    decision: string;
    consequences?: string;
    storyRef?: string;
    relatedFiles?: string[];
    tags?: string[];
    idempotencyKey?: string;
  }): Promise<DecisionRecord> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:propose_decision`);
    return this.client.request<DecisionRecord>('POST', '/api/v1/decisions', {
      ...params,
      sprintId: this.options.defaultSprintId ?? 'sprint-1',
      context: this.privacy.sanitizeText(params.context),
      decision: this.privacy.sanitizeText(params.decision),
      consequences: params.consequences ? this.privacy.sanitizeText(params.consequences) : undefined,
      relatedFiles: normalizeRepoPaths(params.relatedFiles ?? []),
      proposedBy: `${this.options.memberId}/${this.options.agentId}`,
      sessionId: state.sessionId,
    });
  }

  async proposeContract(params: {
    name: string;
    contractVersion: string;
    sourcePr?: string;
    kind: 'rest' | 'graphql' | 'rpc' | 'type' | 'event';
    breaking?: boolean;
    schema: string;
    storyRef?: string;
    relatedFiles?: string[];
    idempotencyKey?: string;
  }): Promise<ApiContract> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:propose_contract`);
    return this.client.request<ApiContract>('POST', '/api/v1/contracts', {
      ...params,
      sprintId: this.options.defaultSprintId ?? 'sprint-1',
      schema: this.privacy.sanitizeStructured(params.schema),
      relatedFiles: normalizeRepoPaths(params.relatedFiles ?? []),
      proposedBy: `${this.options.memberId}/${this.options.agentId}`,
      sessionId: state.sessionId,
    });
  }

  async sendAgentHandoff(params: {
    toRole: string;
    toRepo?: string;
    toMember?: string;
    sourcePr?: string;
    toAgentId?: string;
    title: string;
    summary: string;
    snippet?: string;
    storyRef?: string;
    relatedFiles?: string[];
    dodChecklist?: DodItem[];
    idempotencyKey?: string;
  }): Promise<AgentHandoff> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:send_agent_handoff`);
    return this.client.request<AgentHandoff>('POST', '/api/v1/handoffs', {
      ...params,
      sprintId: this.options.defaultSprintId ?? 'sprint-1',
      fromAgent: this.options.agentId,
      fromMemberId: this.options.memberId,
      sessionId: state.sessionId,
      summary: this.privacy.sanitizeText(params.summary),
      snippet: this.privacy.sanitizeSnippet(params.snippet),
      relatedFiles: normalizeRepoPaths(params.relatedFiles ?? []),
    });
  }

  async updateHandoff(params: {
    handoffId: string;
    expectedVersion: number;
    status: HandoffStatus;
    dodChecklist?: DodItem[];
    reason?: string;
  }): Promise<AgentHandoff> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:update_handoff`);
    return this.client.request<AgentHandoff>('PATCH', `/api/v1/handoffs/${params.handoffId}`, {
      expectedVersion: params.expectedVersion,
      status: params.status,
      dodChecklist: params.dodChecklist,
      actorId: this.options.agentId,
      sessionId: state.sessionId,
      reason: params.reason,
    });
  }

  async saveHandoffCheckpoint(handoffId: string, expectedVersion: number, checkpoint: Omit<HandoffCheckpoint, 'files'> & { files?: string[] }) {
    this.breaker.checkAndRecord(`${this.getSessionId()}:save_handoff_checkpoint`);
    const files = checkpoint.files ?? readGitSnapshot(this.options.repoRoot).modifiedFiles.slice(0, 40);
    const task = await this.client.request<AgentHandoff>('PUT', `/api/v1/handoffs/${encodeURIComponent(handoffId)}/checkpoint`, {
      expectedVersion, checkpoint: { ...checkpoint, files: normalizeRepoPaths(files) },
    });
    return { handoffId: task.id, version: task.version, savedAt: task.checkpoint?.savedAt };
  }

  async getHandoffHistory(handoffId: string, before?: number): Promise<string> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:get_handoff_history`);
    const query = new URLSearchParams({ limit: '1' });
    if (before !== undefined) query.set('before', String(before));
    const history = await this.client.request<unknown>('GET', `/api/v1/handoffs/${encodeURIComponent(handoffId)}/checkpoints?${query}`);
    return PromptSanitizer.wrapUntrustedData(`team_handoff_history_${handoffId}`, history, 32_000);
  }

  async shareLesson(params: {
    scope?: GraphScope;
    symptom: string;
    rootCause: string;
    resolution: string;
    snippet?: string;
    relatedFiles?: string[];
    tags?: string[];
    idempotencyKey?: string;
  }): Promise<{ queuedOffline: boolean; lesson?: SharedLesson; outboxId?: string }> {
    const state = this.sessionStore.load();
    this.breaker.checkAndRecord(`${state.sessionId}:share_lesson`);

    const scope: GraphScope = params.scope ?? 'team';
    // Always attach an idempotency key so offline outbox retries are deterministically deduplicated
    const idempotencyKey = params.idempotencyKey ?? `les_${randomUUID()}`;
    const payload = {
      authorId: `${this.options.memberId}/${this.options.agentId}`,
      sessionId: state.sessionId,
      symptom: this.privacy.sanitizeText(params.symptom),
      rootCause: this.privacy.sanitizeText(params.rootCause),
      resolution: this.privacy.sanitizeText(params.resolution),
      snippet: this.privacy.sanitizeSnippet(params.snippet),
      relatedFiles: normalizeRepoPaths(params.relatedFiles ?? []),
      tags: params.tags ?? [],
      idempotencyKey,
    };

    if (scope === 'local') {
      const lesson = this.localGraph.shareLesson({
        ...payload,
        projectId: this.options.projectId,
        scope: 'local',
      });
      return { queuedOffline: false, lesson };
    }

    try {
      const lesson = await this.client.request<SharedLesson>('POST', '/api/v1/lessons', payload);
      return { queuedOffline: false, lesson };
    } catch (err) {
      // Only queue into outbox on transient network failure; surface 4xx validation/auth errors immediately
      if (!isHubNetworkError(err)) {
        throw err;
      }
      const entry = this.sessionStore.enqueueOutbox({
        endpoint: '/api/v1/lessons',
        method: 'POST',
        body: payload,
      });
      return { queuedOffline: true, outboxId: entry.id };
    }
  }

  async queryContext(params: {
    query: string;
    scope?: 'local' | 'team' | 'both';
    verbosity?: Verbosity;
    maxTokens?: number;
    limit?: number;
  }): Promise<string> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:query_context`);
    const scope = params.scope ?? 'both';
    const limit = params.limit ?? 10;

    let teamResult: ContextSearchResult = { decisions: [], contracts: [], lessons: [], handoffs: [] };
    if (scope === 'team' || scope === 'both') {
      const qs = new URLSearchParams({ q: params.query, limit: String(limit) });
      teamResult = await this.client.request<ContextSearchResult>(
        'GET',
        `/api/v1/context/search?${qs.toString()}`,
      );
    }

    let localLessons: SharedLesson[] = [];
    if (scope === 'local' || scope === 'both') {
      localLessons = this.localGraph.queryContext(this.options.projectId, params.query, limit).lessons;
    }

    const merged: ContextSearchResult = {
      decisions: teamResult.decisions,
      contracts: teamResult.contracts,
      handoffs: teamResult.handoffs,
      lessons: [...localLessons, ...teamResult.lessons],
    };

    return ContextBudgeter.formatSearch(merged, {
      verbosity: params.verbosity,
      maxTokens: params.maxTokens,
    });
  }

  async queryImpact(params: {
    kind: GraphNodeKind;
    refId: string;
    depth?: number;
    scope?: 'local' | 'team' | 'both';
  }): Promise<{ team?: BlastRadiusResult; local?: BlastRadiusResult }> {
    this.breaker.checkAndRecord(`${this.getSessionId()}:query_impact`);
    const normalizedRef = params.kind === 'file' ? normalizeRepoPath(params.refId) : params.refId;
    const depth = params.depth ?? 2;
    const scope = params.scope ?? 'both';
    const output: { team?: BlastRadiusResult; local?: BlastRadiusResult } = {};

    if (scope === 'team' || scope === 'both') {
      const qs = new URLSearchParams({
        kind: params.kind,
        refId: normalizedRef,
        depth: String(depth),
      });
      output.team = await this.client.request<BlastRadiusResult>('GET', `/api/v1/graph/impact?${qs.toString()}`);
    }

    if (scope === 'local' || scope === 'both') {
      const localNode = this.localGraph.findGraphNodeByRef(
        this.options.projectId,
        params.kind,
        normalizedRef,
      );
      output.local = localNode
        ? this.localGraph.getBlastRadius(this.options.projectId, localNode.id, depth)
        : { rootNodeId: `${params.kind}:${normalizedRef}`, maxDepth: depth, impacted: [], truncated: false };
    }

    return output;
  }
}
