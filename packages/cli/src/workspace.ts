import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  ContractSubscription, ContractSubscriptionSchema, GitHubRepoSchema, PrivacyMode, PrivacyModeSchema, RepoAccessRole, RepoAccessRoleSchema, RepoIdSchema, SynapseConfigSchema, SynapseCredentialsSchema,
  WorkflowProfile, WorkflowProfileSchema, WorkspaceIdSchema, WorkspaceReposSchema,
} from '@synapse-mcp/core';
import { createWorkspaceServer, notifierFromEnv, parseSummaryTime } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import {
  configureProject, ensureGitignoreEntry, loadCredentials, loadSynapseConfig, resolveToken, runBackup, runDoctor, saveCredentials,
} from './commands.js';
import { IdeAdapter } from './adapters.js';
import { buildTeamPackage } from './package.js';
import { CHECKOUT_HOOK_ID_FILE } from './guard.js';
import { HookTool } from './hook-events.js';
import { checkToolSetup, setupTools } from './tools.js';

const WORKSPACE_CONFIG = '.synapse-workspace.json';
const workspaceDatabase = (cwd: string) => path.join(cwd, '.synapse', 'workspace.db');
const WorkspaceIdentity = z.object({ workspaceId: WorkspaceIdSchema });
const WorkspaceConfigSchema = WorkspaceIdentity.extend({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(1).max(80),
  hubUrl: z.string().url(),
  repos: WorkspaceReposSchema,
  restricted: z.boolean().default(false),
  privacyMode: PrivacyModeSchema.default('metadata-only'),
  workflowProfile: WorkflowProfileSchema.default('balanced'),
});
const RepoHealth = WorkspaceIdentity.extend({ projectId: RepoIdSchema, privacyMode: PrivacyModeSchema, workflowProfile: WorkflowProfileSchema });
const WorkspaceIndex = WorkspaceIdentity.extend({
  name: z.string(),
  repos: z.array(z.object({ id: RepoIdSchema, activeClaims: z.number(), conflicts: z.number(), pendingApprovals: z.number() })),
});

function hubBase(input: string): string {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use the workspace Hub origin, for example http://127.0.0.1:4747.');
  }
  return url.href.replace(/\/+$/, '');
}

async function request<T>(url: string, endpoint: string, schema: z.ZodType<T>, options: { token?: string; body?: object; method?: 'DELETE' | 'PUT' } = {}): Promise<T> {
  const res = await fetch(`${url}${endpoint}`, {
    method: options.method ?? (options.body ? 'POST' : 'GET'),
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const data: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const error = z.object({ message: z.string() }).safeParse(data);
    throw new Error(`Hub HTTP ${res.status}: ${error.success ? error.data.message : endpoint}`);
  }
  return schema.parse(data);
}

function readWorkspace(cwd: string) {
  const file = path.join(cwd, WORKSPACE_CONFIG);
  if (!fs.existsSync(file)) throw new Error(`No ${WORKSPACE_CONFIG} here. Run synapse workspace init on the host.`);
  return WorkspaceConfigSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function initWorkspace(opts: {
  cwd: string; name: string; hubUrl: string; repos: string[]; privacyMode?: PrivacyMode; workflowProfile?: WorkflowProfile; restricted?: boolean;
}) {
  const config = WorkspaceConfigSchema.parse({ ...opts, schemaVersion: 1, workspaceId: randomUUID(), hubUrl: hubBase(opts.hubUrl) });
  const configPath = path.join(opts.cwd, WORKSPACE_CONFIG);
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  try {
    const credentialsFile = saveCredentials(config.name, {
      agentToken: `syn_ag_${randomBytes(16).toString('hex')}`,
      adminToken: `syn_ad_${randomBytes(16).toString('hex')}`,
    }, config.workspaceId);
    ensureGitignoreEntry(opts.cwd, '.synapse/');
    return { configPath, credentialsFile };
  } catch (err) {
    fs.unlinkSync(configPath);
    throw err;
  }
}

export function addWorkspaceRepo(cwd: string, id: string): void {
  const config = readWorkspace(cwd);
  config.repos = WorkspaceReposSchema.parse([...config.repos, id]);
  const file = path.join(cwd, WORKSPACE_CONFIG);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function startWorkspace(opts: { cwd: string; dbPath?: string; host?: string; port?: number; logger?: boolean }) {
  const config = readWorkspace(opts.cwd);
  const scope = { projectId: config.name, workspaceId: config.workspaceId };
  const agentToken = resolveToken(scope, 'agent');
  const adminToken = resolveToken(scope, 'admin');
  const dbPath = opts.dbPath ?? workspaceDatabase(opts.cwd);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const storage = new SqliteStorage(dbPath);
  let app: ReturnType<typeof createWorkspaceServer> | undefined;
  try {
    app = createWorkspaceServer({
      ...config, storage, agentToken, adminToken, logger: opts.logger ?? true,
      notify: notifierFromEnv(), dailySummaryAt: parseSummaryTime(process.env.SYNAPSE_DAILY_SUMMARY), teamPackage: buildTeamPackage,
      githubToken: process.env.SYNAPSE_GITHUB_TOKEN,
    });
    app.addHook('onClose', async () => storage.close());
    const advertised = new URL(config.hubUrl);
    const url = await app.listen({ host: opts.host ?? '127.0.0.1', port: opts.port ?? Number(advertised.port || 4747) });
    return { app, url };
  } catch (err) {
    if (app) await app.close();
    else storage.close();
    throw err;
  }
}

export function backupWorkspace(cwd: string, file?: string, dbPath = workspaceDatabase(cwd)): string {
  return runBackup(cwd, file, dbPath);
}

export async function inviteToWorkspace(cwd: string, name: string, publicUrl?: string) {
  const config = readWorkspace(cwd);
  const url = hubBase(publicUrl ?? config.hubUrl);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  if (workspaceId !== config.workspaceId) throw new Error('The URL points to a different workspace.');
  const token = resolveToken({ projectId: config.name, workspaceId }, 'admin');
  const invite = await request(url, '/api/v1/workspace/invites', z.object({ code: z.string(), expiresAt: z.string() }), { token, body: { name } });
  return { ...invite, command: `synapse workspace join "${url}" ${invite.code}` };
}

export async function joinWorkspace(input: string, code: string) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  if (loadCredentials('', workspaceId)?.adminToken) {
    throw new Error('This machine already has the workspace admin key. Your invite code was not used.');
  }
  const membership = WorkspaceIdentity.extend({ name: z.string(), token: SynapseCredentialsSchema.shape.agentToken });
  const result = await request(url, '/api/v1/workspace/join', membership, { body: { code } });
  if (result.workspaceId !== workspaceId) throw new Error('The workspace changed while joining.');
  const credentialsFile = saveCredentials(result.name, { agentToken: result.token }, workspaceId);
  return { name: result.name, credentialsFile };
}

export async function listWorkspaceRepos(input: string) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'agent');
  const workspace = await request(url, '/api/v1/workspace', WorkspaceIndex, { token });
  if (workspace.workspaceId !== workspaceId) throw new Error('The workspace changed while listing repositories.');
  return workspace;
}

