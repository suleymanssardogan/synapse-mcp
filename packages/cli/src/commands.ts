import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  AuditEvent,
  PrivacyMode,
  PulseData,
  SynapseConfig,
  SynapseConfigSchema,
  WorkflowProfile,
} from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer } from '@synapse-mcp/server';
import { IdeAdapter, generateMcpConfigSnippet, writeIdeAdapters } from './adapters.js';

export function loadSynapseConfig(cwd: string): SynapseConfig {
  const cfgPath = path.join(cwd, '.synapse.json');
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`No .synapse.json found in ${cwd}. Run "synapse init" first.`);
  }
  return SynapseConfigSchema.parse(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
}

async function hubFetch<T>(
  cfg: SynapseConfig,
  method: 'GET' | 'POST',
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(`Hub HTTP ${res.status}: ${data.message ?? text}`);
  }
  return data as T;
}

export interface InitOptions {
  cwd: string;
  projectId?: string;
  hubUrl?: string;
  token?: string;
  privacyMode?: PrivacyMode;
  workflowProfile?: WorkflowProfile;
  adapters?: IdeAdapter[];
}

export function runInit(opts: InitOptions): {
  configPath: string;
  writtenAdapters: string[];
  mcpConfig: Record<string, unknown>;
} {
  const projectId = opts.projectId ?? path.basename(opts.cwd);
  const config: SynapseConfig = SynapseConfigSchema.parse({
    schemaVersion: 1,
    projectId,
    hubUrl: opts.hubUrl ?? 'http://127.0.0.1:4747',
    token: opts.token ?? `syn_${randomBytes(16).toString('hex')}`,
    privacyMode: opts.privacyMode ?? 'metadata-only',
    workflowProfile: opts.workflowProfile ?? 'balanced',
    defaultSprintId: 'sprint-1',
    defaultWipTtlSeconds: 1800,
  });

  const configPath = path.join(opts.cwd, '.synapse.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const adapters = opts.adapters ?? ['agents-md', 'cursor', 'claude', 'copilot'];
  const writtenAdapters = writeIdeAdapters(opts.cwd, adapters, {
    projectId: config.projectId,
    workflowProfile: config.workflowProfile,
    privacyMode: config.privacyMode,
  });

  const mcpConfig = generateMcpConfigSnippet(opts.cwd);
  return { configPath, writtenAdapters, mcpConfig };
}

export async function runHubStart(opts: { cwd: string; host?: string; port?: number; dbPath?: string }) {
  const cfg = loadSynapseConfig(opts.cwd);
  const synDir = path.join(opts.cwd, '.synapse');
  fs.mkdirSync(synDir, { recursive: true });
  const dbPath = opts.dbPath ?? path.join(synDir, 'hub.db');
  const storage = new SqliteStorage(dbPath);
  const app = createHubServer({
    storage,
    token: cfg.token,
    projectId: cfg.projectId,
    privacyMode: cfg.privacyMode,
    workflowProfile: cfg.workflowProfile,
    logger: true,
  });

  const url = new URL(cfg.hubUrl);
  const host = opts.host ?? url.hostname;
  const port = opts.port ?? (url.port ? Number.parseInt(url.port, 10) : 4747);
  await app.listen({ host, port });
  return { app, storage, host, port };
}

export async function runStatus(cwd: string): Promise<PulseData> {
  const cfg = loadSynapseConfig(cwd);
  return hubFetch<PulseData>(cfg, 'GET', '/api/v1/pulse?sinceSeq=0');
}

export async function runApproval(opts: {
  cwd: string;
  targetKind: 'decision' | 'contract' | 'handoff';
  targetId: string;
  decision: 'approve' | 'reject';
  reviewer?: string;
  reason?: string;
}): Promise<unknown> {
  const cfg = loadSynapseConfig(opts.cwd);
  return hubFetch(cfg, 'POST', `/api/v1/approvals/${opts.targetId}/decide`, {
    targetKind: opts.targetKind,
    decision: opts.decision,
    reviewer: opts.reviewer ?? os.userInfo().username,
    reason: opts.reason,
  });
}

export async function runAudit(cwd: string, limit = 25): Promise<AuditEvent[]> {
  const cfg = loadSynapseConfig(cwd);
  return hubFetch<AuditEvent[]>(cfg, 'GET', `/api/v1/audit?limit=${limit}`);
}

export async function runDoctor(cwd: string): Promise<{ ok: boolean; checks: Array<{ name: string; pass: boolean; detail: string }> }> {
  const checks: Array<{ name: string; pass: boolean; detail: string }> = [];

  let cfg: SynapseConfig | undefined;
  try {
    cfg = loadSynapseConfig(cwd);
    checks.push({ name: 'config', pass: true, detail: `.synapse.json valid (project=${cfg.projectId}, profile=${cfg.workflowProfile})` });
  } catch (err) {
    checks.push({ name: 'config', pass: false, detail: err instanceof Error ? err.message : String(err) });
  }

  const hasAgentsMd = fs.existsSync(path.join(cwd, 'AGENTS.md'));
  checks.push({
    name: 'harness-rules',
    pass: hasAgentsMd,
    detail: hasAgentsMd ? 'AGENTS.md present' : 'AGENTS.md missing (run synapse init)',
  });

  if (cfg) {
    try {
      const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/health`);
      checks.push({
        name: 'hub-health',
        pass: res.ok,
        detail: res.ok ? `Hub reachable at ${cfg.hubUrl}` : `Hub returned HTTP ${res.status}`,
      });
    } catch {
      checks.push({
        name: 'hub-health',
        pass: false,
        detail: `Hub unreachable at ${cfg.hubUrl} (run "synapse hub start")`,
      });
    }
  }

  return { ok: checks.every((c) => c.pass), checks };
}
