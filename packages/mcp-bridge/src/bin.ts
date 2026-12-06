#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SynapseConfigSchema } from '@synapse-mcp/core';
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
    token: process.env.SYNAPSE_TOKEN ?? 'synapse-dev-token-change-me',
    privacyMode: process.env.SYNAPSE_PRIVACY_MODE ?? 'metadata-only',
    workflowProfile: process.env.SYNAPSE_WORKFLOW_PROFILE ?? 'balanced',
  });
}

async function main() {
  const repoRoot = process.env.SYNAPSE_REPO_ROOT ?? process.cwd();
  const cfg = loadConfig(repoRoot);

  const bridge = new BridgeService({
    repoRoot,
    projectId: cfg.projectId,
    hubUrl: process.env.SYNAPSE_HUB_URL ?? cfg.hubUrl,
    token: process.env.SYNAPSE_TOKEN ?? cfg.token,
    memberId: process.env.SYNAPSE_MEMBER_ID ?? os.userInfo().username,
    agentId: process.env.SYNAPSE_AGENT_ID ?? `agent-${os.userInfo().username}`,
    role: process.env.SYNAPSE_AGENT_ROLE ?? 'developer',
    privacyMode: cfg.privacyMode,
    defaultSprintId: cfg.defaultSprintId,
  });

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
