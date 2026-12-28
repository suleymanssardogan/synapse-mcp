export const MIGRATION_001_INIT = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (project_id, session_id)
);

CREATE TABLE IF NOT EXISTS wip_claims (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  sprint_id TEXT NOT NULL,
  story_ref TEXT,
  branch TEXT NOT NULL,
  files_json TEXT NOT NULL,
  intent TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wip_project_status ON wip_claims(project_id, status);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sprint_id TEXT NOT NULL,
  story_ref TEXT,
  title TEXT NOT NULL,
  context TEXT NOT NULL,
  decision TEXT NOT NULL,
  consequences TEXT,
  related_files_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  proposed_by TEXT NOT NULL,
  approved_by TEXT,
  rejection_reason TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_project_status ON decisions(project_id, status);

CREATE TABLE IF NOT EXISTS contracts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sprint_id TEXT NOT NULL,
  story_ref TEXT,
  name TEXT NOT NULL,
  contract_version TEXT NOT NULL,
  kind TEXT NOT NULL,
  breaking INTEGER NOT NULL DEFAULT 0,
  schema_text TEXT NOT NULL,
  related_files_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  proposed_by TEXT NOT NULL,
  approved_by TEXT,
  rejection_reason TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contracts_project_status ON contracts(project_id, status);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sprint_id TEXT NOT NULL,
  story_ref TEXT,
  from_agent TEXT NOT NULL,
  from_member_id TEXT NOT NULL,
  to_role TEXT NOT NULL,
  to_agent_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  snippet TEXT,
  related_files_json TEXT NOT NULL DEFAULT '[]',
  dod_checklist_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  approved_by TEXT,
  rejection_reason TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoffs_project_status ON handoffs(project_id, status);

CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'team',
  author_id TEXT NOT NULL,
  symptom TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  resolution TEXT NOT NULL,
  snippet TEXT,
  related_files_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  seq INTEGER NOT NULL,
  idempotency_key TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lessons_project ON lessons(project_id);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  session_id TEXT,
  action TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_project_seq ON audit_events(project_id, seq);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  project_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, entity_kind, idem_key)
);

CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  label TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_project ON graph_nodes(project_id, kind);