export async function listWorkspaceSubscriptions(input: string) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'agent');
  return request(url, '/api/v1/workspace/subscriptions', z.array(ContractSubscriptionSchema), { token });
}

const AccessEntry = z.object({ member: z.string().trim().min(1), repo: RepoIdSchema, role: RepoAccessRoleSchema });

export async function listWorkspaceAccess(input: string) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'admin');
  return request(url, '/api/v1/workspace/access', z.array(AccessEntry), { token });
}

export async function setWorkspaceAccess(input: string, member: string, repo: string, role: RepoAccessRole | null) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'admin');
  const schema = AccessEntry.extend({ role: RepoAccessRoleSchema.nullable(), reviewerKey: z.string().optional() });
  return request(url, '/api/v1/workspace/access', schema, { token, body: schema.parse({ member, repo, role }), method: 'PUT' });
}

export async function configureWorkspaceGithubRepo(input: string, repo: string, githubRepo: string) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'admin');
  const schema = z.object({ repo: RepoIdSchema, githubRepo: GitHubRepoSchema });
  return request(url, '/api/v1/workspace/github-repo', schema, { token, body: schema.parse({ repo, githubRepo }), method: 'PUT' });
}

export async function setWorkspaceSubscription(input: string, item: ContractSubscription, remove = false) {
  const url = hubBase(input);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const token = resolveToken({ projectId: url, workspaceId }, 'admin');
  const body = ContractSubscriptionSchema.parse(item);
  if (remove) return request(url, '/api/v1/workspace/subscriptions', z.object({ removed: z.boolean() }), { token, body, method: 'DELETE' });
  return request(url, '/api/v1/workspace/subscriptions', ContractSubscriptionSchema, { token, body });
}

export async function connectWorkspaceRepo(opts: { cwd: string; url: string; repo: string; adapters?: IdeAdapter[] }) {
  const url = hubBase(opts.url);
  const projectId = RepoIdSchema.parse(opts.repo);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  const scope = { projectId, workspaceId };
  const hubUrl = `${url}/repos/${projectId}`;
  const token = resolveToken(scope, 'agent');
  const health = await request(hubUrl, '/health', RepoHealth);
  if (health.workspaceId !== workspaceId || health.projectId !== projectId) throw new Error('Hub repository differs from the requested repository.');
  const me = await request(hubUrl, '/api/v1/me', RepoHealth.pick({ workspaceId: true, projectId: true }), { token });
  if (me.workspaceId !== workspaceId || me.projectId !== projectId) throw new Error('Hub repository differs from the requested repository.');

  const existing = fs.existsSync(path.join(opts.cwd, '.synapse.json')) ? loadSynapseConfig(opts.cwd) : undefined;
  if (existing && (existing.projectId !== projectId || (existing.workspaceId && existing.workspaceId !== workspaceId))) {
    throw new Error('This checkout is connected to a different repository. Use another checkout.');
  }
  const config = SynapseConfigSchema.parse({ ...existing, ...health, hubUrl });
  return { ...configureProject(opts.cwd, config, opts.adapters), projectId };
}

