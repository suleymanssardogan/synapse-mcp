import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { MIGRATIONS, SqliteStorage } from '@synapse-mcp/storage-sqlite';

it('imports the saved card from older databases once and keeps its original timestamp', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-card-migration-'));
  const file = path.join(directory, 'workspace.db');
  const savedAt = '2026-12-25T12:00:00.000Z';
  const checkpoint = { savedAt, savedBy: 'owner', branch: 'feature/checkout', nextStep: 'Run tests', decisions: [], files: [], tests: [] };
  try {
    const legacy = new DatabaseSync(file);
    try {
      for (const migration of MIGRATIONS.filter((item) => item.version <= 17)) {
        legacy.exec(migration.sql);
        legacy.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(migration.version, savedAt);
      }
      legacy.prepare(`INSERT INTO handoffs (id, project_id, sprint_id, from_agent, from_member_id, to_role, title,
        summary, status, seq, created_at, updated_at, checkpoint_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('handoff-1', 'web', 'sprint', 'agent', 'owner', 'developer', 'Update checkout', 'Run tests', 'in_progress', 1, savedAt, savedAt,
          JSON.stringify(checkpoint));
    } finally { legacy.close(); }
    for (let i = 0; i < 2; i++) {
      const storage = new SqliteStorage(file);
      try {
        expect(storage.listHandoffCheckpointRevisions('web', 'handoff-1', 10)).toEqual([{ revision: 1, checkpoint }]);
        expect(storage.listHandoffCheckpointRevisions('api', 'handoff-1', 10)).toEqual([]);
      } finally { storage.close(); }
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