CREATE TABLE IF NOT EXISTS graph_edges (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, from_id, to_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_graph_edges_from ON graph_edges(project_id, from_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_to ON graph_edges(project_id, to_id);
`;

// Store each claim's own TTL so session heartbeats refresh it without overwriting it.
export const MIGRATION_002_WIP_TTL = `
ALTER TABLE wip_claims ADD COLUMN ttl_seconds INTEGER NOT NULL DEFAULT 1800;
`;

// Per-member agent keys and one-time invite codes. Only SHA-256 hashes are stored.
export const MIGRATION_003_MEMBERS = `
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_active_name
  ON members(project_id, name) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
`;

// Functions touched per file, as JSON. NULL means the claim covers whole files.
export const MIGRATION_004_WIP_SYMBOLS = `
ALTER TABLE wip_claims ADD COLUMN symbols_json TEXT;
`;

// Who is waiting for which file, and small values the hub keeps across restarts.
export const MIGRATION_005_WAITS = `
CREATE TABLE IF NOT EXISTS file_waits (
  project_id TEXT NOT NULL,
  file TEXT NOT NULL,
  member_id TEXT NOT NULL,
  symbols_json TEXT,
  created_at TEXT NOT NULL,
  freed_at TEXT,
  notified_at TEXT,
  PRIMARY KEY (project_id, file, member_id)
);

CREATE TABLE IF NOT EXISTS hub_state (
  project_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (project_id, key)
);
`;

export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  { version: 1, sql: MIGRATION_001_INIT },
  { version: 2, sql: MIGRATION_002_WIP_TTL },
  { version: 3, sql: MIGRATION_003_MEMBERS },
  { version: 4, sql: MIGRATION_004_WIP_SYMBOLS },
  { version: 5, sql: MIGRATION_005_WAITS },
  { version: 6, sql: 'ALTER TABLE handoffs ADD COLUMN from_project_id TEXT;' },
  { version: 7, sql: `
    ALTER TABLE contracts ADD COLUMN source_pr TEXT;
    ALTER TABLE handoffs ADD COLUMN source_pr TEXT;
    ALTER TABLE handoffs ADD COLUMN from_contract_id TEXT;
    CREATE TABLE contract_subscriptions (
      source_repo TEXT NOT NULL,
      contract_name TEXT NOT NULL,
      target_repo TEXT NOT NULL,
      to_role TEXT NOT NULL,
      PRIMARY KEY (source_repo, contract_name, target_repo)
    );
  ` },
  { version: 8, sql: `
    CREATE INDEX idx_contracts_source_pr ON contracts(project_id, source_pr);
    CREATE INDEX idx_handoffs_source_pr ON handoffs(from_project_id, source_pr);
  ` },
  { version: 9, sql: `
    CREATE TABLE hook_observations (
      project_id TEXT NOT NULL,
      member_key TEXT NOT NULL,
      member_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      client TEXT NOT NULL,
      event TEXT NOT NULL,
      strict INTEGER NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY(project_id, member_key, agent_id, client)
    );
  ` },
  { version: 10, sql: `
    ALTER TABLE handoffs ADD COLUMN assignee_id TEXT;
    ALTER TABLE handoffs ADD COLUMN assignee_name TEXT;
  ` },
  { version: 11, sql: `
    CREATE TABLE file_queue (
      id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      file TEXT NOT NULL,
      member_id TEXT NOT NULL REFERENCES members(id),
      offer_until TEXT,
      UNIQUE(project_id, file, member_id)
    );
    CREATE INDEX idx_file_queue_order ON file_queue(project_id, file, id);
  ` },
  { version: 12, sql: 'ALTER TABLE handoffs ADD COLUMN work_branch TEXT;' },
  { version: 13, sql: 'CREATE INDEX idx_audit_project_timestamp ON audit_events(project_id, timestamp);' },
  { version: 14, sql: 'ALTER TABLE handoffs ADD COLUMN checkpoint_json TEXT;' },
  { version: 15, sql: 'ALTER TABLE handoffs ADD COLUMN work_pr_json TEXT;' },
  { version: 16, sql: 'ALTER TABLE file_queue ADD COLUMN enqueued_at TEXT;' },
  { version: 17, sql: `
    CREATE TABLE handoff_dependencies (
      handoff_id TEXT NOT NULL REFERENCES handoffs(id),
      prerequisite_id TEXT NOT NULL REFERENCES handoffs(id),
      PRIMARY KEY(handoff_id, prerequisite_id),
      CHECK(handoff_id != prerequisite_id)
    );
    CREATE INDEX idx_handoff_dependents ON handoff_dependencies(prerequisite_id, handoff_id);
  ` },
  { version: 18, sql: `
    CREATE TABLE handoff_checkpoint_revisions (
      revision INTEGER PRIMARY KEY,
      handoff_id TEXT NOT NULL REFERENCES handoffs(id),
      checkpoint_json TEXT NOT NULL
    );
    CREATE INDEX idx_handoff_checkpoint_history ON handoff_checkpoint_revisions(handoff_id, revision DESC);
    INSERT INTO handoff_checkpoint_revisions (handoff_id, checkpoint_json)
      SELECT id, checkpoint_json FROM handoffs WHERE checkpoint_json IS NOT NULL;
  ` },
  { version: 19, sql: `
    CREATE TABLE wip_file_releases (
      project_id TEXT NOT NULL,
      file TEXT NOT NULL,
      member_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      released_at TEXT NOT NULL
    );
    CREATE INDEX idx_wip_file_releases ON wip_file_releases(project_id, file, released_at);
  ` },
  { version: 20, sql: `
    CREATE TABLE checkout_setup (
      project_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      checkout_id TEXT NOT NULL,
      tools_json TEXT NOT NULL,
      verified_at TEXT NOT NULL,
      first_client TEXT,
      first_hook_at TEXT,
      PRIMARY KEY(project_id, member_id, checkout_id)
    );
  ` },
  { version: 21, sql: `
    CREATE TABLE file_queue_completions (
      project_id TEXT NOT NULL,
      file TEXT NOT NULL,
      enqueued_at TEXT NOT NULL,
      reserved_at TEXT NOT NULL
    );
    CREATE INDEX idx_queue_completions_project_time ON file_queue_completions(project_id, reserved_at);
  ` },
];
