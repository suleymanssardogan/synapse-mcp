import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import {
  AgentHandoff,
  AgentSession,
  ApiContract,
  ApprovalDecisionInput,
  AuditEvent,
  BlastRadiusItem,
  BlastRadiusOptions,
  BlastRadiusResult,
  ClaimWipInput,
  ClaimWipResult,
  ConcurrencyConflictError,
  ConflictInfo,
  ContractSubscription,
  ContextSearchResult,
  CreateHandoffInput,
  DecisionRecord,
  DodItem,
  FileWait,
  FileQueueEntry,
  ForbiddenError,
  FreedFile,
  GraphEdge,
  GraphEdgeRelation,
  GraphNode,
  GraphNodeKind,
  GraphScope,
  HandoffStatus,
  HandoffCheckpointRevision,
  HookObservation,
  LinkedPullRequest,
  INACTIVE_GRAPH_STATUSES,
  InvalidStateTransitionError,
  NotFoundError,
  PendingApprovalItem,
  ProposeContractInput,
  ProposeDecisionInput,
  PulseData,
  RecordedHookObservation,
  RegisterSessionInput,
  ReleaseWipInput,
  ReserveWipResult,
  ShareLessonInput,
  SharedLesson,
  StoragePort,
  TeamActivity,
  TeamMember,
  TeamStats,
  UpdateHandoffInput,
  UpdateWipInput,
  VerificationGateError,
  overlapsBetween,
  WipClaim,
  assertGovernanceTransition,
  assertHandoffTransition,
  getWorkflowPolicy,
  normalizeRepoPath,
  normalizeRepoPaths,
  resolveInitialGovernanceStatus,
} from '@synapse-mcp/core';
import { MIGRATIONS } from './migrations.js';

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
const NOTICE_ACTIONS = `action IN ('wip.claimed', 'wip.released', 'guard.warned', 'handoff.created', 'handoff.taken',
  'handoff.updated', 'contract.proposed', 'approval.approve', 'approval.reject')`;

