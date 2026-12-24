import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  AuditEvent,
  CascadeDecisionEngine,
  HttpDecisionEngine,
  PrivacyMode,
  PulseData,
  SynapseConfig,
  SynapseConfigSchema,
  SynapseCredentials,
  SynapseCredentialsSchema,
  WorkflowProfile,
  WorkspaceIdSchema,
} from '@synapse-mcp/core';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import { createHubServer, notifierFromEnv, parseSummaryTime } from '@synapse-mcp/server';
import { buildTeamPackage } from './package.js';
import { IdeAdapter, bridgeServer, generateMcpConfigSnippet, writeIdeAdapters } from './adapters.js';
import { HookTool } from './hook-events.js';
import { ToolCheck, checkToolSetup } from './tools.js';

export function synapseHomeDir(): string {
  return process.env.SYNAPSE_HOME ?? path.join(os.homedir(), '.synapse');
}

export function credentialsPath(projectId: string, workspaceId?: string): string {
  if (workspaceId) return path.join(synapseHomeDir(), 'workspaces', `${WorkspaceIdSchema.parse(workspaceId)}.json`);
  const safeId = projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(synapseHomeDir(), 'credentials', `${safeId}.json`);
}

export function loadCredentials(projectId: string, workspaceId?: string): SynapseCredentials | undefined {
  const credFile = credentialsPath(projectId, workspaceId);
  if (!fs.existsSync(credFile)) return undefined;
  return SynapseCredentialsSchema.parse(JSON.parse(fs.readFileSync(credFile, 'utf8')));
}

