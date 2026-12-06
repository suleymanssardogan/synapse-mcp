import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  AgentHandoff,
  AgentSession,
  ApiContract,
  ApprovalDecisionInput,
  AuditEvent,
  BlastRadiusItem,
  BlastRadiusResult,
  ClaimWipInput,
  ClaimWipResult,
  ConcurrencyConflictError,
  ConflictInfo,
  ContextSearchResult,
  CreateHandoffInput,
  DecisionRecord,
  DodItem,
  GraphEdge,
  GraphEdgeRelation,
  GraphNode,
  GraphNodeKind,
  GraphScope,
  HandoffStatus,
  NotFoundError,
  PendingApprovalItem,
  ProposeContractInput,
  ProposeDecisionInput,
  PulseData,
  RegisterSessionInput,
  ShareLessonInput,
  SharedLesson,
  StoragePort,
  UpdateHandoffInput,
  VerificationGateError,
  WipClaim,
  assertGovernanceTransition,
  assertHandoffTransition,
  getWorkflowPolicy,
  normalizeRepoPaths,
  resolveInitialGovernanceStatus,
} from '@synapse-mcp/core';
import { MIGRATION_001_INIT } from './migrations.js';

function nowIso(): string {
  return new Date().toISOString();
}

function addSecondsIso(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

type SqlRow = Record<string, unknown>;

export class SqliteStorage implements StoragePort {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = ':memory:') {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.runMigrations();
  }

  private runMigrations(): void {
    this.db.exec(MIGRATION_001_INIT);
    const existing = this.db
      .prepare('SELECT version FROM schema_migrations WHERE version = 1')
      .get() as SqlRow | undefined;
    if (!existing) {
      this.db
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)')
        .run(nowIso());
    }
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private appendAudit(params: {
    projectId: string;
    actorType: 'agent' | 'human' | 'system';
    actorId: string;
    sessionId?: string;
    action: string;
    targetKind: string;
    targetId: string;
    payload: unknown;
    summary: string;
  }): number {
    const eventId = `evt_${randomUUID().slice(0, 12)}`;
    const ts = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO audit_events
         (event_id, project_id, actor_type, actor_id, session_id, action, target_kind, target_id, payload_hash, summary, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        params.projectId,
        params.actorType,
        params.actorId,
        params.sessionId ?? null,
        params.action,
        params.targetKind,
        params.targetId,
        hashPayload(params.payload),
        params.summary.slice(0, 500),
        ts,
      );
    return Number(res.lastInsertRowid);
  }

  private lookupIdempotency(projectId: string, entityKind: string, key?: string): string | undefined {
    if (!key) return undefined;
    const row = this.db
      .prepare(
        'SELECT target_id FROM idempotency_keys WHERE project_id = ? AND entity_kind = ? AND idem_key = ?',
      )
      .get(projectId, entityKind, key) as SqlRow | undefined;
    return row ? String(row.target_id) : undefined;
  }

  private saveIdempotency(projectId: string, entityKind: string, key: string | undefined, targetId: string): void {
    if (!key) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency_keys (project_id, entity_kind, idem_key, target_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projectId, entityKind, key, targetId, nowIso());
  }

  // ---- Sessions ----

  registerSession(input: RegisterSessionInput): AgentSession {
    const ttl = input.ttlSeconds ?? 1800;
    const updatedAt = nowIso();
    const expiresAt = addSecondsIso(ttl);
    return this.withTransaction(() => {
      const existing = this.db
        .prepare('SELECT last_seen_seq FROM sessions WHERE project_id = ? AND session_id = ?')
        .get(input.projectId, input.sessionId) as SqlRow | undefined;
      const lastSeenSeq = existing ? Number(existing.last_seen_seq) : 0;

      this.db
        .prepare(
          `INSERT INTO sessions (session_id, project_id, member_id, agent_id, role, capabilities_json, last_seen_seq, status, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
           ON CONFLICT(project_id, session_id) DO UPDATE SET
             member_id = excluded.member_id,
             agent_id = excluded.agent_id,
             role = excluded.role,
             capabilities_json = excluded.capabilities_json,
             status = 'active',
             updated_at = excluded.updated_at,
             expires_at = excluded.expires_at`,
        )
        .run(
          input.sessionId,
          input.projectId,
          input.memberId,
          input.agentId,
          input.role,
          JSON.stringify(input.capabilities ?? []),
          lastSeenSeq,
          updatedAt,
          expiresAt,
        );

      return {
        sessionId: input.sessionId,
        projectId: input.projectId,
        memberId: input.memberId,
        agentId: input.agentId,
        role: input.role,
        capabilities: input.capabilities ?? [],
        lastSeenSeq,
        status: 'active',
        updatedAt,
        expiresAt,
      };
    });
  }

  heartbeatSession(
    projectId: string,
    sessionId: string,
    lastSeenSeq?: number,
    ttlSeconds = 1800,
  ): AgentSession {
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM sessions WHERE project_id = ? AND session_id = ?')
        .get(projectId, sessionId) as SqlRow | undefined;
      if (!row) {
        throw new NotFoundError('session', sessionId);
      }
      const updatedAt = nowIso();
      const expiresAt = addSecondsIso(ttlSeconds);
      const nextSeq = lastSeenSeq !== undefined ? Math.max(Number(row.last_seen_seq), lastSeenSeq) : Number(row.last_seen_seq);

      this.db
        .prepare(
          `UPDATE sessions SET last_seen_seq = ?, status = 'active', updated_at = ?, expires_at = ?
           WHERE project_id = ? AND session_id = ?`,
        )
        .run(nextSeq, updatedAt, expiresAt, projectId, sessionId);

      // Refresh active WIP leases owned by this session
      this.db
        .prepare(
          `UPDATE wip_claims SET expires_at = ?, updated_at = ?
           WHERE project_id = ? AND session_id = ? AND status = 'active'`,
        )
        .run(expiresAt, updatedAt, projectId, sessionId);

      return this.mapSession({ ...row, last_seen_seq: nextSeq, status: 'active', updated_at: updatedAt, expires_at: expiresAt });
    });
  }

  listActiveSessions(projectId: string): AgentSession[] {
    const now = nowIso();
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE project_id = ? AND status = 'active' AND expires_at > ? ORDER BY updated_at DESC`,
      )
      .all(projectId, now) as SqlRow[];
    return rows.map((r) => this.mapSession(r));
  }

  // ---- WIP Claims & Conflicts ----

  expireStaleWips(projectId?: string): number {
    const now = nowIso();
    const res = projectId
      ? this.db
          .prepare(`UPDATE wip_claims SET status = 'expired', updated_at = ? WHERE project_id = ? AND status = 'active' AND expires_at <= ?`)
          .run(now, projectId, now)
      : this.db
          .prepare(`UPDATE wip_claims SET status = 'expired', updated_at = ? WHERE status = 'active' AND expires_at <= ?`)
          .run(now, now);
    return Number(res.changes);
  }

  claimWip(input: ClaimWipInput): ClaimWipResult {
    const profile = input.workflowProfile ?? 'balanced';
    const policy = getWorkflowPolicy(profile);
    if (policy.requireStoryRefOnWip && !input.storyRef) {
      throw new VerificationGateError(
        `Workflow profile "${profile}" requires storyRef on WIP claims`,
      );
    }

    const normalizedFiles = normalizeRepoPaths(input.files);
    if (normalizedFiles.length === 0) {
      throw new VerificationGateError('WIP claim must include at least one valid repository file path');
    }

    return this.withTransaction(() => {
      this.expireStaleWips(input.projectId);
      const activeWips = this.listActiveWips(input.projectId);

      const conflicts: ConflictInfo[] = [];
      const fileSet = new Set(normalizedFiles);
      for (const other of activeWips) {
        // Conflicts occur across DIFFERENT sessions (even for the same human member running 2 agents)
        if (other.sessionId === input.sessionId) continue;
        for (const f of other.files) {
          if (fileSet.has(f)) {
            conflicts.push({
              file: f,
              conflictingClaimId: other.id,
              memberId: other.memberId,
              agentId: other.agentId,
              sessionId: other.sessionId,
              branch: other.branch,
              intent: other.intent,
              storyRef: other.storyRef,
            });
          }
        }
      }

      const id = `wip_${randomUUID().slice(0, 10)}`;
      const updatedAt = nowIso();
      const expiresAt = addSecondsIso(input.ttlSeconds ?? 1800);
      const sprintId = input.sprintId ?? 'sprint-1';

      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: input.agentId,
        sessionId: input.sessionId,
        action: 'wip.claimed',
        targetKind: 'wip',
        targetId: id,
        payload: { files: normalizedFiles, branch: input.branch, conflicts: conflicts.length },
        summary: `${input.memberId}/${input.agentId} claimed ${normalizedFiles.length} file(s) on ${input.branch}`,
      });

      this.db
        .prepare(
          `INSERT INTO wip_claims
           (id, project_id, session_id, member_id, agent_id, sprint_id, story_ref, branch, files_json, intent, status, version, seq, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.sessionId,
          input.memberId,
          input.agentId,
          sprintId,
          input.storyRef ?? null,
          input.branch,
          JSON.stringify(normalizedFiles),
          input.intent,
          seq,
          updatedAt,
          expiresAt,
        );

      // Link story -> files in Graph Brain
      if (input.storyRef) {
        const storyNode = this.upsertGraphNodeInternal({
          id: `node_story_${input.storyRef}`,
          projectId: input.projectId,
          scope: 'team',
          kind: 'story',
          refId: input.storyRef,
          label: `Story ${input.storyRef}`,
          metadata: { sprintId },
        });
        for (const f of normalizedFiles) {
          const fileNode = this.upsertFileNodeInternal(input.projectId, f);
          this.linkGraphNodesInternal(input.projectId, storyNode.id, fileNode.id, 'affects');
        }
      }

      const claim: WipClaim = {
        id,
        projectId: input.projectId,
        sessionId: input.sessionId,
        memberId: input.memberId,
        agentId: input.agentId,
        sprintId,
        storyRef: input.storyRef,
        branch: input.branch,
        files: normalizedFiles,
        intent: input.intent,
        status: 'active',
        version: 1,
        seq,
        updatedAt,
        expiresAt,
      };
      return { claim, conflicts };
    });
  }

  releaseWip(projectId: string, claimId: string, actorId: string, sessionId?: string): WipClaim {
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM wip_claims WHERE project_id = ? AND id = ?')
        .get(projectId, claimId) as SqlRow | undefined;
      if (!row) {
        throw new NotFoundError('wip', claimId);
      }
      const updatedAt = nowIso();
      const nextVersion = Number(row.version) + 1;
      const seq = this.appendAudit({
        projectId,
        actorType: 'agent',
        actorId,
        sessionId,
        action: 'wip.released',
        targetKind: 'wip',
        targetId: claimId,
        payload: { claimId },
        summary: `${actorId} released WIP ${claimId}`,
      });
      this.db
        .prepare(
          `UPDATE wip_claims SET status = 'released', version = ?, seq = ?, updated_at = ?
           WHERE project_id = ? AND id = ?`,
        )
        .run(nextVersion, seq, updatedAt, projectId, claimId);
      return this.mapWip({ ...row, status: 'released', version: nextVersion, seq, updated_at: updatedAt });
    });
  }

  listActiveWips(projectId: string, sprintId?: string): WipClaim[] {
    const now = nowIso();
    const rows = sprintId
      ? (this.db
          .prepare(
            `SELECT * FROM wip_claims WHERE project_id = ? AND sprint_id = ? AND status = 'active' AND expires_at > ? ORDER BY seq DESC`,
          )
          .all(projectId, sprintId, now) as SqlRow[])
      : (this.db
          .prepare(
            `SELECT * FROM wip_claims WHERE project_id = ? AND status = 'active' AND expires_at > ? ORDER BY seq DESC`,
          )
          .all(projectId, now) as SqlRow[]);
    return rows.map((r) => this.mapWip(r));
  }

  // ---- Decisions ----

  proposeDecision(input: ProposeDecisionInput): DecisionRecord {
    return this.withTransaction(() => {
      const existingId = this.lookupIdempotency(input.projectId, 'decision', input.idempotencyKey);
      if (existingId) {
        const existing = this.getDecision(input.projectId, existingId);
        if (existing) return existing;
      }

      const id = `dec_${randomUUID().slice(0, 10)}`;
      const status = resolveInitialGovernanceStatus(input.workflowProfile ?? 'balanced', 'decision');
      const now = nowIso();
      const sprintId = input.sprintId ?? 'sprint-1';
      const relatedFiles = normalizeRepoPaths(input.relatedFiles ?? []);
      const tags = input.tags ?? [];

      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: input.proposedBy,
        sessionId: input.sessionId,
        action: status === 'pending_approval' ? 'decision.proposed' : 'decision.activated',
        targetKind: 'decision',
        targetId: id,
        payload: { title: input.title, status },
        summary: `Decision "${input.title}" (${status})`,
      });

      this.db
        .prepare(
          `INSERT INTO decisions
           (id, project_id, sprint_id, story_ref, title, context, decision, consequences, related_files_json, tags_json, status, version, seq, proposed_by, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          sprintId,
          input.storyRef ?? null,
          input.title,
          input.context,
          input.decision,
          input.consequences ?? null,
          JSON.stringify(relatedFiles),
          JSON.stringify(tags),
          status,
          seq,
          input.proposedBy,
          input.idempotencyKey ?? null,
          now,
          now,
        );

      this.saveIdempotency(input.projectId, 'decision', input.idempotencyKey, id);

      // Update Graph Brain
      const decNode = this.upsertGraphNodeInternal({
        id: `node_decision_${id}`,
        projectId: input.projectId,
        scope: 'team',
        kind: 'decision',
        refId: id,
        label: input.title,
        metadata: { status, sprintId },
      });
      if (input.storyRef) {
        const storyNode = this.upsertGraphNodeInternal({
          id: `node_story_${input.storyRef}`,
          projectId: input.projectId,
          scope: 'team',
          kind: 'story',
          refId: input.storyRef,
          label: `Story ${input.storyRef}`,
          metadata: { sprintId },
        });
        this.linkGraphNodesInternal(input.projectId, decNode.id, storyNode.id, 'implements');
      }
      for (const f of relatedFiles) {
        const fileNode = this.upsertFileNodeInternal(input.projectId, f);
        this.linkGraphNodesInternal(input.projectId, decNode.id, fileNode.id, 'affects');
      }

      return {
        id,
        projectId: input.projectId,
        sprintId,
        storyRef: input.storyRef,
        title: input.title,
        context: input.context,
        decision: input.decision,
        consequences: input.consequences,
        relatedFiles,
        tags,
        status,
        version: 1,
        seq,
        proposedBy: input.proposedBy,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  getDecision(projectId: string, id: string): DecisionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM decisions WHERE project_id = ? AND id = ?')
      .get(projectId, id) as SqlRow | undefined;
    return row ? this.mapDecision(row) : undefined;
  }

  // ---- Contracts ----

  proposeContract(input: ProposeContractInput): ApiContract {
    return this.withTransaction(() => {
      const existingId = this.lookupIdempotency(input.projectId, 'contract', input.idempotencyKey);
      if (existingId) {
        const existing = this.getContract(input.projectId, existingId);
        if (existing) return existing;
      }

      const id = `ctr_${randomUUID().slice(0, 10)}`;
      const breaking = Boolean(input.breaking);
      const status = resolveInitialGovernanceStatus(
        input.workflowProfile ?? 'balanced',
        'contract',
        breaking,
      );
      const now = nowIso();
      const sprintId = input.sprintId ?? 'sprint-1';
      const relatedFiles = normalizeRepoPaths(input.relatedFiles ?? []);

      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: input.proposedBy,
        sessionId: input.sessionId,
        action: status === 'pending_approval' ? 'contract.proposed' : 'contract.activated',
        targetKind: 'contract',
        targetId: id,
        payload: { name: input.name, version: input.contractVersion, breaking, status },
        summary: `Contract "${input.name}@${input.contractVersion}" (${status}${breaking ? ', BREAKING' : ''})`,
      });

      this.db
        .prepare(
          `INSERT INTO contracts
           (id, project_id, sprint_id, story_ref, name, contract_version, kind, breaking, schema_text, related_files_json, status, version, seq, proposed_by, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          sprintId,
          input.storyRef ?? null,
          input.name,
          input.contractVersion,
          input.kind,
          breaking ? 1 : 0,
          input.schema,
          JSON.stringify(relatedFiles),
          status,
          seq,
          input.proposedBy,
          input.idempotencyKey ?? null,
          now,
          now,
        );

      this.saveIdempotency(input.projectId, 'contract', input.idempotencyKey, id);

      const ctrNode = this.upsertGraphNodeInternal({
        id: `node_contract_${id}`,
        projectId: input.projectId,
        scope: 'team',
        kind: 'contract',
        refId: id,
        label: `${input.name}@${input.contractVersion}`,
        metadata: { kind: input.kind, breaking, status },
      });
      if (input.storyRef) {
        const storyNode = this.upsertGraphNodeInternal({
          id: `node_story_${input.storyRef}`,
          projectId: input.projectId,
          scope: 'team',
          kind: 'story',
          refId: input.storyRef,
          label: `Story ${input.storyRef}`,
          metadata: { sprintId },
        });
        this.linkGraphNodesInternal(input.projectId, ctrNode.id, storyNode.id, 'implements');
      }
      for (const f of relatedFiles) {
        const fileNode = this.upsertFileNodeInternal(input.projectId, f);
        this.linkGraphNodesInternal(input.projectId, ctrNode.id, fileNode.id, 'affects');
      }

      return {
        id,
        projectId: input.projectId,
        sprintId,
        storyRef: input.storyRef,
        name: input.name,
        contractVersion: input.contractVersion,
        kind: input.kind,
        breaking,
        schema: input.schema,
        relatedFiles,
        status,
        version: 1,
        seq,
        proposedBy: input.proposedBy,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  getContract(projectId: string, id: string): ApiContract | undefined {
    const row = this.db
      .prepare('SELECT * FROM contracts WHERE project_id = ? AND id = ?')
      .get(projectId, id) as SqlRow | undefined;
    return row ? this.mapContract(row) : undefined;
  }

  // ---- A2A Handoffs ----

  createHandoff(input: CreateHandoffInput): AgentHandoff {
    return this.withTransaction(() => {
      const existingId = this.lookupIdempotency(input.projectId, 'handoff', input.idempotencyKey);
      if (existingId) {
        const existing = this.getHandoff(input.projectId, existingId);
        if (existing) return existing;
      }

      const id = `hof_${randomUUID().slice(0, 10)}`;
      const now = nowIso();
      const sprintId = input.sprintId ?? 'sprint-1';
      const relatedFiles = normalizeRepoPaths(input.relatedFiles ?? []);
      const dodChecklist = input.dodChecklist ?? [];

      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: input.fromAgent,
        sessionId: input.sessionId,
        action: 'handoff.created',
        targetKind: 'handoff',
        targetId: id,
        payload: { toRole: input.toRole, toAgentId: input.toAgentId, title: input.title },
        summary: `Handoff "${input.title}" from ${input.fromAgent} -> ${input.toAgentId ?? input.toRole}`,
      });

      this.db
        .prepare(
          `INSERT INTO handoffs
           (id, project_id, sprint_id, story_ref, from_agent, from_member_id, to_role, to_agent_id, title, summary, snippet, related_files_json, dod_checklist_json, status, version, seq, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          sprintId,
          input.storyRef ?? null,
          input.fromAgent,
          input.fromMemberId,
          input.toRole,
          input.toAgentId ?? null,
          input.title,
          input.summary,
          input.snippet ?? null,
          JSON.stringify(relatedFiles),
          JSON.stringify(dodChecklist),
          seq,
          input.idempotencyKey ?? null,
          now,
          now,
        );

      this.saveIdempotency(input.projectId, 'handoff', input.idempotencyKey, id);

      const hofNode = this.upsertGraphNodeInternal({
        id: `node_handoff_${id}`,
        projectId: input.projectId,
        scope: 'team',
        kind: 'handoff',
        refId: id,
        label: input.title,
        metadata: { toRole: input.toRole, toAgentId: input.toAgentId, status: 'open' },
      });
      for (const f of relatedFiles) {
        const fileNode = this.upsertFileNodeInternal(input.projectId, f);
        this.linkGraphNodesInternal(input.projectId, hofNode.id, fileNode.id, 'hands_off');
      }

      return {
        id,
        projectId: input.projectId,
        sprintId,
        storyRef: input.storyRef,
        fromAgent: input.fromAgent,
        fromMemberId: input.fromMemberId,
        toRole: input.toRole,
        toAgentId: input.toAgentId,
        title: input.title,
        summary: input.summary,
        snippet: input.snippet,
        relatedFiles,
        dodChecklist,
        status: 'open',
        version: 1,
        seq,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  updateHandoff(input: UpdateHandoffInput): AgentHandoff {
    return this.withTransaction(() => {
      const current = this.getHandoff(input.projectId, input.handoffId);
      if (!current) {
        throw new NotFoundError('handoff', input.handoffId);
      }
      if (current.version !== input.expectedVersion) {
        throw new ConcurrencyConflictError('handoff', input.handoffId, input.expectedVersion);
      }

      const policy = getWorkflowPolicy(input.workflowProfile ?? 'balanced');
      const nextDod = input.dodChecklist ?? current.dodChecklist;
      let targetStatus: HandoffStatus = input.status;
      if (targetStatus === 'done' && input.actorType === 'agent' && policy.requireApprovalForHandoffDone) {
        targetStatus = 'pending_approval';
      }

      assertHandoffTransition(
        current.status,
        targetStatus,
        nextDod,
        policy.requireDodVerifiedForHandoffDone,
      );

      const now = nowIso();
      const nextVersion = current.version + 1;
      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: input.actorType,
        actorId: input.actorId,
        sessionId: input.sessionId,
        action: `handoff.${targetStatus}`,
        targetKind: 'handoff',
        targetId: input.handoffId,
        payload: { from: current.status, to: targetStatus, reason: input.reason },
        summary: `Handoff "${current.title}" transitioned ${current.status} -> ${targetStatus}`,
      });

      const res = this.db
        .prepare(
          `UPDATE handoffs
           SET status = ?, dod_checklist_json = ?, version = ?, seq = ?, updated_at = ?,
               approved_by = CASE WHEN ? = 'human' AND ? = 'done' THEN ? ELSE approved_by END,
               rejection_reason = CASE WHEN ? = 'rejected' THEN ? ELSE rejection_reason END
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(
          targetStatus,
          JSON.stringify(nextDod),
          nextVersion,
          seq,
          now,
          input.actorType,
          targetStatus,
          input.actorId,
          targetStatus,
          input.reason ?? null,
          input.projectId,
          input.handoffId,
          input.expectedVersion,
        );

      if (Number(res.changes) === 0) {
        throw new ConcurrencyConflictError('handoff', input.handoffId, input.expectedVersion);
      }

      return {
        ...current,
        status: targetStatus,
        dodChecklist: nextDod,
        version: nextVersion,
        seq,
        updatedAt: now,
        approvedBy: input.actorType === 'human' && targetStatus === 'done' ? input.actorId : current.approvedBy,
        rejectionReason: targetStatus === 'rejected' ? input.reason : current.rejectionReason,
      };
    });
  }

  getHandoff(projectId: string, id: string): AgentHandoff | undefined {
    const row = this.db
      .prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?')
      .get(projectId, id) as SqlRow | undefined;
    return row ? this.mapHandoff(row) : undefined;
  }

  // ---- Shared Lessons ----

  shareLesson(input: ShareLessonInput): SharedLesson {
    return this.withTransaction(() => {
      const existingId = this.lookupIdempotency(input.projectId, 'lesson', input.idempotencyKey);
      if (existingId) {
        const existing = this.getLesson(input.projectId, existingId);
        if (existing) return existing;
      }

      const id = `les_${randomUUID().slice(0, 10)}`;
      const now = nowIso();
      const scope: GraphScope = input.scope ?? 'team';
      const relatedFiles = normalizeRepoPaths(input.relatedFiles ?? []);
      const tags = input.tags ?? [];

      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: input.authorId,
        sessionId: input.sessionId,
        action: 'lesson.shared',
        targetKind: 'lesson',
        targetId: id,
        payload: { symptom: input.symptom, scope },
        summary: `Lesson shared (${scope}): ${input.symptom.slice(0, 120)}`,
      });

      this.db
        .prepare(
          `INSERT INTO lessons
           (id, project_id, scope, author_id, symptom, root_cause, resolution, snippet, related_files_json, tags_json, seq, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          scope,
          input.authorId,
          input.symptom,
          input.rootCause,
          input.resolution,
          input.snippet ?? null,
          JSON.stringify(relatedFiles),
          JSON.stringify(tags),
          seq,
          input.idempotencyKey ?? null,
          now,
        );

      this.saveIdempotency(input.projectId, 'lesson', input.idempotencyKey, id);

      const lesNode = this.upsertGraphNodeInternal({
        id: `node_lesson_${id}`,
        projectId: input.projectId,
        scope,
        kind: 'lesson',
        refId: id,
        label: input.symptom.slice(0, 120),
        metadata: { tags },
      });
      for (const f of relatedFiles) {
        const fileNode = this.upsertFileNodeInternal(input.projectId, f, scope);
        this.linkGraphNodesInternal(input.projectId, lesNode.id, fileNode.id, 'learned_from');
      }

      return {
        id,
        projectId: input.projectId,
        scope,
        authorId: input.authorId,
        symptom: input.symptom,
        rootCause: input.rootCause,
        resolution: input.resolution,
        snippet: input.snippet,
        relatedFiles,
        tags,
        seq,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
      };
    });
  }

  getLesson(projectId: string, id: string): SharedLesson | undefined {
    const row = this.db
      .prepare('SELECT * FROM lessons WHERE project_id = ? AND id = ?')
      .get(projectId, id) as SqlRow | undefined;
    return row ? this.mapLesson(row) : undefined;
  }

  // ---- HITL Approvals ----

  listPendingApprovals(projectId: string): PendingApprovalItem[] {
    const items: PendingApprovalItem[] = [];

    const decRows = this.db
      .prepare(`SELECT id, title, proposed_by, story_ref, created_at, seq FROM decisions WHERE project_id = ? AND status = 'pending_approval'`)
      .all(projectId) as SqlRow[];
    for (const r of decRows) {
      items.push({
        kind: 'decision',
        id: String(r.id),
        title: String(r.title),
        proposedBy: String(r.proposed_by),
        storyRef: r.story_ref ? String(r.story_ref) : undefined,
        createdAt: String(r.created_at),
        seq: Number(r.seq),
      });
    }

    const ctrRows = this.db
      .prepare(`SELECT id, name, contract_version, breaking, proposed_by, story_ref, created_at, seq FROM contracts WHERE project_id = ? AND status = 'pending_approval'`)
      .all(projectId) as SqlRow[];
    for (const r of ctrRows) {
      items.push({
        kind: 'contract',
        id: String(r.id),
        title: `${String(r.name)}@${String(r.contract_version)}`,
        proposedBy: String(r.proposed_by),
        storyRef: r.story_ref ? String(r.story_ref) : undefined,
        breaking: Boolean(r.breaking),
        createdAt: String(r.created_at),
        seq: Number(r.seq),
      });
    }

    const hofRows = this.db
      .prepare(`SELECT id, title, from_agent, story_ref, created_at, seq FROM handoffs WHERE project_id = ? AND status = 'pending_approval'`)
      .all(projectId) as SqlRow[];
    for (const r of hofRows) {
      items.push({
        kind: 'handoff',
        id: String(r.id),
        title: String(r.title),
        proposedBy: String(r.from_agent),
        storyRef: r.story_ref ? String(r.story_ref) : undefined,
        createdAt: String(r.created_at),
        seq: Number(r.seq),
      });
    }

    return items.sort((a, b) => a.seq - b.seq);
  }

  decideApproval(input: ApprovalDecisionInput): DecisionRecord | ApiContract | AgentHandoff {
    return this.withTransaction(() => {
      const now = nowIso();
      if (input.targetKind === 'decision') {
        const current = this.getDecision(input.projectId, input.targetId);
        if (!current) throw new NotFoundError('decision', input.targetId);
        const nextStatus = input.decision === 'approve' ? 'active' : 'rejected';
        assertGovernanceTransition('decision', current.status, nextStatus);
        const nextVersion = current.version + 1;
        const seq = this.appendAudit({
          projectId: input.projectId,
          actorType: 'human',
          actorId: input.reviewer,
          action: `approval.${input.decision}`,
          targetKind: 'decision',
          targetId: current.id,
          payload: { decision: input.decision, reason: input.reason },
          summary: `Human ${input.reviewer} ${input.decision}d decision "${current.title}"`,
        });
        this.db
          .prepare(
            `UPDATE decisions SET status = ?, version = ?, seq = ?, approved_by = ?, rejection_reason = ?, updated_at = ?
             WHERE project_id = ? AND id = ? AND version = ?`,
          )
          .run(
            nextStatus,
            nextVersion,
            seq,
            input.decision === 'approve' ? input.reviewer : null,
            input.decision === 'reject' ? (input.reason ?? 'Rejected by reviewer') : null,
            now,
            input.projectId,
            current.id,
            current.version,
          );
        return this.getDecision(input.projectId, current.id)!;
      }

      if (input.targetKind === 'contract') {
        const current = this.getContract(input.projectId, input.targetId);
        if (!current) throw new NotFoundError('contract', input.targetId);
        const nextStatus = input.decision === 'approve' ? 'active' : 'rejected';
        assertGovernanceTransition('contract', current.status, nextStatus);
        const nextVersion = current.version + 1;
        const seq = this.appendAudit({
          projectId: input.projectId,
          actorType: 'human',
          actorId: input.reviewer,
          action: `approval.${input.decision}`,
          targetKind: 'contract',
          targetId: current.id,
          payload: { decision: input.decision, reason: input.reason },
          summary: `Human ${input.reviewer} ${input.decision}d contract "${current.name}@${current.contractVersion}"`,
        });
        // Supersede older active versions of the same contract name when approved
        if (nextStatus === 'active') {
          this.db
            .prepare(
              `UPDATE contracts SET status = 'superseded', updated_at = ?
               WHERE project_id = ? AND name = ? AND id != ? AND status = 'active'`,
            )
            .run(now, input.projectId, current.name, current.id);
        }
        this.db
          .prepare(
            `UPDATE contracts SET status = ?, version = ?, seq = ?, approved_by = ?, rejection_reason = ?, updated_at = ?
             WHERE project_id = ? AND id = ? AND version = ?`,
          )
          .run(
            nextStatus,
            nextVersion,
            seq,
            input.decision === 'approve' ? input.reviewer : null,
            input.decision === 'reject' ? (input.reason ?? 'Rejected by reviewer') : null,
            now,
            input.projectId,
            current.id,
            current.version,
          );
        return this.getContract(input.projectId, current.id)!;
      }

      // handoff
      const current = this.getHandoff(input.projectId, input.targetId);
      if (!current) throw new NotFoundError('handoff', input.targetId);
      const nextStatus: HandoffStatus = input.decision === 'approve' ? 'done' : 'rejected';
      assertHandoffTransition(current.status, nextStatus, current.dodChecklist, false);
      const nextVersion = current.version + 1;
      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'human',
        actorId: input.reviewer,
        action: `approval.${input.decision}`,
        targetKind: 'handoff',
        targetId: current.id,
        payload: { decision: input.decision, reason: input.reason },
        summary: `Human ${input.reviewer} ${input.decision}d handoff "${current.title}"`,
      });
      this.db
        .prepare(
          `UPDATE handoffs SET status = ?, version = ?, seq = ?, approved_by = ?, rejection_reason = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(
          nextStatus,
          nextVersion,
          seq,
          input.decision === 'approve' ? input.reviewer : null,
          input.decision === 'reject' ? (input.reason ?? 'Rejected by reviewer') : null,
          now,
          input.projectId,
          current.id,
          current.version,
        );
      return this.getHandoff(input.projectId, current.id)!;
    });
  }

  // ---- Pulse, Search & Audit ----

  getPulse(projectId: string, sinceSeq = 0, sprintId?: string): PulseData {
    this.expireStaleWips(projectId);
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit_events WHERE project_id = ?')
      .get(projectId) as SqlRow;
    const latestSeq = Number(maxRow.max_seq ?? 0);

    const activeSessions = this.listActiveSessions(projectId);
    const activeWips = this.listActiveWips(projectId, sprintId);
    const pendingApprovals = this.listPendingApprovals(projectId);

    const handoffRows = this.db
      .prepare(
        `SELECT * FROM handoffs WHERE project_id = ? AND status IN ('open', 'in_progress', 'pending_approval') ORDER BY seq DESC LIMIT 20`,
      )
      .all(projectId) as SqlRow[];
    const openHandoffs = handoffRows.map((r) => this.mapHandoff(r));

    const decRows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE project_id = ? AND status = 'active' ORDER BY seq DESC LIMIT 15`,
      )
      .all(projectId) as SqlRow[];
    const recentDecisions = decRows.map((r) => this.mapDecision(r));

    const ctrRows = this.db
      .prepare(
        `SELECT * FROM contracts WHERE project_id = ? AND status = 'active' ORDER BY seq DESC LIMIT 15`,
      )
      .all(projectId) as SqlRow[];
    const activeContracts = ctrRows.map((r) => this.mapContract(r));

    const deltaEvents = this.listAuditEvents(projectId, sinceSeq, 50);

    return {
      latestSeq,
      sinceSeq,
      activeSessions,
      activeWips,
      pendingApprovals,
      openHandoffs,
      recentDecisions,
      activeContracts,
      deltaEvents,
    };
  }

  queryContext(projectId: string, query: string, limit = 10): ContextSearchResult {
    const like = `%${query.trim()}%`;
    const decisions = (
      this.db
        .prepare(
          `SELECT * FROM decisions WHERE project_id = ? AND status IN ('active', 'pending_approval')
           AND (title LIKE ? OR context LIKE ? OR decision LIKE ? OR tags_json LIKE ?)
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapDecision(r));

    const contracts = (
      this.db
        .prepare(
          `SELECT * FROM contracts WHERE project_id = ? AND status IN ('active', 'pending_approval')
           AND (name LIKE ? OR schema_text LIKE ?)
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, limit) as SqlRow[]
    ).map((r) => this.mapContract(r));

    const lessons = (
      this.db
        .prepare(
          `SELECT * FROM lessons WHERE project_id = ?
           AND (symptom LIKE ? OR root_cause LIKE ? OR resolution LIKE ? OR tags_json LIKE ?)
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapLesson(r));

    const handoffs = (
      this.db
        .prepare(
          `SELECT * FROM handoffs WHERE project_id = ?
           AND (title LIKE ? OR summary LIKE ? OR to_role LIKE ?)
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapHandoff(r));

    return { decisions, contracts, lessons, handoffs };
  }

  listAuditEvents(projectId: string, sinceSeq = 0, limit = 50): AuditEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_events WHERE project_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(projectId, sinceSeq, limit) as SqlRow[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      eventId: String(r.event_id),
      projectId: String(r.project_id),
      actorType: String(r.actor_type) as AuditEvent['actorType'],
      actorId: String(r.actor_id),
      sessionId: r.session_id ? String(r.session_id) : undefined,
      action: String(r.action),
      targetKind: String(r.target_kind),
      targetId: String(r.target_id),
      payloadHash: String(r.payload_hash),
      summary: String(r.summary),
      timestamp: String(r.timestamp),
    }));
  }

  // ---- Property Graph Brain ----

  private upsertFileNodeInternal(projectId: string, filePath: string, scope: GraphScope = 'team'): GraphNode {
    const id = `node_file_${createHash('sha1').update(filePath).digest('hex').slice(0, 12)}`;
    return this.upsertGraphNodeInternal({
      id,
      projectId,
      scope,
      kind: 'file',
      refId: filePath,
      label: filePath,
      metadata: {},
    });
  }

  private upsertGraphNodeInternal(node: Omit<GraphNode, 'updatedAt'>): GraphNode {
    const updatedAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO graph_nodes (id, project_id, scope, kind, ref_id, label, metadata_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, kind, ref_id) DO UPDATE SET
           label = excluded.label,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        node.id,
        node.projectId,
        node.scope,
        node.kind,
        node.refId,
        node.label,
        JSON.stringify(node.metadata ?? {}),
        updatedAt,
      );
    const actual = this.db
      .prepare('SELECT * FROM graph_nodes WHERE project_id = ? AND kind = ? AND ref_id = ?')
      .get(node.projectId, node.kind, node.refId) as SqlRow;
    return this.mapGraphNode(actual);
  }

  private linkGraphNodesInternal(
    projectId: string,
    fromId: string,
    toId: string,
    relation: GraphEdgeRelation,
  ): GraphEdge {
    const id = `edge_${createHash('sha1').update(`${fromId}:${toId}:${relation}`).digest('hex').slice(0, 12)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO graph_edges (id, project_id, from_id, to_id, relation, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, fromId, toId, relation, createdAt);
    return { id, projectId, fromId, toId, relation, createdAt };
  }

  upsertGraphNode(node: Omit<GraphNode, 'updatedAt'>): GraphNode {
    return this.withTransaction(() => this.upsertGraphNodeInternal(node));
  }

  linkGraphNodes(
    projectId: string,
    fromId: string,
    toId: string,
    relation: GraphEdgeRelation,
  ): GraphEdge {
    return this.withTransaction(() => this.linkGraphNodesInternal(projectId, fromId, toId, relation));
  }

  findGraphNodeByRef(projectId: string, kind: GraphNodeKind, refId: string): GraphNode | undefined {
    const row = this.db
      .prepare('SELECT * FROM graph_nodes WHERE project_id = ? AND kind = ? AND ref_id = ?')
      .get(projectId, kind, refId) as SqlRow | undefined;
    return row ? this.mapGraphNode(row) : undefined;
  }

  getBlastRadius(projectId: string, nodeId: string, maxDepth = 2): BlastRadiusResult {
    const clampedDepth = Math.min(Math.max(1, maxDepth), 3);
    const rows = this.db
      .prepare(
        `WITH RECURSIVE traverse(node_id, depth, via_relation, visited) AS (
           SELECT ?, 0, 'root', ',' || ? || ','
           UNION ALL
           SELECT
             CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END AS next_id,
             t.depth + 1,
             e.relation,
             t.visited || (CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END) || ','
           FROM traverse t
           JOIN graph_edges e
             ON e.project_id = ? AND (e.from_id = t.node_id OR e.to_id = t.node_id)
           WHERE t.depth < ?
             AND instr(t.visited, ',' || (CASE WHEN e.from_id = t.node_id THEN e.to_id ELSE e.from_id END) || ',') = 0
         )
         SELECT n.*, MIN(t.depth) AS min_depth, t.via_relation
         FROM traverse t
         JOIN graph_nodes n ON n.id = t.node_id AND n.project_id = ?
         WHERE t.depth > 0
         GROUP BY n.id
         ORDER BY min_depth ASC, n.kind ASC`,
      )
      .all(nodeId, nodeId, projectId, clampedDepth, projectId) as SqlRow[];

    const impacted: BlastRadiusItem[] = rows.map((r) => ({
      node: this.mapGraphNode(r),
      depth: Number(r.min_depth),
      viaRelation: String(r.via_relation) as GraphEdgeRelation,
    }));

    return {
      rootNodeId: nodeId,
      maxDepth: clampedDepth,
      impacted,
    };
  }

  close(): void {
    this.db.close();
  }

  // ---- Row Mappers ----

  private mapSession(r: SqlRow): AgentSession {
    return {
      sessionId: String(r.session_id),
      projectId: String(r.project_id),
      memberId: String(r.member_id),
      agentId: String(r.agent_id),
      role: String(r.role),
      capabilities: JSON.parse(String(r.capabilities_json ?? '[]')) as string[],
      lastSeenSeq: Number(r.last_seen_seq),
      status: String(r.status) as AgentSession['status'],
      updatedAt: String(r.updated_at),
      expiresAt: String(r.expires_at),
    };
  }

  private mapWip(r: SqlRow): WipClaim {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sessionId: String(r.session_id),
      memberId: String(r.member_id),
      agentId: String(r.agent_id),
      sprintId: String(r.sprint_id),
      storyRef: r.story_ref ? String(r.story_ref) : undefined,
      branch: String(r.branch),
      files: JSON.parse(String(r.files_json)) as string[],
      intent: String(r.intent),
      status: String(r.status) as WipClaim['status'],
      version: Number(r.version),
      seq: Number(r.seq),
      updatedAt: String(r.updated_at),
      expiresAt: String(r.expires_at),
    };
  }

  private mapDecision(r: SqlRow): DecisionRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sprintId: String(r.sprint_id),
      storyRef: r.story_ref ? String(r.story_ref) : undefined,
      title: String(r.title),
      context: String(r.context),
      decision: String(r.decision),
      consequences: r.consequences ? String(r.consequences) : undefined,
      relatedFiles: JSON.parse(String(r.related_files_json ?? '[]')) as string[],
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      status: String(r.status) as DecisionRecord['status'],
      version: Number(r.version),
      seq: Number(r.seq),
      proposedBy: String(r.proposed_by),
      approvedBy: r.approved_by ? String(r.approved_by) : undefined,
      rejectionReason: r.rejection_reason ? String(r.rejection_reason) : undefined,
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapContract(r: SqlRow): ApiContract {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sprintId: String(r.sprint_id),
      storyRef: r.story_ref ? String(r.story_ref) : undefined,
      name: String(r.name),
      contractVersion: String(r.contract_version),
      kind: String(r.kind) as ApiContract['kind'],
      breaking: Boolean(r.breaking),
      schema: String(r.schema_text),
      relatedFiles: JSON.parse(String(r.related_files_json ?? '[]')) as string[],
      status: String(r.status) as ApiContract['status'],
      version: Number(r.version),
      seq: Number(r.seq),
      proposedBy: String(r.proposed_by),
      approvedBy: r.approved_by ? String(r.approved_by) : undefined,
      rejectionReason: r.rejection_reason ? String(r.rejection_reason) : undefined,
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapHandoff(r: SqlRow): AgentHandoff {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sprintId: String(r.sprint_id),
      storyRef: r.story_ref ? String(r.story_ref) : undefined,
      fromAgent: String(r.from_agent),
      fromMemberId: String(r.from_member_id),
      toRole: String(r.to_role),
      toAgentId: r.to_agent_id ? String(r.to_agent_id) : undefined,
      title: String(r.title),
      summary: String(r.summary),
      snippet: r.snippet ? String(r.snippet) : undefined,
      relatedFiles: JSON.parse(String(r.related_files_json ?? '[]')) as string[],
      dodChecklist: JSON.parse(String(r.dod_checklist_json ?? '[]')) as DodItem[],
      status: String(r.status) as AgentHandoff['status'],
      version: Number(r.version),
      seq: Number(r.seq),
      approvedBy: r.approved_by ? String(r.approved_by) : undefined,
      rejectionReason: r.rejection_reason ? String(r.rejection_reason) : undefined,
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapLesson(r: SqlRow): SharedLesson {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      scope: String(r.scope) as GraphScope,
      authorId: String(r.author_id),
      symptom: String(r.symptom),
      rootCause: String(r.root_cause),
      resolution: String(r.resolution),
      snippet: r.snippet ? String(r.snippet) : undefined,
      relatedFiles: JSON.parse(String(r.related_files_json ?? '[]')) as string[],
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      seq: Number(r.seq),
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : undefined,
      createdAt: String(r.created_at),
    };
  }

  private mapGraphNode(r: SqlRow): GraphNode {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      scope: String(r.scope) as GraphScope,
      kind: String(r.kind) as GraphNodeKind,
      refId: String(r.ref_id),
      label: String(r.label),
      metadata: JSON.parse(String(r.metadata_json ?? '{}')) as Record<string, unknown>,
      updatedAt: String(r.updated_at),
    };
  }
}
