#!/usr/bin/env node
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { PrivacyMode, WorkflowProfile } from '@synapse-mcp/core';
import { createHubServer } from './app.js';

const port = Number.parseInt(process.env.SYNAPSE_PORT ?? '4747', 10);
const host = process.env.SYNAPSE_HOST ?? '127.0.0.1';
const dbPath = process.env.SYNAPSE_DB_PATH ?? './.synapse/hub.db';
const token = process.env.SYNAPSE_TOKEN ?? 'synapse-dev-token-change-me';
const projectId = process.env.SYNAPSE_PROJECT_ID ?? 'default-project';
const privacyMode = (process.env.SYNAPSE_PRIVACY_MODE ?? 'metadata-only') as PrivacyMode;
const workflowProfile = (process.env.SYNAPSE_WORKFLOW_PROFILE ?? 'balanced') as WorkflowProfile;

const storage = new SqliteStorage(dbPath);
const app = createHubServer({
  storage,
  token,
  projectId,
  privacyMode,
  workflowProfile,
  logger: true,
});

app.listen({ port, host }).then(() => {
  console.error(`Synapse Hub listening on http://${host}:${port} (project=${projectId}, profile=${workflowProfile}, privacy=${privacyMode})`);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