export function saveCredentials(projectId: string, creds: SynapseCredentials, workspaceId?: string): string {
  const parsed = SynapseCredentialsSchema.parse(creds);
  const credFile = credentialsPath(projectId, workspaceId);
  fs.mkdirSync(path.dirname(credFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credFile, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(credFile, 0o600);
  return credFile;
}

export function loadSynapseConfig(cwd: string): SynapseConfig {
  const cfgPath = path.join(cwd, '.synapse.json');
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`No .synapse.json found in ${cwd}. Run "synapse init" first.`);
  }
  return SynapseConfigSchema.parse(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
}

export function ensureGitignoreEntry(cwd: string, entry: string): void {
  const gitignorePath = path.join(cwd, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  if (lines.some((line) => line.trim() === entry)) {
    return;
  }
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(gitignorePath, `${existing}${prefix}${entry}\n`, 'utf8');
}

export function resolveToken({ projectId, workspaceId }: Pick<SynapseConfig, 'projectId' | 'workspaceId'>, requiredRole: 'agent' | 'admin'): string {
  const creds = loadCredentials(projectId, workspaceId);
  if (requiredRole === 'admin') {
    const token = process.env.SYNAPSE_ADMIN_TOKEN ?? creds?.adminToken;
    if (!token) {
      throw new Error(
        `Human admin token required for project "${projectId}". Set SYNAPSE_ADMIN_TOKEN or initialize as project admin.`,
      );
    }
    return token;
  }
  const token = process.env.SYNAPSE_AGENT_TOKEN ?? creds?.agentToken ?? process.env.SYNAPSE_ADMIN_TOKEN ?? creds?.adminToken;
  if (!token) {
    throw new Error(
      `No credentials found for project "${projectId}". Run "synapse init" or set SYNAPSE_AGENT_TOKEN.`,
    );
  }
  return token;
}

async function hubFetch<T>(
  cfg: SynapseConfig,
  token: string,
  method: 'GET' | 'POST',
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    throw new Error(`Hub HTTP ${res.status}: ${String(data.message ?? text)}`);
  }
  return data as T;
}

export interface InitOptions {
  cwd: string;
  projectId?: string;
  hubUrl?: string;
  /** Provide an existing shared agent token when joining a team project (omits adminToken). */
  agentToken?: string;
  /** Provide an explicit admin token (optional; auto-generated when creating a new project). */
  adminToken?: string;
  privacyMode?: PrivacyMode;
  workflowProfile?: WorkflowProfile;
  adapters?: IdeAdapter[];
}

export function runInit(opts: InitOptions): {
  configPath: string;
  credentialsFile: string;
  writtenAdapters: string[];
  mcpConfig: Record<string, unknown>;
} {
  const projectId = opts.projectId ?? path.basename(opts.cwd);
  const config: SynapseConfig = SynapseConfigSchema.parse({
    schemaVersion: 1,
    projectId,
    hubUrl: opts.hubUrl ?? 'http://127.0.0.1:4747',
    privacyMode: opts.privacyMode ?? 'metadata-only',
    workflowProfile: opts.workflowProfile ?? 'balanced',
    defaultSprintId: 'sprint-1',
    defaultWipTtlSeconds: 1800,
  });

  // Store tokens outside the repo with 0600 permissions
  const existingCreds = loadCredentials(projectId);
  const joiningWithAgentOnly = Boolean(opts.agentToken && !opts.adminToken);
  const creds: SynapseCredentials = {
    agentToken: opts.agentToken ?? existingCreds?.agentToken ?? `syn_ag_${randomBytes(16).toString('hex')}`,
    adminToken: joiningWithAgentOnly
      ? undefined
      : (opts.adminToken ?? existingCreds?.adminToken ?? `syn_ad_${randomBytes(16).toString('hex')}`),
  };
  const credentialsFile = saveCredentials(projectId, creds);
  return { ...configureProject(opts.cwd, config, opts.adapters), credentialsFile };
}

export function configureProject(cwd: string, config: SynapseConfig, adapters: IdeAdapter[] = ['agents-md', 'cursor', 'claude', 'copilot']) {
  const configPath = path.join(cwd, '.synapse.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  ensureGitignoreEntry(cwd, '.synapse/');
  const writtenAdapters = writeIdeAdapters(cwd, adapters, {
    projectId: config.projectId,
    workspace: Boolean(config.workspaceId),
    workflowProfile: config.workflowProfile,
    privacyMode: config.privacyMode,
  });

  return { configPath, writtenAdapters, mcpConfig: generateMcpConfigSnippet(cwd) };
}

export async function runHubStart(opts: { cwd: string; host?: string; port?: number; dbPath?: string }) {
  const cfg = loadSynapseConfig(opts.cwd);
  if (cfg.workspaceId) throw new Error('Start the workspace Hub from its host directory with synapse workspace start.');
  const agentToken = resolveToken(cfg, 'agent');
  const adminToken = resolveToken(cfg, 'admin');

  const synDir = path.join(opts.cwd, '.synapse');
  fs.mkdirSync(synDir, { recursive: true });
  const dbPath = opts.dbPath ?? path.join(synDir, 'hub.db');
  const storage = new SqliteStorage(dbPath);
  const decisionEngine =
    cfg.decisionEngine?.mode === 'http' && cfg.decisionEngine.endpoint
      ? new CascadeDecisionEngine({
          model: new HttpDecisionEngine({
            endpoint: cfg.decisionEngine.endpoint,
            apiKey: process.env.SYNAPSE_DECISION_API_KEY,
            confidenceThreshold: cfg.decisionEngine.confidenceThreshold,
          }),
          confidenceThreshold: cfg.decisionEngine.confidenceThreshold,
        })
      : new CascadeDecisionEngine({
          confidenceThreshold: cfg.decisionEngine?.confidenceThreshold ?? 0.85,
        });

  const app = createHubServer({
    storage,
    agentToken,
    adminToken,
    projectId: cfg.projectId,
    privacyMode: cfg.privacyMode,
    workflowProfile: cfg.workflowProfile,
    decisionEngine,
    logger: true,
    notify: notifierFromEnv(),
    dailySummaryAt: parseSummaryTime(process.env.SYNAPSE_DAILY_SUMMARY),
    teamPackage: buildTeamPackage,
  });

  const url = new URL(cfg.hubUrl);
  const host = opts.host ?? url.hostname;
  const port = opts.port ?? (url.port ? Number.parseInt(url.port, 10) : 4747);
  await app.listen({ host, port });
  // Build the package now, so the first teammate does not wait for it.
  void app.inject({ method: 'HEAD', url: '/synapse.tgz' });
  return { app, storage, host, port };
}

export async function runInvite(cwd: string, name: string, publicUrl?: string) {
  const cfg = loadSynapseConfig(cwd);
  if (cfg.workspaceId) throw new Error('Create the invite with synapse workspace invite or from the workspace dashboard.');
  const res = await hubFetch<{ code: string; expiresAt: string; name: string }>(
    cfg,
    resolveToken(cfg, 'admin'),
    'POST',
    '/api/v1/invites',
    { name },
  );
  const url = (publicUrl ?? cfg.hubUrl).replace(/\/+$/, '');
  const args = `join ${url} ${res.code}`;
  const offersPackage = await fetch(`${cfg.hubUrl.replace(/\/+$/, '')}/synapse.tgz`, { method: 'HEAD' })
    .then((r) => r.ok)
    .catch(() => false);
  return {
    ...res,
    /** Installs and joins in one go. Missing when the hub cannot provide the package. */
    installCommand: offersPackage ? `npm install -g ${url}/synapse.tgz && synapse ${args}` : undefined,
    /** For teammates who installed the pack:team tarball, which provides `synapse`. */
    command: `synapse ${args}`,
    /** For teammates who cloned and built the repo, which does not. */
    cloneCommand: `node /path/to/synapse-mcp/packages/cli/dist/bin.js ${args}`,
  };
}

/** Joining must never overwrite a human admin token that already lives on this machine. */
function assertNotAdminMachine(projectId: string): void {
  if (loadCredentials(projectId)?.adminToken) {
    throw new Error('This machine already holds the admin key for this project. Join from a teammate\'s machine.');
  }
}

/** Redeems an invite on a teammate's machine and writes config, rules and their personal key. */
export async function runJoin(opts: { cwd: string; url: string; code: string; adapters?: IdeAdapter[] }) {
  const hubUrl = opts.url.replace(/\/+$/, '');

  // Redeeming spends the single-use code and saves the member, so refuse before that.
  const health = await fetch(`${hubUrl}/health`);
  if (!health.ok) throw new Error(`Join failed: ${hubUrl}/health returned HTTP ${health.status}. Your invite code was not used.`);
  const hub = await health.json() as { projectId: string; workspaceId?: string };
  if (hub.workspaceId) throw new Error('Use synapse workspace join for this Hub. Your invite code was not used.');
  assertNotAdminMachine(hub.projectId);

  const res = await fetch(`${hubUrl}/api/v1/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: opts.code }),
  });
  const data = (await res.json()) as {
    message?: string;
    projectId: string;
    token: string;
    member: { name: string };
    workflowProfile: WorkflowProfile;
    privacyMode: PrivacyMode;
  };
  if (!res.ok) throw new Error(`Join failed (${res.status}): ${data.message ?? 'unknown error'}`);

  // The credentials file is chosen by this answer, so check it too.
  assertNotAdminMachine(data.projectId);
  const result = runInit({
    cwd: opts.cwd,
    projectId: data.projectId,
    hubUrl: opts.url,
    agentToken: data.token,
    workflowProfile: data.workflowProfile,
    privacyMode: data.privacyMode,
    adapters: opts.adapters,
  });
  return { ...result, name: data.member.name, projectId: data.projectId };
}

/** Writes a consistent copy of the hub database, safe to run while the hub is up. */
export function runBackup(cwd: string, file?: string, db = path.join(cwd, '.synapse', 'hub.db')): string {
  if (!fs.existsSync(db)) throw new Error(`No hub database at ${db}. Run this where the hub runs.`);
  const target = path.resolve(cwd, file ?? `.synapse/backup-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  if (fs.existsSync(target)) throw new Error(`${target} already exists`);
  if (!file) fs.mkdirSync(path.dirname(target), { recursive: true });
  const storage = new SqliteStorage(db);
  try {
    storage.backupTo(target);
  } finally {
    storage.close();
  }
  return target;
}

export async function runSummary(cwd: string): Promise<string> {
  const cfg = loadSynapseConfig(cwd);
  return (await hubFetch<{ text: string }>(cfg, resolveToken(cfg, 'agent'), 'GET', '/api/v1/summary')).text;
}

export async function runStatus(cwd: string): Promise<PulseData> {
  const cfg = loadSynapseConfig(cwd);
  const token = resolveToken(cfg, 'agent');
  return hubFetch<PulseData>(cfg, token, 'GET', '/api/v1/pulse?sinceSeq=0');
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
  const adminToken = resolveToken(cfg, 'admin');
  return hubFetch(cfg, adminToken, 'POST', `/api/v1/approvals/${opts.targetId}/decide`, {
    targetKind: opts.targetKind,
    decision: opts.decision,
    reviewer: opts.reviewer ?? os.userInfo().username,
    reason: opts.reason,
  });
}

export async function runAudit(cwd: string, limit = 25): Promise<AuditEvent[]> {
  const cfg = loadSynapseConfig(cwd);
  const token = resolveToken(cfg, 'agent');
  return hubFetch<AuditEvent[]>(cfg, token, 'GET', `/api/v1/audit?limit=${limit}`);
}

async function checkMcpBridge(cwd: string, token: string): Promise<ToolCheck> {
  const server = bridgeServer(cwd);
  const client = new Client({ name: 'synapse-doctor', version: '0.1.0' });
  // Only launch Synapse's bundled bridge. The configuration checks never execute commands from client files.
  const transport = new StdioClientTransport({
    ...server,
    cwd,
    env: { ...server.env, SYNAPSE_AGENT_TOKEN: token },
    stderr: 'pipe',
  });
  try {
    await client.connect(transport, { timeout: 2500 });
    const { tools } = await client.listTools(undefined, { timeout: 2500 });
    if (!tools.some((tool) => tool.name === 'get_sprint_pulse')) throw new Error('Synapse tools missing');
    return { name: 'mcp-bridge', pass: true, detail: 'Local stdio handshake and tool discovery succeeded' };
  } catch {
    return { name: 'mcp-bridge', pass: false, detail: 'Local stdio handshake or tool discovery failed. Check your Node and Synapse installation.' };
  } finally {
    await transport.close();
  }
}

export async function runDoctor(cwd: string, tools: readonly HookTool[] = []): Promise<{ ok: boolean; checks: ToolCheck[] }> {
  const checks: ToolCheck[] = [];

  let cfg: SynapseConfig | undefined;
  try {
    cfg = loadSynapseConfig(cwd);
    checks.push({ name: 'config', pass: true, detail: `.synapse.json valid (project=${cfg.projectId}, profile=${cfg.workflowProfile})` });
  } catch (err) {
    checks.push({ name: 'config', pass: false, detail: err instanceof Error ? err.message : String(err) });
  }

  let token: string | undefined;
  if (cfg) {
    try {
      token = resolveToken(cfg, 'agent');
      checks.push({ name: 'credentials', pass: true, detail: 'An agent key is available' });
    } catch {
      checks.push({ name: 'credentials', pass: false, detail: 'Agent credentials are missing or invalid. Run synapse join or init.' });
    }
  }

  const hasAgentsMd = fs.existsSync(path.join(cwd, 'AGENTS.md'));
  checks.push({
    name: 'harness-rules',
    pass: hasAgentsMd,
    detail: hasAgentsMd ? 'AGENTS.md present' : 'AGENTS.md missing (run synapse init)',
  });

  const toolChecks = tools.flatMap((tool) => checkToolSetup(cwd, tool));
  checks.push(...toolChecks);
  if (cfg) {
    const hubUrl = cfg.hubUrl.replace(/\/+$/, '');
    try {
      const res = await fetch(`${hubUrl}/health`, { signal: AbortSignal.timeout(2500) });
      const health = res.ok ? await res.json() as { projectId?: string; workspaceId?: string; wipReservation?: boolean } : undefined;
      const sameProject = health?.projectId === cfg.projectId && health?.workspaceId === cfg.workspaceId;
      checks.push({
        name: 'hub-health',
        pass: sameProject,
        detail: sameProject ? 'Hub reachable for this project' : res.ok ? 'Hub project differs from .synapse.json' : `Hub returned HTTP ${res.status}`,
      });
      if (sameProject && toolChecks.some((check) => check.name.endsWith('-hooks') && check.detail.includes('(strict)'))) {
        const pass = health?.wipReservation === true;
        checks.push({ name: 'hub-reservation', pass, detail: pass ? 'Hub supports strict edit reservations' : 'Upgrade the Hub before using strict hooks' });
      }
      if (token && sameProject) {
        const auth = await fetch(`${hubUrl}/api/v1/me`, {
          headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2500),
        }).catch(() => undefined);
        checks.push({ name: 'hub-auth', pass: auth?.ok === true, detail: auth?.ok ? 'Hub accepted the agent key' : 'Could not authenticate with the agent key' });
      }
    } catch {
      checks.push({
        name: 'hub-health',
        pass: false,
        detail: `Hub unreachable at ${cfg.hubUrl} (run "synapse hub start")`,
      });
    }
  }

  if (token && toolChecks.some((check) => check.pass && check.name.endsWith('-mcp'))) {
    checks.push(await checkMcpBridge(cwd, token));
  }
  return { ok: checks.every((c) => c.pass), checks };
}