interface CheckoutSetup {
  projectId: string;
  cwd: string;
  checkoutId?: string;
  error?: string;
  report?: { client: string; lastSeenAt: string } | null;
}

function checkoutMapping(mapping: string) {
  const separator = mapping.indexOf('=');
  if (separator <= 0 || separator === mapping.length - 1) throw new Error('Use --checkout repo=/path/to/checkout');
  const projectId = RepoIdSchema.parse(mapping.slice(0, separator));
  const folder = path.resolve(mapping.slice(separator + 1));
  try {
    const root = execFileSync('git', ['-C', folder, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { projectId, cwd: fs.realpathSync(root) };
  } catch {
    throw new Error(`No Git checkout at ${folder}`);
  }
}

export async function bootstrapWorkspace(opts: { url: string; code?: string; mappings: string[]; tools: HookTool[];
  waitSeconds: number; strict?: boolean; onSetup?: () => void }) {
  const wait = z.number().finite().min(0).max(180).parse(opts.waitSeconds);
  const checkouts = opts.mappings.map(checkoutMapping);
  if (new Set(checkouts.map(({ cwd }) => cwd)).size !== checkouts.length) throw new Error('Use one mapping per checkout');
  const url = hubBase(opts.url);
  const { workspaceId } = await request(url, '/health', WorkspaceIdentity);
  if (!loadCredentials('', workspaceId) && !process.env.SYNAPSE_AGENT_TOKEN) {
    if (!opts.code) throw new Error('An invite code is required for the first bootstrap');
    await joinWorkspace(url, opts.code);
  }
  const token = resolveToken({ projectId: url, workspaceId }, 'agent');
  const index = await listWorkspaceRepos(url);
  if (index.workspaceId !== workspaceId) throw new Error('The workspace changed during setup');
  const repos = index.repos.map((repo) => repo.id);
  const results: CheckoutSetup[] = [];
  for (const { projectId, cwd } of checkouts) {
    try {
      if (!repos.includes(projectId)) throw new Error('You do not have access to this repository');
      const origin = `${url}/repos/${projectId}`;
      const identity = await request(origin, '/api/v1/me', RepoHealth.pick({ projectId: true, workspaceId: true }).extend({
        repoRole: RepoAccessRoleSchema, personal: z.boolean(),
      }), { token });
      if (identity.workspaceId !== workspaceId || identity.projectId !== projectId) throw new Error('Hub repository differs from the requested repository.');
      if (!identity.personal || identity.repoRole === 'guest') throw new Error('Bootstrap requires a personal key with repository write access');
      await connectWorkspaceRepo({ cwd, url, repo: projectId });
      const marker = path.join(cwd, CHECKOUT_HOOK_ID_FILE);
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      try { fs.writeFileSync(marker, `${randomUUID()}\n`, { flag: 'wx', mode: 0o600 }); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const checkoutId = WorkspaceIdSchema.parse(fs.readFileSync(marker, 'utf8').trim());
      const strict = opts.strict ?? opts.tools.some((tool) => checkToolSetup(cwd, tool).some((check) => check.pass && check.detail.includes('(strict)')));
      const setup = setupTools(cwd, { tools: opts.tools, strict, servers: true });
      if (setup.skipped.length) throw new Error(setup.skipped.map((file) => `${file.file} (${file.reason})`).join(', '));
      const doctor = await runDoctor(cwd, opts.tools);
      if (!doctor.ok) throw new Error(doctor.checks.filter((item) => !item.pass).map((item) => `${item.name} (${item.detail})`).join(', '));
      if (!doctor.checks.some((check) => check.name === 'mcp-bridge' && check.pass)) throw new Error('MCP tool discovery was not verified');
      await request(origin, '/api/v1/checkout-setup', z.object({ ok: z.literal(true) }), { token, body: { checkoutId, tools: opts.tools } });
      results.push({ projectId, cwd, checkoutId, report: null });
    } catch (err) {
      results.push({ projectId, cwd, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const Report = z.object({ report: z.object({ client: z.string(), lastSeenAt: z.string() }).nullable() });
  const query = async (checkout: CheckoutSetup) => {
    const origin = `${url}/repos/${checkout.projectId}`;
    try {
      const result = await request(origin, `/api/v1/hook-observations/checkout/${checkout.checkoutId}`, Report, { token });
      checkout.error = undefined;
      checkout.report = result.report;
    } catch (err) {
      checkout.error = err instanceof Error ? err.message : String(err);
    }
  };
  const pending = () => results.filter((checkout) => checkout.checkoutId && !checkout.report);
  await Promise.all(pending().map(query));
  if (pending().length && wait > 0) opts.onSetup?.();
  const until = Date.now() + wait * 1000;
  while (pending().length && Date.now() < until) {
    await delay(Math.min(1000, Math.max(0, until - Date.now())));
    await Promise.all(pending().map(query));
  }
  return { repos, results };
}
