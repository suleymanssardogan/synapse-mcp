#!/usr/bin/env node
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { PrivacyMode, WorkflowProfile } from '@synapse-mcp/core';
import { createHubServer } from './app.js';
import { notifierFromEnv } from './notify.js';
import { parseSummaryTime } from './summary.js';

const port = Number.parseInt(process.env.SYNAPSE_PORT ?? '4747', 10);
const host = process.env.SYNAPSE_HOST ?? '127.0.0.1';
const dbPath = process.env.SYNAPSE_DB_PATH ?? './.synapse/hub.db';
const agentToken = process.env.SYNAPSE_AGENT_TOKEN ?? '';
const adminToken = process.env.SYNAPSE_ADMIN_TOKEN ?? '';
const projectId = process.env.SYNAPSE_PROJECT_ID ?? 'default-project';
const privacyMode = (process.env.SYNAPSE_PRIVACY_MODE ?? 'metadata-only') as PrivacyMode;
const workflowProfile = (process.env.SYNAPSE_WORKFLOW_PROFILE ?? 'balanced') as WorkflowProfile;

if (!agentToken || !adminToken) {
  console.error(
    'Fatal: SYNAPSE_AGENT_TOKEN and SYNAPSE_ADMIN_TOKEN environment variables must be set (min 16 chars, distinct).',
  );
  process.exit(1);
}

const storage = new SqliteStorage(dbPath);
const app = createHubServer({
  storage,
  agentToken,
  adminToken,
  projectId,
  privacyMode,
  workflowProfile,
  logger: true,
  notify: notifierFromEnv(),
  dailySummaryAt: parseSummaryTime(process.env.SYNAPSE_DAILY_SUMMARY),
});

app.listen({ port, host }).then(() => {
  console.error(
    `Synapse Hub listening on http://${host}:${port} (project=${projectId}, profile=${workflowProfile}, privacy=${privacyMode})`,
  );
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
