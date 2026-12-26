import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ContractSubscription, ContractSubscriptionSchema, GitHubRepoSchema, PrivacyMode, PrivacyModeSchema, RepoAccessRole, RepoAccessRoleSchema, RepoIdSchema, SynapseConfigSchema, SynapseCredentialsSchema,
  WorkflowProfile, WorkflowProfileSchema, WorkspaceIdSchema, WorkspaceReposSchema,
} from '@synapse-mcp/core';
import { createWorkspaceServer, notifierFromEnv, parseSummaryTime } from '@synapse-mcp/server';
import { SqliteStorage } from '@synapse-mcp/storage-sqlite';
import {
  configureProject, ensureGitignoreEntry, loadCredentials, loadSynapseConfig, resolveToken, runBackup, saveCredentials,
} from './commands.js';
import { IdeAdapter } from './adapters.js';
import { buildTeamPackage } from './package.js';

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
