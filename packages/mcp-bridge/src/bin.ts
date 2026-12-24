#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SynapseConfigSchema, SynapseCredentialsSchema } from '@synapse-mcp/core';
import { BridgeService } from './bridge-service.js';
import { createSynapseMcpServer } from './mcp-server.js';

function loadConfig(repoRoot: string) {
  const cfgPath = path.join(repoRoot, '.synapse.json');
  if (fs.existsSync(cfgPath)) {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return SynapseConfigSchema.parse(raw);
  }
  return SynapseConfigSchema.parse({
    schemaVersion: 1,
    projectId: process.env.SYNAPSE_PROJECT_ID ?? path.basename(repoRoot),
    hubUrl: process.env.SYNAPSE_HUB_URL ?? 'http://127.0.0.1:4747',
    privacyMode: process.env.SYNAPSE_PRIVACY_MODE ?? 'metadata-only',
    workflowProfile: process.env.SYNAPSE_WORKFLOW_PROFILE ?? 'balanced',
  });
}

function loadAgentToken(projectId: string, workspaceId?: string): string {
  const fromEnv = process.env.SYNAPSE_AGENT_TOKEN ?? process.env.SYNAPSE_TOKEN;
  if (fromEnv) return fromEnv;

  const home = process.env.SYNAPSE_HOME ?? path.join(os.homedir(), '.synapse');
  const safeId = projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const credFile = workspaceId
    ? path.join(home, 'workspaces', `${workspaceId}.json`)
    : path.join(home, 'credentials', `${safeId}.json`);
  if (fs.existsSync(credFile)) {
    const creds = SynapseCredentialsSchema.parse(JSON.parse(fs.readFileSync(credFile, 'utf8')));
    return creds.agentToken;
  }
  throw new Error(
    `No agent token found for project "${projectId}". Set SYNAPSE_AGENT_TOKEN or run "synapse init".`,
  );
}

async function main() {
  const repoRoot = process.env.SYNAPSE_REPO_ROOT ?? process.cwd();
  const cfg = loadConfig(repoRoot);
  const token = loadAgentToken(cfg.projectId, cfg.workspaceId);
  const agentId = process.env.SYNAPSE_AGENT_ID ?? `agent-${os.userInfo().username}`;

  const bridge = new BridgeService({
    repoRoot,
    projectId: cfg.projectId,
    hubUrl: process.env.SYNAPSE_HUB_URL ?? cfg.hubUrl,
    token,
    memberId: process.env.SYNAPSE_MEMBER_ID ?? os.userInfo().username,
    agentId,
    sessionKey: cfg.workspaceId ? `${cfg.workspaceId}-${cfg.projectId}-${agentId}` : undefined,
    role: process.env.SYNAPSE_AGENT_ROLE ?? 'developer',
    privacyMode: cfg.privacyMode,
    defaultSprintId: cfg.defaultSprintId,
  });

  const cleanup = () => {
    bridge.close();
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('exit', cleanup);

  const server = createSynapseMcpServer(bridge);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Strictly log to stderr so stdout remains clean for MCP JSON-RPC
  process.stderr.write(`[synapse-mcp] Bridge started (project=${cfg.projectId}, session=${bridge.getSessionId()})\n`);
}

main().catch((err) => {
  process.stderr.write(`[synapse-mcp] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