/** Keeps only entries for claimed files, under the same normalized paths. */
function normalizeSymbols(
  symbols: Record<string, string[]> | undefined,
  files: readonly string[],
): Record<string, string[]> | undefined {
  const known = new Set(files);
  const entries = Object.entries(symbols ?? {})
    .map(([file, names]) => [normalizeRepoPath(file), [...new Set(names)].sort()] as const)
    .filter(([file, names]) => known.has(file) && names.length > 0);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export class SqliteStorage implements StoragePort {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = ':memory:') {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.runMigrations();
  }

  bindWorkspace(workspaceId: string): void {
    this.withTransaction(() => {
      const owner = this.getWorkspaceId();
      if (owner && owner !== workspaceId) throw new Error('This database belongs to another workspace');
      if (!owner) this.setHubState(':workspace', 'owner', workspaceId);
    });
  }

  getWorkspaceId(): string | undefined {
    return this.getHubState(':workspace', 'owner');
  }

  recordCheckoutSetup(projectId: string, memberId: string, checkoutId: string, tools: string[]): void {
    this.db.prepare(`INSERT INTO checkout_setup (project_id, member_id, checkout_id, tools_json, verified_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, member_id, checkout_id)
      DO UPDATE SET tools_json = excluded.tools_json, verified_at = excluded.verified_at`)
      .run(projectId, memberId, checkoutId, JSON.stringify(tools), nowIso());
  }

  recordCheckoutFirstHook(projectId: string, memberId: string, checkoutId: string, client: string, observedAt = nowIso()): void {
    this.db.prepare(`UPDATE checkout_setup SET first_client = ?, first_hook_at = ?
      WHERE project_id = ? AND member_id = ? AND checkout_id = ? AND first_hook_at IS NULL`)
      .run(client, observedAt, projectId, memberId, checkoutId);
  }

  listCheckoutSetups(projectId: string, memberId: string): ReturnType<StoragePort['listCheckoutSetups']> {
    const rows = this.db.prepare(`SELECT * FROM checkout_setup WHERE project_id = ? AND member_id = ?
      ORDER BY verified_at DESC`).all(projectId, memberId) as SqlRow[];
    return rows.map((row) => ({
      checkoutId: String(row.checkout_id), tools: JSON.parse(String(row.tools_json)) as string[],
      verifiedAt: String(row.verified_at), firstClient: row.first_client ? String(row.first_client) : undefined,
      firstHookAt: row.first_hook_at ? String(row.first_hook_at) : undefined,
    }));
  }

  recordHookObservation(projectId: string, item: HookObservation): void {
    this.db.prepare(`INSERT INTO hook_observations (project_id, member_key, member_id, agent_id, client, event, strict, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, member_key, agent_id, client) DO UPDATE SET
        event = excluded.event, strict = excluded.strict, last_seen_at = excluded.last_seen_at`)
      .run(projectId, item.memberKey, item.memberId, item.agentId, item.client, item.event, Number(item.strict), nowIso());
  }

  listHookObservations(projectId: string): RecordedHookObservation[] {
    const rows = this.db.prepare('SELECT * FROM hook_observations WHERE project_id = ? ORDER BY last_seen_at DESC').all(projectId) as SqlRow[];
    return rows.map((row) => ({
      memberKey: String(row.member_key), memberId: String(row.member_id), agentId: String(row.agent_id),
      client: row.client as HookObservation['client'], event: row.event as HookObservation['event'],
      strict: Boolean(row.strict), lastSeenAt: String(row.last_seen_at),
    }));
  }

  private runMigrations(): void {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
    );
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as SqlRow[]).map((r) =>
        Number(r.version),
      ),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.withTransaction(() => {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(migration.version, nowIso());
      });
    }
  }

  private txDepth = 0;

  /** Nesting-safe: inner calls join the outer transaction instead of issuing a second BEGIN. */
  private withTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private nodeId(projectId: string, kind: GraphNodeKind, refId: string): string {
    const digest = createHash('sha1').update(`${projectId}\u0000${kind}\u0000${refId}`).digest('hex');
    return `node_${kind}_${digest.slice(0, 16)}`;
  }

  /** Keep graph metadata in sync with governance state so the Graph Brain never serves stale status. */
  private syncGraphStatus(projectId: string, kind: GraphNodeKind, refId: string, status: string): void {
    this.db
      .prepare(
        `UPDATE graph_nodes SET metadata_json = json_set(metadata_json, '$.status', ?), updated_at = ?
         WHERE project_id = ? AND kind = ? AND ref_id = ?`,
      )
      .run(status, nowIso(), projectId, kind, refId);
  }

  /** Supersede every other active version of a contract, through the state machine and the audit log. */
  private supersedeOlderContracts(projectId: string, name: string, newId: string, actorId: string): void {
    const older = this.db
      .prepare(
        `SELECT * FROM contracts WHERE project_id = ? AND name = ? AND id != ? AND status = 'active'`,
      )
      .all(projectId, name, newId) as SqlRow[];
    const newNode = this.findGraphNodeByRef(projectId, 'contract', newId);
    for (const row of older) {
      const old = this.mapContract(row);
      assertGovernanceTransition('contract', old.status, 'superseded');
      const seq = this.appendAudit({
        projectId,
        actorType: 'system',
        actorId,
        action: 'contract.superseded',
        targetKind: 'contract',
        targetId: old.id,
        payload: { supersededBy: newId },
        summary: `Contract "${old.name}@${old.contractVersion}" superseded by ${newId}`,
      });
      this.db
        .prepare(
          `UPDATE contracts SET status = 'superseded', version = ?, seq = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(old.version + 1, seq, nowIso(), projectId, old.id, old.version);
      this.syncGraphStatus(projectId, 'contract', old.id, 'superseded');
      const oldNode = this.findGraphNodeByRef(projectId, 'contract', old.id);
      if (newNode && oldNode) {
        this.linkGraphNodesInternal(projectId, newNode.id, oldNode.id, 'supersedes');
      }
    }
  }

  private static escapeLike(input: string): string {
    return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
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

  // ---- Team members & invites ----

  private hashSecret(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  createInvite(projectId: string, name: string, ttlSeconds = 86400): { code: string; expiresAt: string } {
    const code = `syn_inv_${randomBytes(16).toString('hex')}`;
    const expiresAt = addSecondsIso(ttlSeconds);
    return this.withTransaction(() => {
      if (this.listMembers(projectId).some((m) => m.name === name)) {
        throw new VerificationGateError(`Member "${name}" already exists. Revoke them first.`);
      }
      this.db
        .prepare('INSERT INTO invites (code_hash, project_id, name, expires_at) VALUES (?, ?, ?, ?)')
        .run(this.hashSecret(code), projectId, name, expiresAt);
      return { code, expiresAt };
    });
  }

  redeemInvite(projectId: string, code: string): { member: TeamMember; token: string } {
    return this.withTransaction(() => {
      const codeHash = this.hashSecret(code);
      const row = this.db
        .prepare(
          'SELECT name FROM invites WHERE code_hash = ? AND project_id = ? AND used_at IS NULL AND expires_at > ?',
        )
        .get(codeHash, projectId, nowIso()) as SqlRow | undefined;
      if (!row) throw new VerificationGateError('Invite code is invalid, expired or already used');

      const name = String(row.name);
      if (this.listMembers(projectId).some((m) => m.name === name)) {
        throw new VerificationGateError(`Member "${name}" already exists`);
      }
      const token = `syn_mb_${randomBytes(24).toString('hex')}`;
      const member: TeamMember = { id: `mbr_${randomUUID().slice(0, 10)}`, name, createdAt: nowIso() };
      this.db
        .prepare('INSERT INTO members (id, project_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(member.id, projectId, name, this.hashSecret(token), member.createdAt);
      this.db.prepare('UPDATE invites SET used_at = ? WHERE code_hash = ?').run(nowIso(), codeHash);
      return { member, token };
    });
  }

  findMemberByToken(projectId: string, token: string): TeamMember | undefined {
    const r = this.db
      .prepare(
        'SELECT id, name, created_at FROM members WHERE project_id = ? AND token_hash = ? AND revoked_at IS NULL',
      )
      .get(projectId, this.hashSecret(token)) as SqlRow | undefined;
    return r ? { id: String(r.id), name: String(r.name), createdAt: String(r.created_at) } : undefined;
  }

  listMembers(projectId: string): TeamMember[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, created_at FROM members WHERE project_id = ? AND revoked_at IS NULL ORDER BY created_at',
      )
      .all(projectId) as SqlRow[];
    return rows.map((r) => ({ id: String(r.id), name: String(r.name), createdAt: String(r.created_at) }));
  }

  revokeMember(projectId: string, memberId: string): boolean {
    const res = this.db
      .prepare('UPDATE members SET revoked_at = ? WHERE project_id = ? AND id = ? AND revoked_at IS NULL')
      .run(nowIso(), projectId, memberId);
    return Number(res.changes) > 0;
  }

  getSessionOwner(projectId: string, sessionId: string): string | undefined {
    const r = this.db
      .prepare('SELECT member_id FROM sessions WHERE project_id = ? AND session_id = ?')
      .get(projectId, sessionId) as SqlRow | undefined;
    return r ? String(r.member_id) : undefined;
  }

  getWipOwner(projectId: string, claimId: string): string | undefined {
    const r = this.db
      .prepare('SELECT member_id FROM wip_claims WHERE project_id = ? AND id = ?')
      .get(projectId, claimId) as SqlRow | undefined;
    return r ? String(r.member_id) : undefined;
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
      // Expiry is terminal for a claim: reconnecting must acquire a new lease,
      // rather than revive one whose TTL elapsed while the session was offline.
      this.expireStaleWips(projectId);
      const updatedAt = nowIso();
      const expiresAt = addSecondsIso(ttlSeconds);
      const nextSeq = lastSeenSeq !== undefined ? Math.max(Number(row.last_seen_seq), lastSeenSeq) : Number(row.last_seen_seq);

      this.db
        .prepare(
          `UPDATE sessions SET last_seen_seq = ?, status = 'active', updated_at = ?, expires_at = ?
           WHERE project_id = ? AND session_id = ?`,
        )
        .run(nextSeq, updatedAt, expiresAt, projectId, sessionId);

      // Refresh active WIP leases owned by this session, each with its OWN ttl.
      const ownedWips = this.db
        .prepare(
          `SELECT id, ttl_seconds FROM wip_claims
           WHERE project_id = ? AND session_id = ? AND status = 'active' AND expires_at > ?`,
        )
        .all(projectId, sessionId, updatedAt) as SqlRow[];
      const refresh = this.db.prepare(
        `UPDATE wip_claims SET expires_at = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
      );
      for (const w of ownedWips) {
        refresh.run(addSecondsIso(Number(w.ttl_seconds)), updatedAt, projectId, String(w.id));
      }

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
    return this.withTransaction(() => {
      const now = nowIso();
      const stale = (
        projectId
          ? this.db
              .prepare(`SELECT * FROM wip_claims WHERE project_id = ? AND status = 'active' AND expires_at <= ?`)
              .all(projectId, now)
          : this.db
              .prepare(`SELECT * FROM wip_claims WHERE status = 'active' AND expires_at <= ?`)
              .all(now)
      ) as SqlRow[];

      for (const row of stale) {
        const wip = this.mapWip(row);
        const seq = this.appendAudit({
          projectId: wip.projectId,
          actorType: 'system',
          actorId: 'ttl-reaper',
          sessionId: wip.sessionId,
          action: 'wip.expired',
          targetKind: 'wip',
          targetId: wip.id,
          payload: { files: wip.files, expiresAt: wip.expiresAt },
          summary: `WIP ${wip.id} (${wip.memberId}/${wip.agentId}) expired after TTL`,
        });
        this.db
          .prepare(
            `UPDATE wip_claims SET status = 'expired', version = ?, seq = ?, updated_at = ?
             WHERE id = ? AND version = ?`,
          )
          .run(wip.version + 1, seq, now, wip.id, wip.version);
      }
      return stale.length;
    });
  }

  claimWip(input: ClaimWipInput): ClaimWipResult {
    return this.acquireWip(input, false);
  }

  reserveWip(input: ClaimWipInput): ReserveWipResult {
    return this.acquireWip(input, true);
  }

  private acquireWip(input: ClaimWipInput, reserve: false): ClaimWipResult;
  private acquireWip(input: ClaimWipInput, reserve: true): ReserveWipResult;
  private acquireWip(input: ClaimWipInput, reserve: boolean): ClaimWipResult | ReserveWipResult {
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
      const symbols = normalizeSymbols(input.symbols, normalizedFiles);
      const active = this.listActiveWips(input.projectId);
      const scope = { files: normalizedFiles, symbols };
      const conflicts = this.findConflicts(input.sessionId, scope, active);
      const nearby = reserve ? active.filter((wip) => wip.sessionId !== input.sessionId).flatMap((wip) =>
        overlapsBetween(scope, wip).filter((overlap) => overlap.level === 'nearby').map(({ file }) => ({
          file, memberId: wip.memberId, branch: wip.branch, intent: wip.intent,
        })),
      ) : [];
      if (reserve) {
        if (conflicts.length > 0) {
          const deadlines = new Map(active.map((wip) => [wip.id, wip.expiresAt]));
          return {
            claim: null,
            conflicts: conflicts.map((conflict) => ({ ...conflict, expiresAt: deadlines.get(conflict.conflictingClaimId)! })),
          };
        }
        const queuedFiles = normalizedFiles.filter((file) => {
          if (active.some((claim) => claim.sessionId === input.sessionId && claim.files.includes(file))) return false;
          const busy = active.some((claim) => claim.files.includes(file));
          const head = this.advanceFileQueue(input.projectId, file, busy);
          return head && (head.memberId !== input.queueMemberId || !head.offerUntil);
        });
        if (queuedFiles.length) return { claim: null, conflicts: [], queuedFiles };
        if (!this.getSessionOwner(input.projectId, input.sessionId)) {
          this.registerSession({ ...input, role: 'developer' });
        }
        this.heartbeatSession(input.projectId, input.sessionId);
        const existing = active.find((wip) =>
          wip.sessionId === input.sessionId && wip.branch === input.branch
          && wip.files.length === normalizedFiles.length && normalizedFiles.every((file) =>
            wip.files.includes(file) && JSON.stringify(wip.symbols?.[file]) === JSON.stringify(symbols?.[file]),
          ),
        );
        if (existing) {
          const refreshed = this.listActiveWips(input.projectId).find((wip) => wip.id === existing.id);
          if (refreshed) return { claim: refreshed, conflicts, nearby, created: false };
        }
      }

      const id = `wip_${randomUUID().slice(0, 10)}`;
      const updatedAt = nowIso();
      const ttlSeconds = input.ttlSeconds ?? 1800;
      const expiresAt = addSecondsIso(ttlSeconds);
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
           (id, project_id, session_id, member_id, agent_id, sprint_id, story_ref, branch, files_json, intent, status, version, seq, updated_at, expires_at, ttl_seconds, symbols_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`,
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
          ttlSeconds,
          symbols ? JSON.stringify(symbols) : null,
        );

      this.linkStoryToFiles(input.projectId, sprintId, input.storyRef, normalizedFiles);
      // Going ahead with a file means no longer waiting for it.
      for (const file of normalizedFiles) this.removeWait(input.projectId, input.memberId, file);
      if (reserve && input.queueMemberId) {
        const recordCompletion = this.db.prepare(`INSERT INTO file_queue_completions (project_id, file, enqueued_at, reserved_at)
          SELECT project_id, file, enqueued_at, ? FROM file_queue
          WHERE project_id = ? AND file = ? AND member_id = ? AND enqueued_at IS NOT NULL`);
        for (const file of normalizedFiles) {
          recordCompletion.run(updatedAt, input.projectId, file, input.queueMemberId);
          this.leaveFileQueue(input.projectId, file, input.queueMemberId);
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
        symbols,
        intent: input.intent,
        status: 'active',
        version: 1,
        seq,
        updatedAt,
        expiresAt,
      };
      return reserve ? { claim, conflicts, nearby, created: true } : { claim, conflicts };
    });
  }

  updateWip(input: UpdateWipInput): ClaimWipResult {
    const files = normalizeRepoPaths(input.files);
    if (files.length === 0) {
      throw new VerificationGateError('WIP claim must include at least one valid repository file path');
    }
    const symbols = normalizeSymbols(input.symbols, files);
    return this.withTransaction(() => {
      this.expireStaleWips(input.projectId);
      const row = this.db
        .prepare('SELECT * FROM wip_claims WHERE project_id = ? AND id = ?')
        .get(input.projectId, input.claimId) as SqlRow | undefined;
      if (!row) throw new NotFoundError('wip', input.claimId);
      const current = this.mapWip(row);
      if (current.status !== 'active') {
        throw new InvalidStateTransitionError('wip', current.status, 'active');
      }
      if (current.sessionId !== input.sessionId) {
        throw new ForbiddenError(`WIP ${input.claimId} is owned by session "${current.sessionId}"`, {
          ownerSessionId: current.sessionId,
          ownerMemberId: current.memberId,
        });
      }

      const conflicts = this.findConflicts(input.sessionId, { files, symbols }, this.listActiveWips(input.projectId));
      const updatedAt = nowIso();
      const expiresAt = input.renew === false ? current.expiresAt : addSecondsIso(Number(row.ttl_seconds));
      const version = current.version + 1;
      const seq = this.appendAudit({
        projectId: input.projectId,
        actorType: 'agent',
        actorId: current.agentId,
        sessionId: input.sessionId,
        action: 'wip.updated',
        targetKind: 'wip',
        targetId: input.claimId,
        payload: { files, symbols, conflicts: conflicts.length },
        summary: `${current.memberId}/${current.agentId} now holds ${files.length} file(s) on ${current.branch}`,
      });
      this.db
        .prepare(
          `UPDATE wip_claims
           SET files_json = ?, symbols_json = ?, version = ?, seq = ?, updated_at = ?, expires_at = ?
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(
          JSON.stringify(files),
          symbols ? JSON.stringify(symbols) : null,
          version,
          seq,
          updatedAt,
          expiresAt,
          input.projectId,
          input.claimId,
          current.version,
        );
      const removed = current.files.filter((file) => !files.includes(file));
      for (const file of removed) {
        this.db.prepare('INSERT INTO wip_file_releases VALUES (?, ?, ?, ?, ?)')
          .run(input.projectId, file, current.memberId, current.branch, updatedAt);
      }
      const added = files.filter((f) => !current.files.includes(f));
      this.linkStoryToFiles(input.projectId, current.sprintId, current.storyRef, added);
      const touched = files.filter(
        (f) => added.includes(f) || JSON.stringify(symbols?.[f]) !== JSON.stringify(current.symbols?.[f]),
      );
      for (const file of touched) this.removeWait(input.projectId, current.memberId, file);
      return { claim: { ...current, files, symbols, version, seq, updatedAt, expiresAt }, conflicts };
    });
  }

  /** Conflicts occur across different sessions, even for one member running two agents. */
  private findConflicts(
    sessionId: string,
    claim: Pick<WipClaim, 'files' | 'symbols'>,
    active: WipClaim[],
  ): ConflictInfo[] {
    return active
      .filter((other) => other.sessionId !== sessionId)
      .flatMap((other) =>
        overlapsBetween(claim, other)
          .filter((o) => o.level === 'same')
          .map((o) => ({
            file: o.file,
            ...(o.symbols.length > 0 ? { symbols: o.symbols } : {}),
            conflictingClaimId: other.id,
            memberId: other.memberId,
            agentId: other.agentId,
            sessionId: other.sessionId,
            branch: other.branch,
            intent: other.intent,
            storyRef: other.storyRef,
          })),
      );
  }

  /** Links story -> files in Graph Brain. */
  private linkStoryToFiles(
    projectId: string,
    sprintId: string,
    storyRef: string | undefined,
    files: readonly string[],
  ): void {
    if (!storyRef || files.length === 0) return;
    const storyNode = this.upsertGraphNodeInternal({
      projectId,
      scope: 'team',
      kind: 'story',
      refId: storyRef,
      label: `Story ${storyRef}`,
      metadata: { sprintId },
    });
    for (const f of files) {
      const fileNode = this.upsertFileNodeInternal(projectId, f);
      this.linkGraphNodesInternal(projectId, storyNode.id, fileNode.id, 'affects');
    }
  }

  releaseWip(input: ReleaseWipInput): WipClaim {
    const { projectId, claimId, actorId, sessionId, force } = input;
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM wip_claims WHERE project_id = ? AND id = ?')
        .get(projectId, claimId) as SqlRow | undefined;
      if (!row) {
        throw new NotFoundError('wip', claimId);
      }
      const current = this.mapWip(row);
      if (current.status !== 'active') {
        throw new InvalidStateTransitionError('wip', current.status, 'released');
      }
      if (!force && current.sessionId !== sessionId) {
        throw new ForbiddenError(`WIP ${claimId} is owned by session "${current.sessionId}"`, {
          ownerSessionId: current.sessionId,
          ownerMemberId: current.memberId,
        });
      }
      const updatedAt = nowIso();
      const nextVersion = current.version + 1;
      const seq = this.appendAudit({
        projectId,
        actorType: force ? 'human' : 'agent',
        actorId,
        sessionId,
        action: force ? 'wip.force_released' : 'wip.released',
        targetKind: 'wip',
        targetId: claimId,
        payload: { claimId, force: Boolean(force) },
        summary: `${actorId} ${force ? 'force-released' : 'released'} WIP ${claimId}`,
      });
      this.db
        .prepare(
          `UPDATE wip_claims SET status = 'released', version = ?, seq = ?, updated_at = ?
           WHERE project_id = ? AND id = ? AND version = ?`,
        )
        .run(nextVersion, seq, updatedAt, projectId, claimId, current.version);
      return { ...current, status: 'released', version: nextVersion, seq, updatedAt };
    });
  }

  listSessionClaims(projectId: string, sessionId: string, ids: string[]): WipClaim[] {
    const rows = this.db.prepare(`SELECT * FROM wip_claims WHERE project_id = ? AND session_id = ?
      AND id IN (SELECT value FROM json_each(?))`).all(projectId, sessionId, JSON.stringify(ids)) as SqlRow[];
    const now = nowIso();
    return rows.map((row) => {
      const claim = this.mapWip(row);
      return claim.status === 'active' && claim.expiresAt <= now ? { ...claim, status: 'expired' } : claim;
    });
  }

  lastFileEnding(projectId: string, file: string): ReturnType<StoragePort['lastFileEnding']> {
    const row = this.db.prepare(`
      SELECT member_id, branch, reason, at FROM (
        SELECT member_id, branch, CASE WHEN status = 'released' THEN 'released' ELSE 'expired' END AS reason,
               CASE WHEN status = 'released' THEN updated_at ELSE expires_at END AS at
        FROM wip_claims
        WHERE project_id = ? AND (status <> 'active' OR expires_at <= ?)
          AND EXISTS (SELECT 1 FROM json_each(files_json) WHERE value = ?)
        UNION ALL
        SELECT member_id, branch, 'released', released_at
        FROM wip_file_releases WHERE project_id = ? AND file = ?
      ) ORDER BY at DESC LIMIT 1
    `).get(projectId, nowIso(), file, projectId, file) as SqlRow | undefined;
    return row && {
      memberId: String(row.member_id), branch: String(row.branch),
      reason: row.reason === 'released' ? 'released' : 'expired', at: String(row.at),
    };
  }

  listFileHandoffs(projectId: string, file: string): AgentHandoff[] {
    const rows = this.db.prepare(`
      SELECT * FROM handoffs WHERE project_id = ?
        AND (EXISTS (SELECT 1 FROM json_each(related_files_json) WHERE value = ?)
          OR EXISTS (SELECT 1 FROM json_each(checkpoint_json, '$.files') WHERE value = ?))
      ORDER BY updated_at DESC
    `).all(projectId, file, file) as SqlRow[];
    return rows.map((row) => this.mapHandoff(row));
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

  // ---- Waiting for a file ----

  listHolders(projectId: string, memberId: string, file: string, symbols?: string[]): WipClaim[] {
    const wanted = { files: [file], symbols: symbols?.length ? { [file]: symbols } : undefined };
    return this.listActiveWips(projectId).filter(
      (w) => w.memberId !== memberId && overlapsBetween(wanted, w).some((o) => o.level === 'same'),
    );
  }

  addWait(projectId: string, memberId: string, file: string, symbols?: string[]): void {
    const [normalized] = normalizeRepoPaths([file]);
    if (!normalized) throw new VerificationGateError('A valid repository file path is required');
    this.db
      .prepare(
        `INSERT INTO file_waits (project_id, file, member_id, symbols_json, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, file, member_id) DO UPDATE SET
           symbols_json = excluded.symbols_json, created_at = excluded.created_at, freed_at = NULL, notified_at = NULL`,
      )
      .run(projectId, normalized, memberId, symbols?.length ? JSON.stringify(symbols) : null, nowIso());
  }

  removeWait(projectId: string, memberId: string, file: string): boolean {
    return (
      this.db
        .prepare('DELETE FROM file_waits WHERE project_id = ? AND member_id = ? AND file = ?')
        .run(projectId, memberId, file).changes > 0
    );
  }

  listWaits(projectId: string, memberId?: string): FileWait[] {
    const rows = this.db
      .prepare('SELECT * FROM file_waits WHERE project_id = ? AND (? IS NULL OR member_id = ?) ORDER BY created_at')
      .all(projectId, memberId ?? null, memberId ?? null) as SqlRow[];
    return rows.map((r) => ({
      file: String(r.file),
      memberId: String(r.member_id),
      ...(r.symbols_json ? { symbols: JSON.parse(String(r.symbols_json)) as string[] } : {}),
      createdAt: String(r.created_at),
      ...(r.notified_at ? { notifiedAt: String(r.notified_at) } : {}),
    }));
  }

  sweepWaits(projectId: string, graceMs: number): FreedFile[] {
    return this.withTransaction(() => {
      this.expireStaleWips(projectId);
      const day = 24 * 60 * 60;
      this.db
        .prepare('DELETE FROM file_waits WHERE project_id = ? AND (notified_at < ? OR created_at < ?)')
        .run(projectId, addSecondsIso(-day), addSecondsIso(-7 * day));

      const freed = new Map<string, FreedFile>();
      const rows = this.db
        .prepare('SELECT * FROM file_waits WHERE project_id = ? AND notified_at IS NULL')
        .all(projectId) as SqlRow[];
      const mark = this.db.prepare(
        'UPDATE file_waits SET freed_at = ?, notified_at = ? WHERE project_id = ? AND file = ? AND member_id = ?',
      );
      for (const r of rows) {
        const file = String(r.file);
        const memberId = String(r.member_id);
        const symbols = r.symbols_json ? (JSON.parse(String(r.symbols_json)) as string[]) : undefined;
        if (this.listHolders(projectId, memberId, file, symbols).length > 0) {
          if (r.freed_at) mark.run(null, null, projectId, file, memberId);
          continue;
        }
        const freedAt = r.freed_at ? String(r.freed_at) : nowIso();
        // A session that restarts lets go for a moment, so wait before telling anyone.
        const due = Date.now() - Date.parse(freedAt) >= graceMs;
        mark.run(freedAt, due ? nowIso() : null, projectId, file, memberId);
        if (!due) continue;
        const entry = freed.get(file) ?? { file, waiting: [], last: this.lastHolder(projectId, memberId, file) };
        entry.waiting.push(memberId);
        freed.set(file, entry);
      }
      return [...freed.values()];
    });
  }

  private lastHolder(projectId: string, memberId: string, file: string): FreedFile['last'] {
    const row = this.db
      .prepare(
        `SELECT member_id, branch, status FROM wip_claims
         WHERE project_id = ? AND member_id <> ? AND status <> 'active'
           AND EXISTS (SELECT 1 FROM json_each(files_json) WHERE value = ?)
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(projectId, memberId, file) as SqlRow | undefined;
    return row && { memberId: String(row.member_id), branch: String(row.branch), expired: row.status === 'expired' };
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
        projectId: input.projectId,
        scope: 'team',
        kind: 'decision',
        refId: id,
        label: input.title,
        metadata: { status, sprintId },
      });
      if (input.storyRef) {
        const storyNode = this.upsertGraphNodeInternal({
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

  private advanceFileQueue(projectId: string, file: string, busy: boolean) {
    this.db.prepare(`DELETE FROM file_queue WHERE project_id = ? AND file = ? AND
      (offer_until <= ? OR member_id IN (SELECT id FROM members WHERE revoked_at IS NOT NULL))`).run(projectId, file, nowIso());
    const head = this.db.prepare('SELECT id, member_id, offer_until FROM file_queue WHERE project_id = ? AND file = ? ORDER BY id LIMIT 1')
      .get(projectId, file) as SqlRow | undefined;
    if (!head) return;
    const currentOffer = head.offer_until ? String(head.offer_until) : undefined;
    if (busy || currentOffer) return { memberId: String(head.member_id), offerUntil: currentOffer, newOffer: false };
    const offerUntil = addSecondsIso(90);
    this.db.prepare('UPDATE file_queue SET offer_until = ? WHERE id = ?').run(offerUntil, Number(head.id));
    return { memberId: String(head.member_id), offerUntil, newOffer: true };
  }

  joinFileQueue(projectId: string, file: string, memberId: string): FileQueueEntry {
    return this.withTransaction(() => {
      const busy = this.listActiveWips(projectId).some((claim) => claim.files.includes(file));
      this.advanceFileQueue(projectId, file, busy);
      this.db.prepare(`INSERT INTO file_queue (project_id, file, member_id, enqueued_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(project_id, file, member_id) DO UPDATE SET enqueued_at = COALESCE(file_queue.enqueued_at, excluded.enqueued_at)`)
        .run(projectId, file, memberId, nowIso());
      this.advanceFileQueue(projectId, file, busy);
      return this.listFileQueue(projectId, memberId).find((item) => item.file === file)!;
    });
  }

  leaveFileQueue(projectId: string, file: string, memberId: string): void {
    this.db.prepare('DELETE FROM file_queue WHERE project_id = ? AND file = ? AND member_id = ?').run(projectId, file, memberId);
  }

  listFileQueue(projectId: string, memberId: string): FileQueueEntry[] {
    const rows = this.db.prepare(`SELECT file, position, offer_until FROM (
      SELECT q.file, q.member_id, q.offer_until, ROW_NUMBER() OVER (PARTITION BY q.file ORDER BY q.id) AS position
      FROM file_queue q JOIN members m ON m.id = q.member_id
      WHERE q.project_id = ? AND m.revoked_at IS NULL AND (q.offer_until IS NULL OR q.offer_until > ?)
    ) WHERE member_id = ?`).all(projectId, nowIso(), memberId) as SqlRow[];
    return rows.map((row) => ({ file: String(row.file), position: Number(row.position), offerUntil: row.offer_until ? String(row.offer_until) : undefined }));
  }

  listAgedFileQueues(projectId: string, before: string) {
    const rows = this.db.prepare(`SELECT q.file, COUNT(*) AS waiting, MIN(q.enqueued_at) AS since
      FROM file_queue q JOIN members m ON m.id = q.member_id
      WHERE q.project_id = ? AND q.offer_until IS NULL AND m.revoked_at IS NULL
      GROUP BY q.file HAVING MIN(q.enqueued_at) <= ? ORDER BY since, q.file`).all(projectId, before) as SqlRow[];
    return rows.map((row) => ({ file: String(row.file), waiting: Number(row.waiting), since: String(row.since) }));
  }

  sweepFileQueue(projectId: string) {
    return this.withTransaction(() => {
      const rows = this.db.prepare('SELECT DISTINCT file FROM file_queue WHERE project_id = ?').all(projectId) as SqlRow[];
      const busy = new Set(this.listActiveWips(projectId).flatMap((claim) => claim.files));
      return rows.flatMap((row) => {
        const file = String(row.file);
        const head = this.advanceFileQueue(projectId, file, busy.has(file));
        return head?.newOffer && head.offerUntil ? [{ memberId: head.memberId, file, offerUntil: head.offerUntil }] : [];
      });
    });
  }

  releaseOwnedFile(projectId: string, memberName: string, file: string): WipClaim[] {
    return this.withTransaction(() => this.listActiveWips(projectId).filter((claim) =>
      claim.memberId === memberName && claim.files.includes(file),
    ).map((claim) => {
      const files = claim.files.filter((path) => path !== file);
      if (!files.length) return this.releaseWip({ projectId, claimId: claim.id, sessionId: claim.sessionId, actorId: memberName });
      return this.updateWip({ projectId, claimId: claim.id, sessionId: claim.sessionId, files, symbols: claim.symbols, renew: false }).claim;
    }));
  }

  // ---- Contracts ----

  listContractSubscriptions(): ContractSubscription[] {
    return this.db.prepare(`SELECT source_repo AS sourceRepo, contract_name AS contractName, target_repo AS targetRepo, to_role AS toRole
      FROM contract_subscriptions ORDER BY source_repo, contract_name, target_repo`).all() as unknown as ContractSubscription[];
  }

  saveContractSubscription(item: ContractSubscription): void {
    this.db.prepare(`INSERT INTO contract_subscriptions (source_repo, contract_name, target_repo, to_role) VALUES (?, ?, ?, ?)
      ON CONFLICT (source_repo, contract_name, target_repo) DO UPDATE SET to_role = excluded.to_role`)
      .run(item.sourceRepo, item.contractName, item.targetRepo, item.toRole);
  }

  removeContractSubscription(item: Omit<ContractSubscription, 'toRole'>): boolean {
    return Number(this.db.prepare('DELETE FROM contract_subscriptions WHERE source_repo = ? AND contract_name = ? AND target_repo = ?')
      .run(item.sourceRepo, item.contractName, item.targetRepo).changes) > 0;
  }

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
           (id, project_id, sprint_id, story_ref, name, contract_version, kind, breaking, schema_text, related_files_json, status, version, seq, proposed_by, idempotency_key, created_at, updated_at, source_pr)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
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
          input.sourcePr ?? null,
        );

      this.saveIdempotency(input.projectId, 'contract', input.idempotencyKey, id);

      const ctrNode = this.upsertGraphNodeInternal({
        projectId: input.projectId,
        scope: 'team',
        kind: 'contract',
        refId: id,
        label: `${input.name}@${input.contractVersion}`,
        metadata: { kind: input.kind, breaking, status },
      });
      if (input.storyRef) {
        const storyNode = this.upsertGraphNodeInternal({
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

      if (status === 'active') {
        this.supersedeOlderContracts(input.projectId, input.name, id, input.proposedBy);
      }

      return {
        id,
        projectId: input.projectId,
        sprintId,
        storyRef: input.storyRef,
        name: input.name,
        contractVersion: input.contractVersion,
        sourcePr: input.sourcePr,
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

  listPrContracts(projectId: string, sourcePr: string): ApiContract[] {
    const rows = this.db.prepare('SELECT * FROM contracts WHERE project_id = ? AND source_pr = ? ORDER BY seq')
      .all(projectId, sourcePr) as SqlRow[];
    return rows.map((row) => this.mapContract(row));
  }

  // ---- A2A Handoffs ----

  listOpenHandoffs(projectId: string, limit = -1): AgentHandoff[] {
    const rows = this.db.prepare(
      `SELECT * FROM handoffs WHERE project_id = ? AND status IN ('open', 'in_progress', 'pending_approval') ORDER BY seq DESC LIMIT ?`,
    ).all(projectId, limit) as SqlRow[];
    return rows.map((row) => this.mapHandoff(row));
  }

  listHandoffDependencies(handoffId: string) {
    return this.linkedHandoffs(handoffId, false);
  }

  listHandoffDependents(handoffId: string) {
    return this.linkedHandoffs(handoffId, true);
  }

  private linkedHandoffs(handoffId: string, dependents: boolean) {
    const idColumn = dependents ? 'prerequisite_id' : 'handoff_id';
    const linkedColumn = dependents ? 'handoff_id' : 'prerequisite_id';
    const rows = this.db.prepare(`SELECT h.id, h.project_id, h.title, h.status FROM handoff_dependencies d
      JOIN handoffs h ON h.id = d.${linkedColumn} WHERE d.${idColumn} = ? ORDER BY h.project_id, h.id`).all(handoffId) as SqlRow[];
    return rows.map((row) => ({ id: String(row.id), projectId: String(row.project_id), title: String(row.title), status: row.status as HandoffStatus }));
  }

  private requireCompletedDependencies(handoffId: string): void {
    if (this.listHandoffDependencies(handoffId).some((task) => task.status !== 'done')) {
      throw new VerificationGateError('Finish the prerequisite handoffs first');
    }
  }

  setHandoffDependency(input: Parameters<StoragePort['setHandoffDependency']>[0]): AgentHandoff {
    return this.withTransaction(() => {
      const current = this.getHandoff(input.projectId, input.handoffId);
      if (!current) throw new NotFoundError('handoff', input.handoffId);
      if (current.version !== input.expectedVersion) throw new ConcurrencyConflictError('handoff', current.id, input.expectedVersion);
      if (current.status !== 'open' && current.status !== 'in_progress') throw new VerificationGateError('Dependencies can only be changed on active handoffs');
      if (!this.getHandoff(input.prerequisiteRepo, input.prerequisiteId)) throw new NotFoundError('handoff', input.prerequisiteId);
      if (!input.remove) {
        const cycle = this.db.prepare(`WITH RECURSIVE ancestors(id) AS (SELECT ? UNION
          SELECT d.prerequisite_id FROM handoff_dependencies d JOIN ancestors a ON a.id = d.handoff_id)
          SELECT 1 FROM ancestors WHERE id = ?`).get(input.prerequisiteId, current.id);
        if (cycle) throw new VerificationGateError('A handoff dependency cannot create a cycle');
      }
      const SQL = input.remove ? 'DELETE FROM handoff_dependencies WHERE handoff_id = ? AND prerequisite_id = ?'
        : 'INSERT OR IGNORE INTO handoff_dependencies (handoff_id, prerequisite_id) VALUES (?, ?)';
      const change = this.db.prepare(SQL).run(current.id, input.prerequisiteId);
      if (!change.changes) return current;
      const seq = this.appendAudit({ projectId: input.projectId, actorType: 'agent', actorId: input.actorId,
        action: 'handoff.dependency', targetKind: 'handoff', targetId: current.id,
        payload: { prerequisiteId: input.prerequisiteId, remove: input.remove }, summary: `Updated prerequisites for "${current.title}"` });
      this.db.prepare('UPDATE handoffs SET version = ?, seq = ?, updated_at = ? WHERE id = ?').run(current.version + 1, seq, nowIso(), current.id);
      return this.getHandoff(input.projectId, current.id)!;
    });
  }

  listPrHandoffs(sourceRepo: string, sourcePr: string): AgentHandoff[] {
    const rows = this.db.prepare('SELECT * FROM handoffs WHERE from_project_id = ? AND source_pr = ? ORDER BY seq')
      .all(sourceRepo, sourcePr) as SqlRow[];
    return rows.map((row) => this.mapHandoff(row));
  }

  createHandoff(input: CreateHandoffInput): AgentHandoff {
    return this.withTransaction(() => {
      const kind = input.fromProjectId ? `handoff:${input.fromProjectId}` : 'handoff';
      const existingId = this.lookupIdempotency(input.projectId, kind, input.idempotencyKey);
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
        payload: { toRole: input.toRole, toAgentId: input.toAgentId, title: input.title, fromProjectId: input.fromProjectId },
        summary: `Handoff "${input.title}" from ${input.fromAgent} -> ${input.assignee?.name ?? input.toAgentId ?? input.toRole}`,
      });

      this.db
        .prepare(
          `INSERT INTO handoffs
           (id, project_id, sprint_id, story_ref, from_agent, from_member_id, to_role, to_agent_id, title, summary, snippet, related_files_json, dod_checklist_json, status, version, seq, idempotency_key, created_at, updated_at, from_project_id, from_contract_id, source_pr, assignee_id, assignee_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          input.fromProjectId ?? null,
          input.fromContractId ?? null,
          input.sourcePr ?? null,
          input.assignee?.id ?? null,
          input.assignee?.name ?? null,
        );

      this.saveIdempotency(input.projectId, kind, input.idempotencyKey, id);

      const hofNode = this.upsertGraphNodeInternal({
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
        fromProjectId: input.fromProjectId,
        fromContractId: input.fromContractId,
        sourcePr: input.sourcePr,
        sprintId,
        storyRef: input.storyRef,
        fromAgent: input.fromAgent,
        fromMemberId: input.fromMemberId,
        toRole: input.toRole,
        toAgentId: input.toAgentId,
        assignee: input.assignee,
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

  assignHandoff(input: Parameters<StoragePort['assignHandoff']>[0]): AgentHandoff {
    return this.withTransaction(() => {
      const current = this.getHandoff(input.projectId, input.handoffId);
      if (!current) throw new NotFoundError('handoff', input.handoffId);
      if (current.version !== input.expectedVersion) throw new ConcurrencyConflictError('handoff', current.id, input.expectedVersion);
      if (current.status === 'done' || current.status === 'rejected') throw new VerificationGateError('Only open handoffs can be reassigned');
      if (current.assignee?.id === input.assignee?.id) return current;
      const now = nowIso();
      const seq = this.appendAudit({
        projectId: input.projectId, actorType: 'human', actorId: 'admin', action: 'handoff.reassigned',
        targetKind: 'handoff', targetId: current.id,
        payload: { assigneeId: input.assignee?.id },
        summary: input.assignee ? `Assigned "${current.title}" to ${input.assignee.name}` : `Cleared the assignee of "${current.title}"`,
      });
      this.db.prepare(`UPDATE handoffs SET assignee_id = ?, assignee_name = ?, work_branch = NULL, version = ?, seq = ?, updated_at = ?
        WHERE project_id = ? AND id = ? AND version = ?`)
        .run(input.assignee?.id ?? null, input.assignee?.name ?? null, current.version + 1, seq, now, input.projectId, current.id, current.version);
      return this.getHandoff(input.projectId, current.id)!;
    });
  }

  workOnHandoff(input: Parameters<StoragePort['workOnHandoff']>[0]): AgentHandoff {
    return this.withTransaction(() => {
      const { change, member } = input;
      const current = this.getHandoff(input.projectId, input.handoffId);
      if (!current) throw new NotFoundError('handoff', input.handoffId);
      if (current.assignee && current.assignee.id !== member.id) throw new ForbiddenError('This handoff is assigned to another member');
      if (current.toAgentId && !current.assignee) throw new VerificationGateError('Ask an admin to assign this agent-directed handoff first');
      if (current.version !== input.expectedVersion) throw new ConcurrencyConflictError('handoff', current.id, input.expectedVersion);
      const taking = 'branch' in change;
      if (taking) this.requireCompletedDependencies(current.id);
      if (current.status !== 'in_progress' && !(taking && current.status === 'open')) {
        throw new VerificationGateError('This handoff is not available for that action');
      }
      if (current.status === 'in_progress' && !current.assignee) throw new VerificationGateError('Ask an admin to assign this handoff first');
      if ('checks' in change && change.checks.length !== current.dodChecklist.length) {
        throw new VerificationGateError('Checklist must match the current handoff');
      }
      const branch = 'branch' in change ? change.branch : current.workBranch;
      const checklist = 'checks' in change ? current.dodChecklist.map((item, i) => ({ ...item, verified: change.checks[i]! })) : current.dodChecklist;
      const seq = this.appendAudit({
        projectId: input.projectId, actorType: 'agent', actorId: member.name,
        action: taking ? 'handoff.taken' : 'handoff.checklist', targetKind: 'handoff', targetId: current.id,
        payload: { memberId: member.id, branch, verified: checklist.filter((item) => item.verified).length },
        summary: taking ? `${member.name} took up "${current.title}"` : `${member.name} updated the checklist for "${current.title}"`,
      });
      this.db.prepare(`UPDATE handoffs SET assignee_id = ?, assignee_name = ?, work_branch = ?, dod_checklist_json = ?,
        status = 'in_progress', version = ?, seq = ?, updated_at = ? WHERE project_id = ? AND id = ? AND version = ?`)
        .run(member.id, member.name, branch ?? null, JSON.stringify(checklist), current.version + 1, seq, nowIso(), input.projectId, current.id, current.version);
      this.syncGraphStatus(input.projectId, 'handoff', current.id, 'in_progress');
      return this.getHandoff(input.projectId, current.id)!;
    });
  }

  saveHandoffCheckpoint(input: Parameters<StoragePort['saveHandoffCheckpoint']>[0]): AgentHandoff {
    return this.withTransaction(() => {
      const current = this.getHandoff(input.projectId, input.handoffId);
      if (!current) throw new NotFoundError('handoff', input.handoffId);
      if (!input.admin && (!input.memberId || current.assignee?.id !== input.memberId)) throw new ForbiddenError('Only the assignee or an admin can save the continuation card');
      if (current.version !== input.expectedVersion) throw new ConcurrencyConflictError('handoff', current.id, input.expectedVersion);
      if (current.status === 'done' || current.status === 'rejected') throw new VerificationGateError('Only active handoffs can be checkpointed');
      const now = nowIso();
      const checkpoint = { ...input.checkpoint, files: normalizeRepoPaths(input.checkpoint.files), savedBy: input.actorName,
        savedAt: now, branch: current.workBranch };
      const checkpointJson = JSON.stringify(checkpoint);
      const seq = this.appendAudit({ projectId: input.projectId, actorType: input.admin ? 'human' : 'agent', actorId: input.actorName,
        action: 'handoff.checkpoint', targetKind: 'handoff', targetId: current.id,
        payload: { branch: checkpoint.branch, files: checkpoint.files }, summary: `Saved the continuation card for "${current.title}"`,
      });
      this.db.prepare('UPDATE handoffs SET checkpoint_json = ?, version = ?, seq = ?, updated_at = ? WHERE project_id = ? AND id = ?')
        .run(checkpointJson, current.version + 1, seq, now, input.projectId, current.id);
      this.db.prepare('INSERT INTO handoff_checkpoint_revisions (handoff_id, checkpoint_json) VALUES (?, ?)').run(current.id, checkpointJson);
      return this.getHandoff(input.projectId, current.id)!;
    });
  }

  listHandoffCheckpointRevisions(projectId: string, handoffId: string, limit: number, before?: number): HandoffCheckpointRevision[] {
    const rows = this.db.prepare(`SELECT r.revision, r.checkpoint_json FROM handoff_checkpoint_revisions r
      JOIN handoffs h ON h.id = r.handoff_id WHERE h.project_id = ? AND h.id = ?
      AND (? IS NULL OR r.revision < ?) ORDER BY r.revision DESC LIMIT ?`)
      .all(projectId, handoffId, before ?? null, before ?? null, limit) as SqlRow[];
    return rows.map((row) => ({ revision: Number(row.revision), checkpoint: JSON.parse(String(row.checkpoint_json)) as HandoffCheckpointRevision['checkpoint'] }));
  }

  listTrackedHandoffPullRequests(projectId: string): AgentHandoff[] {
    const rows = this.db.prepare(`SELECT * FROM handoffs WHERE project_id = ? AND work_pr_json IS NOT NULL
      AND json_extract(work_pr_json, '$.state') != 'merged' ORDER BY id`).all(projectId) as SqlRow[];
    return rows.map((row) => this.mapHandoff(row));
  }

  setHandoffPullRequest(projectId: string, handoffId: string, expectedVersion: number, pullRequest: LinkedPullRequest): AgentHandoff {
    return this.withTransaction(() => {
      const current = this.getHandoff(projectId, handoffId);
      if (!current) throw new NotFoundError('handoff', handoffId);
      if (current.version !== expectedVersion) throw new ConcurrencyConflictError('handoff', handoffId, expectedVersion);
      const before = current.workPullRequest;
      const content = JSON.stringify(pullRequest);
      if (before?.url === pullRequest.url && before.state === pullRequest.state && before.headBranch === pullRequest.headBranch && before.headRepo === pullRequest.headRepo) {
        this.db.prepare('UPDATE handoffs SET work_pr_json = ? WHERE project_id = ? AND id = ?').run(content, projectId, handoffId);
        return { ...current, workPullRequest: pullRequest };
      }
      const seq = this.appendAudit({ projectId, actorType: 'system', actorId: 'github', action: 'handoff.pull-request',
        targetKind: 'handoff', targetId: handoffId, payload: { url: pullRequest.url, state: pullRequest.state },
        summary: `Pull request for "${current.title}" is ${pullRequest.state}` });
      this.db.prepare('UPDATE handoffs SET work_pr_json = ?, version = ?, seq = ?, updated_at = ? WHERE project_id = ? AND id = ?')
        .run(content, current.version + 1, seq, nowIso(), projectId, handoffId);
      return this.getHandoff(projectId, handoffId)!;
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
      if (['in_progress', 'pending_approval', 'done'].includes(input.status)) this.requireCompletedDependencies(current.id);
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

      this.syncGraphStatus(input.projectId, 'handoff', input.handoffId, targetStatus);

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

  decideWorkspaceApproval(input: ApprovalDecisionInput, repos: readonly string[]) {
    return this.withTransaction(() => {
      const approval = this.decideApproval(input);
      const handoffs: AgentHandoff[] = [];
      if (input.decision !== 'approve' || !('contractVersion' in approval) || !approval.breaking) return { approval, handoffs };

      for (const subscription of this.listContractSubscriptions()) {
        if (subscription.sourceRepo !== input.projectId || subscription.contractName !== approval.name || !repos.includes(subscription.targetRepo)) continue;
        const contract = `${approval.name}@${approval.contractVersion}`;
        handoffs.push(this.createHandoff({
          projectId: subscription.targetRepo,
          fromProjectId: input.projectId,
          fromContractId: approval.id,
          sourcePr: approval.sourcePr,
          fromAgent: 'synapse', fromMemberId: 'synapse',
          toRole: subscription.toRole,
          title: `Adapt to ${contract}`.slice(0, 200),
          summary: `Breaking contract ${contract} was approved in ${input.projectId}. Inspect the approved contract before updating the consumer.`,
          dodChecklist: [{ item: 'Update the consumer for the approved contract', verified: false }, { item: 'Run the affected consumer tests', verified: false }],
          idempotencyKey: `contract-subscription:${approval.id}`,
        }));
      }
      return { approval, handoffs };
    });
  }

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
        this.syncGraphStatus(input.projectId, 'decision', current.id, nextStatus);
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
          this.supersedeOlderContracts(input.projectId, current.name, current.id, input.reviewer);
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
        this.syncGraphStatus(input.projectId, 'contract', current.id, nextStatus);
        return this.getContract(input.projectId, current.id)!;
      }

      // handoff
      const current = this.getHandoff(input.projectId, input.targetId);
      if (!current) throw new NotFoundError('handoff', input.targetId);
      const nextStatus: HandoffStatus = input.decision === 'approve' ? 'done' : 'rejected';
      if (nextStatus === 'done') this.requireCompletedDependencies(current.id);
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
      this.syncGraphStatus(input.projectId, 'handoff', current.id, nextStatus);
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

    const openHandoffs = this.listOpenHandoffs(projectId, 20);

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
    const like = `%${SqliteStorage.escapeLike(query.trim())}%`;
    const decisions = (
      this.db
        .prepare(
          `SELECT * FROM decisions WHERE project_id = ? AND status IN ('active', 'pending_approval')
           AND (title LIKE ? ESCAPE '\\' OR context LIKE ? ESCAPE '\\' OR decision LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapDecision(r));

    const contracts = (
      this.db
        .prepare(
          `SELECT * FROM contracts WHERE project_id = ? AND status IN ('active', 'pending_approval')
           AND (name LIKE ? ESCAPE '\\' OR schema_text LIKE ? ESCAPE '\\')
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, limit) as SqlRow[]
    ).map((r) => this.mapContract(r));

    const lessons = (
      this.db
        .prepare(
          `SELECT * FROM lessons WHERE project_id = ?
           AND (symptom LIKE ? ESCAPE '\\' OR root_cause LIKE ? ESCAPE '\\' OR resolution LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapLesson(r));

    const handoffs = (
      this.db
        .prepare(
          `SELECT * FROM handoffs WHERE project_id = ?
           AND (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR to_role LIKE ? ESCAPE '\\')
           ORDER BY seq DESC LIMIT ?`,
        )
        .all(projectId, like, like, like, limit) as SqlRow[]
    ).map((r) => this.mapHandoff(r));

    return { decisions, contracts, lessons, handoffs };
  }

  // ---- Insights ----

  recordWarning(projectId: string, memberId: string, file: string, holders: string[]): void {
    this.withTransaction(() => {
      this.appendAudit({
        projectId,
        actorType: 'system',
        actorId: memberId,
        action: 'guard.warned',
        targetKind: 'file',
        targetId: file,
        payload: { holders },
        summary: `${memberId} was warned before editing ${file}, held by ${holders.join(', ')}`.slice(0, 500),
      });
    });
  }

  getStats(projectId: string): TeamStats {
    const warned = this.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE project_id = ? AND action = 'guard.warned'")
      .get(projectId) as SqlRow;
    const wait = this.db
      .prepare(
        `SELECT COUNT(*) AS n, AVG((julianday(a.timestamp) - julianday(t.created_at)) * 1440) AS minutes
         FROM audit_events a
         JOIN (SELECT id, created_at FROM decisions UNION ALL SELECT id, created_at FROM contracts) t
           ON t.id = a.target_id
         WHERE a.project_id = ? AND a.action IN ('approval.approve', 'approval.reject')`,
      )
      .get(projectId) as SqlRow;
    return {
      warnings: Number(warned.n),
      decided: Number(wait.n),
      averageWaitMinutes: Math.round(Number(wait.minutes ?? 0)),
    };
  }

  getActivity(projectId: string, sinceIso: string): TeamActivity {
    const rows = this.db
      .prepare('SELECT member_id, branch, files_json FROM wip_claims WHERE project_id = ? AND updated_at >= ? ORDER BY seq')
      .all(projectId, sinceIso) as SqlRow[];
    const members = new Map<string, { files: Set<string>; branches: Set<string> }>();
    for (const r of rows) {
      const entry = members.get(String(r.member_id)) ?? { files: new Set(), branches: new Set() };
      for (const f of JSON.parse(String(r.files_json)) as string[]) entry.files.add(f);
      entry.branches.add(String(r.branch));
      members.set(String(r.member_id), entry);
    }
    const count = (action: string) =>
      Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS n FROM audit_events WHERE project_id = ? AND action = ? AND timestamp >= ?')
            .get(projectId, action, sinceIso) as SqlRow
        ).n,
      );
    return {
      members: [...members].map(([memberId, m]) => ({ memberId, files: [...m.files], branches: [...m.branches] })),
      warnings: count('guard.warned'),
      approved: count('approval.approve'),
      rejected: count('approval.reject'),
      lessons: count('lesson.shared'),
    };
  }

  getHubState(projectId: string, key: string): string | undefined {
    const row = this.db
      .prepare('SELECT value FROM hub_state WHERE project_id = ? AND key = ?')
      .get(projectId, key) as SqlRow | undefined;
    return row && String(row.value);
  }

  listWeeklyFileActivity(projectId: string, since: string, until: string): ReturnType<StoragePort['listWeeklyFileActivity']> {
    const rows = this.db.prepare(`
      WITH warnings AS (
        SELECT target_id AS file, COUNT(*) AS total FROM audit_events
        WHERE project_id = ? AND action = 'guard.warned' AND timestamp >= ? AND timestamp <= ?
        GROUP BY target_id
      ), completions AS (
        SELECT file, COUNT(*) AS total,
          AVG(MAX(0, unixepoch(reserved_at) - unixepoch(enqueued_at))) AS average,
          MAX(MAX(0, unixepoch(reserved_at) - unixepoch(enqueued_at))) AS longest
        FROM file_queue_completions WHERE project_id = ? AND reserved_at >= ? AND reserved_at <= ? GROUP BY file
      ), waiting AS (
        SELECT file, COUNT(*) AS total, unixepoch(?) - unixepoch(MIN(enqueued_at)) AS oldest
        FROM file_queue q JOIN members m ON m.id = q.member_id
        WHERE q.project_id = ? AND (enqueued_at IS NULL OR enqueued_at <= ?)
          AND (offer_until IS NULL OR offer_until > ?) AND m.revoked_at IS NULL
        GROUP BY file
      ), paths AS (
        SELECT file FROM warnings UNION SELECT file FROM completions UNION SELECT file FROM waiting
      )
      SELECT paths.file, warnings.total AS warnings, completions.total AS completed,
        completions.average, completions.longest, waiting.total AS waiting, waiting.oldest
      FROM paths LEFT JOIN warnings USING (file) LEFT JOIN completions USING (file) LEFT JOIN waiting USING (file)
    `).all(projectId, since, until, projectId, since, until, until, projectId, until, until) as SqlRow[];
    return rows.map((row) => ({
      file: String(row.file), overlapWarnings: Number(row.warnings ?? 0), completedWaits: Number(row.completed ?? 0),
      averageWaitSeconds: row.average == null ? null : Math.round(Number(row.average)),
      longestWaitSeconds: row.longest == null ? null : Number(row.longest),
      waitingNow: Number(row.waiting ?? 0), oldestCurrentWaitSeconds: row.oldest == null ? null : Number(row.oldest),
    }));
  }

  recentNoticeEvents(projectId: string, sinceIso: string) {
    const rows = this.db.prepare(`SELECT seq, timestamp, summary FROM audit_events WHERE project_id = ? AND timestamp >= ?
      AND ${NOTICE_ACTIONS} ORDER BY timestamp DESC, seq DESC LIMIT 8`).all(projectId, sinceIso) as SqlRow[];
    return rows.map((row) => ({ seq: Number(row.seq), timestamp: String(row.timestamp), summary: String(row.summary) }));
  }

  noticeDigest(projectId: string, sinceIso: string, untilIso: string) {
    const rows = this.db.prepare(`SELECT action, COUNT(*) AS count FROM audit_events WHERE project_id = ? AND timestamp >= ?
      AND timestamp < ? AND ${NOTICE_ACTIONS} GROUP BY action ORDER BY action`).all(projectId, sinceIso, untilIso) as SqlRow[];
    return rows.map((row) => ({ action: String(row.action), count: Number(row.count) }));
  }

  setHubState(projectId: string, key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO hub_state (project_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(projectId, key, value);
  }

  exportAudit(projectId: string): AuditEvent[] {
    const out: AuditEvent[] = [];
    let since = 0;
    for (;;) {
      const page = this.listAuditEvents(projectId, since, 200);
      const fresh = page.filter((e) => e.seq > since);
      if (fresh.length === 0) return out.sort((a, b) => a.seq - b.seq);
      out.push(...fresh);
      since = Math.max(...fresh.map((e) => e.seq));
    }
  }

  backupTo(file: string): void {
    this.db.prepare('VACUUM INTO ?').run(file);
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
    return this.upsertGraphNodeInternal({
      projectId,
      scope,
      kind: 'file',
      refId: filePath,
      label: filePath,
      metadata: {},
    });
  }

  private upsertGraphNodeInternal(node: Omit<GraphNode, 'id' | 'updatedAt'>): GraphNode {
    const updatedAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO graph_nodes (id, project_id, scope, kind, ref_id, label, metadata_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, kind, ref_id) DO UPDATE SET
           label = excluded.label,
           metadata_json = json_patch(graph_nodes.metadata_json, excluded.metadata_json),
           updated_at = excluded.updated_at`,
      )
      .run(
        this.nodeId(node.projectId, node.kind, node.refId),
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
    const digest = createHash('sha1')
      .update(`${projectId}\u0000${fromId}\u0000${toId}\u0000${relation}`)
      .digest('hex');
    const id = `edge_${digest.slice(0, 16)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO graph_edges (id, project_id, from_id, to_id, relation, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, fromId, toId, relation, createdAt);
    return { id, projectId, fromId, toId, relation, createdAt };
  }

  upsertGraphNode(node: Omit<GraphNode, 'id' | 'updatedAt'>): GraphNode {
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

  /**
   * Deterministic node-level BFS (each node visited once), so dense graphs cannot explode
   * combinatorially. Inactive nodes (rejected / superseded / archived) are skipped and not
   * traversed through unless `includeInactive` is set. Results are capped by `limit`.
   */
  getBlastRadius(
    projectId: string,
    nodeId: string,
    maxDepth = 2,
    options: BlastRadiusOptions = {},
  ): BlastRadiusResult {
    const clampedDepth = Math.min(Math.max(1, maxDepth), 3);
    const limit = Math.min(Math.max(1, options.limit ?? 100), 500);
    const includeInactive = options.includeInactive ?? false;
    const inactive = INACTIVE_GRAPH_STATUSES as readonly string[];

    const neighbors = this.db.prepare(
      `SELECT e.relation AS via_relation, n.*
       FROM graph_edges e
       JOIN graph_nodes n
         ON n.project_id = e.project_id
        AND n.id = CASE WHEN e.from_id = ? THEN e.to_id ELSE e.from_id END
       WHERE e.project_id = ? AND (e.from_id = ? OR e.to_id = ?)
       ORDER BY n.kind ASC, n.id ASC, e.relation ASC`,
    );

    const visited = new Set<string>([nodeId]);
    const impacted: BlastRadiusItem[] = [];
    let frontier = [nodeId];
    let truncated = false;

    traversal: for (let depth = 1; depth <= clampedDepth && frontier.length > 0; depth += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const row of neighbors.all(current, projectId, current, current) as SqlRow[]) {
          const id = String(row.id);
          if (visited.has(id)) continue;
          visited.add(id);
          const node = this.mapGraphNode(row);
          const status = typeof node.metadata.status === 'string' ? node.metadata.status : 'active';
          if (!includeInactive && inactive.includes(status)) continue;
          if (impacted.length >= limit) {
            truncated = true;
            break traversal;
          }
          impacted.push({ node, depth, viaRelation: String(row.via_relation) as GraphEdgeRelation });
          next.push(id);
        }
      }
      frontier = next;
    }

    return { rootNodeId: nodeId, maxDepth: clampedDepth, impacted, truncated };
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
      symbols: r.symbols_json ? (JSON.parse(String(r.symbols_json)) as Record<string, string[]>) : undefined,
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
      sourcePr: r.source_pr ? String(r.source_pr) : undefined,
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
      fromProjectId: r.from_project_id ? String(r.from_project_id) : undefined,
      fromContractId: r.from_contract_id ? String(r.from_contract_id) : undefined,
      sourcePr: r.source_pr ? String(r.source_pr) : undefined,
      sprintId: String(r.sprint_id),
      storyRef: r.story_ref ? String(r.story_ref) : undefined,
      fromAgent: String(r.from_agent),
      fromMemberId: String(r.from_member_id),
      toRole: String(r.to_role),
      toAgentId: r.to_agent_id ? String(r.to_agent_id) : undefined,
      assignee: r.assignee_id ? { id: String(r.assignee_id), name: String(r.assignee_name) } : undefined,
      workBranch: r.work_branch ? String(r.work_branch) : undefined,
      checkpoint: r.checkpoint_json ? JSON.parse(String(r.checkpoint_json)) as AgentHandoff['checkpoint'] : undefined,
      workPullRequest: r.work_pr_json ? JSON.parse(String(r.work_pr_json)) as AgentHandoff['workPullRequest'] : undefined,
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
