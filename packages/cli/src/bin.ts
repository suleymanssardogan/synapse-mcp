#!/usr/bin/env node
import { Command } from 'commander';
import { PrivacyMode, RepoAccessRoleSchema, WorkflowProfile } from '@synapse-mcp/core';
import { IdeAdapter } from './adapters.js';
import {
  runApproval,
  runAudit,
  runDoctor,
  runHubStart,
  runInit,
  runInvite,
  runJoin,
  runBackup,
  runStatus,
  runSummary,
} from './commands.js';
import { desktopNotify } from './desktop.js';
import { connect, findRepoRoot, runHook } from './guard.js';
import { HookInput, HookTool } from './hook-events.js';
import { installPrComment } from './pr-comment.js';
import { TOOLS, SetupResult, parseTools, setupTools } from './tools.js';
import { askForFile, collectFreed } from './wait.js';
import { syncOnce } from './watch.js';
import { addWorkspaceRepo, backupWorkspace, bootstrapWorkspace, configureWorkspaceGithubRepo, connectWorkspaceRepo, initWorkspace, inviteToWorkspace, joinWorkspace, listWorkspaceAccess, listWorkspaceRepos, listWorkspaceSubscriptions, setWorkspaceAccess, setWorkspaceSubscription, startWorkspace } from './workspace.js';
import { workspacePrStatus } from './workspace-pr-status.js';

function reportSetup(tools: readonly HookTool[], result: SetupResult): void {
  console.log(`Connected ${tools.join(', ')}. Written: ${result.written.join(', ') || 'nothing'}`);
  for (const { file, reason } of result.skipped) console.log(`Skipped ${file}: ${reason}. Add Synapse there by hand.`);
  if (result.tracked.length > 0) {
    console.log(`Do not commit the changes in ${result.tracked.join(', ')}: they contain paths of this machine.`);
  }
  if (tools.includes('codex')) console.log('Codex: run /hooks once and trust the Synapse hooks, or they stay off.');
  console.log('Restart the tools that are already open.');
}

const program = new Command();

program
  .name('synapse')
  .description('Synapse MCP — Deterministic Shared Context, Graph Brain, A2A & HITL CLI')
  .version('0.1.0');

program
  .command('init')
  .description('Initialize .synapse.json and multi-IDE harness rule adapters')
  .option('-p, --project <id>', 'Project ID')
  .option('--hub-url <url>', 'Hub URL', 'http://127.0.0.1:4747')
  .option('--agent-token <token>', 'Join an existing team project with a shared agent token (no admin privileges)')
  .option('--privacy <mode>', 'Privacy mode: metadata-only | full-context', 'metadata-only')
  .option('--profile <profile>', 'Workflow profile: strict-agile | balanced | flow', 'balanced')
  .option('--ides <list>', 'Comma-separated IDE adapters: agents-md,cursor,claude,copilot', 'agents-md,cursor,claude,copilot')
  .action((opts) => {
    const adapters = String(opts.ides)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean) as IdeAdapter[];
    const result = runInit({
      cwd: process.cwd(),
      projectId: opts.project,
      hubUrl: opts.hubUrl,
      agentToken: opts.agentToken,
      privacyMode: opts.privacy as PrivacyMode,
      workflowProfile: opts.profile as WorkflowProfile,
      adapters,
    });
    console.log(`Initialized ${result.configPath}`);
    console.log(`Stored credentials (0600, outside repo): ${result.credentialsFile}`);
    console.log(`Generated harness adapters: ${result.writtenAdapters.join(', ')}`);
    console.log('\nAdd this to your MCP client config:\n');
    console.log(JSON.stringify(result.mcpConfig, null, 2));
  });

const hubCmd = program.command('hub').description('Manage local self-hosted Synapse Hub');
hubCmd
  .command('start')
  .description('Start the Synapse Hub server (no Docker required)')
  .option('--host <host>', 'Bind host')
  .option('--port <port>', 'Bind port')
  .option('--db <path>', 'SQLite database path')
  .action(async (opts) => {
    const { host, port } = await runHubStart({
      cwd: process.cwd(),
      host: opts.host,
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      dbPath: opts.db,
    });
    console.log(`Synapse Hub running at http://${host}:${port}`);
  });

const workspace = program.command('workspace').description('Share membership and one Hub across multiple repositories');
workspace.command('init <name>')
  .description('Create a workspace manifest and local admin credentials on the host')
  .requiredOption('--repos <ids>', 'Comma-separated repository IDs')
  .option('--hub-url <url>', 'Workspace URL for teammates', 'http://127.0.0.1:4747')
  .option('--privacy <mode>', 'metadata-only or full-context', 'metadata-only')
  .option('--profile <profile>', 'strict-agile, balanced or flow', 'balanced')
  .option('--restricted', 'Require a personal key and an explicit grant per repository')
  .action((name, opts) => {
    const result = initWorkspace({
      cwd: process.cwd(), name, hubUrl: opts.hubUrl, repos: String(opts.repos).split(',').map((repo) => repo.trim()),
      privacyMode: opts.privacy, workflowProfile: opts.profile,
      restricted: opts.restricted,
    });
    console.log(`Created ${result.configPath}\nWorkspace keys stored at ${result.credentialsFile}`);
  });
workspace.command('add <repo>')
  .description('Add a repository to the host manifest')
  .action((repo) => {
    addWorkspaceRepo(process.cwd(), repo);
    console.log(`Added ${repo}. Restart the workspace Hub to serve it.`);
  });
workspace.command('start')
  .description('Serve the workspace dashboard and repository endpoints')
  .option('--host <host>', 'Bind address', '127.0.0.1')
  .option('--port <port>', 'Bind port', Number)
  .option('--db <path>', 'SQLite database path')
  .action(async (opts) => {
    const { url } = await startWorkspace({ cwd: process.cwd(), host: opts.host, port: opts.port, dbPath: opts.db });
    console.log(`Synapse workspace running at ${url}`);
  });
workspace.command('backup [file]')
  .description('Copy the workspace database into a consistent backup')
  .option('--db <path>', 'Database path if the Hub was started with a custom path')
  .action((file, opts) => {
    console.log(`Backup written to ${backupWorkspace(process.cwd(), file, opts.db)}`);
  });
workspace.command('invite <name>')
  .description('Create a one-time invite for all repositories in the workspace')
  .option('--url <url>', 'Hub URL the teammate can reach')
  .action(async (name, opts) => {
    const invite = await inviteToWorkspace(process.cwd(), name, opts.url);
    console.log(`Invite expires at ${invite.expiresAt}. Send privately.\n${invite.command}`);
  });
workspace.command('join <url> <code>')
  .description('Redeem an invite and store one key for the workspace')
  .action(async (url, code) => {
    const result = await joinWorkspace(url, code);
    console.log(`Joined ${result.name}. Workspace key stored at ${result.credentialsFile}`);
  });
workspace.command('list <url>')
  .description('List workspace repository IDs and current activity')
  .action(async (url) => {
    const result = await listWorkspaceRepos(url);
    for (const repo of result.repos) {
      console.log(`${repo.id}\t${repo.activeClaims} active claims\t${repo.conflicts} overlaps\t${repo.pendingApprovals} pending approvals`);
    }
  });
workspace.command('subscribe <url> <sourceRepo> <contractName> <targetRepo>')
  .description('Route an approved breaking contract change to a consuming repo (admin)')
  .option('--role <role>', 'Role that receives the handoff', 'developer')
  .option('--remove', 'Remove this subscription')
  .action(async (url, sourceRepo, contractName, targetRepo, opts) => {
    const result = await setWorkspaceSubscription(url, { sourceRepo, contractName, targetRepo, toRole: opts.role }, opts.remove);
    console.log('removed' in result ? (result.removed ? 'Subscription removed.' : 'No matching subscription.') : `${targetRepo} follows ${sourceRepo} / ${contractName}.`);
  });
workspace.command('subscriptions <url>')
  .description('List repository contract subscriptions')
  .action(async (url) => {
    const items = await listWorkspaceSubscriptions(url);
    for (const item of items) console.log(`${item.sourceRepo}\t${item.contractName}\t${item.targetRepo}\t${item.toRole}`);
  });
workspace.command('grant <url> <member> <repo> <role>')
  .description('Set guest, member or maintainer access, or use none to revoke')
  .action(async (url, member, repo, role) => {
    const result = await setWorkspaceAccess(url, member, repo, role === 'none' ? null : RepoAccessRoleSchema.parse(role));
    console.log(result.role ? `${result.member} has ${result.role} access to ${result.repo}.` : 'Repository access revoked.');
    if (result.reviewerKey) console.log(`Share this repo reviewer key privately with ${result.member}. Use it in the dashboard.\n${result.reviewerKey}`);
  });
workspace.command('access <url>')
  .description('List explicit repository grants (admin)')
  .action(async (url) => {
    for (const row of await listWorkspaceAccess(url)) console.log(`${row.member}\t${row.repo}\t${row.role}`);
  });
workspace.command('github-repo <url> <repo> <githubRepo>')
  .description('Set the GitHub owner/repo used for handoff links (admin)')
  .action(async (url, repo, githubRepo) => {
    const result = await configureWorkspaceGithubRepo(url, repo, githubRepo);
    console.log(`${result.repo} uses ${result.githubRepo}.`);
  });
workspace.command('pr-status <url>')
  .description('Preview the workspace status for a GitHub pull request')
  .option('--remote <name>', 'Git remote for the PR base repository', 'origin')
  .option('--publish', 'Post or update your Synapse status comment on GitHub')
  .action(async (url, opts) => {
    const cwd = findRepoRoot(process.cwd()) ?? process.cwd();
    const result = await workspacePrStatus({ cwd, url, remote: opts.remote, publish: opts.publish });
    console.log(result.commentUrl ?? result.markdown);
  });
workspace.command('connect <url> <repo>')
  .description('Connect the current checkout and coding tools to a workspace repository')
  .option('--tools <list>', `Comma-separated: ${TOOLS.join(',')}, or all (default: the ones found here)`)
  .option('--strict', 'Require a Hub reservation before covered edits')
  .option('--no-setup', 'Skip hook and MCP configuration')
  .action(async (url, repo, opts) => {
    const tools = opts.setup ? parseTools(opts.tools) : [];
    const cwd = process.cwd();
    const result = await connectWorkspaceRepo({ cwd, url, repo });
    console.log(`Connected ${result.projectId} at ${result.configPath}`);
    if (tools.length) reportSetup(tools, setupTools(cwd, { tools, strict: opts.strict, servers: true }));
  });

workspace.command('bootstrap <url>')
  .description('Join once, connect your checkouts and verify their first edit hook')
  .option('--code <invite>', 'One-time invite code for first setup')
  .option('--checkout <repo=path...>', 'Select local checkouts by workspace repo ID')
  .option('--tools <list>', `Comma-separated: ${TOOLS.join(',')}, or all`)
  .option('--strict', 'Require a Hub reservation before covered edits')
  .option('--wait <seconds>', 'Wait this long for a hook report after setup', Number, 30)
  .action(async (url, opts) => {
    const result = await bootstrapWorkspace({ url, code: opts.code, mappings: opts.checkout ?? [], tools: parseTools(opts.tools),
      waitSeconds: opts.wait, strict: opts.strict, onSetup: () => console.log('Open the configured client and try an edit in each checkout so its hook can report.') });
    if (!result.results.length) console.log(`Choose checkouts with --checkout repo=/path. Available: ${result.repos.join(', ')}`);
    for (const row of result.results) {
      console.log(`${row.projectId} · ${row.cwd} · ${row.error ?? (row.report ? `MCP verified · Edit hook confirmed (${row.report.client})` : 'MCP verified · Waiting for the first edit hook. Rerun to check again.')}`);
    }
    if (result.results.some((row) => row.error || !row.report)) process.exitCode = 1;
  });

program
  .command('invite <name>')
  .description('Create a one-time invite for a teammate (admin)')
  .option('--url <url>', 'Hub address your teammate can reach, e.g. http://192.168.1.20:4747')
  .action(async (name, opts) => {
    const res = await runInvite(process.cwd(), name, opts.url);
    console.log(`Invite for ${res.name} (single use, expires ${res.expiresAt}). Send privately:\n`);
    console.log(`  ${res.installCommand ?? res.command}\n`);
    if (res.installCommand) console.log('In Windows PowerShell 5, use ; instead of &&.\n');
    console.log('If they cloned synapse-mcp instead of installing the package (use their own path):\n');
    console.log(`  ${res.cloneCommand}`);
  });

program
  .command('join <url> <code>')
  .description('Join a team hub with an invite code')
  .option('--tools <list>', `Coding tools to connect: ${TOOLS.join(',')}, or all (default: the ones found here)`)
  .option('--no-setup', 'Do not connect any coding tool')
  .action(async (url, code, opts) => {
    // Check the names first: joining spends the invite.
    const tools = opts.setup ? parseTools(opts.tools) : [];
    const res = await runJoin({ cwd: process.cwd(), url, code });
    console.log(`Joined ${res.projectId} as ${res.name}. Your key: ${res.credentialsFile}`);
    if (tools.length > 0) reportSetup(tools, setupTools(process.cwd(), { tools, servers: true }));
    console.log('\nFor any other MCP client, add this to its config:\n');
    console.log(JSON.stringify(res.mcpConfig, null, 2));
    console.log(`\nDashboard: ${url} (sign in with the agentToken from your key file)`);
  });

program
  .command('setup')
  .description('Connect the coding tools on this machine to the hub: guard hooks and MCP server')
  .option('--tools <list>', `Comma-separated: ${TOOLS.join(',')}, or all (default: the ones found here)`)
  .option('--strict', 'Block edits of held files instead of asking')
  .action((opts) => {
    const root = findRepoRoot(process.cwd());
    if (!root) throw new Error('No .synapse.json here. Run "synapse init" or "synapse join" first.');
    const tools = parseTools(opts.tools);
    reportSetup(tools, setupTools(root, { tools, strict: opts.strict, servers: true }));
  });

const guardCmd = program.command('guard').description('Warn before editing a file a teammate is working on');
program.command('queue <file>')
  .description('Join the workspace queue for a repository-relative path')
  .option('--leave', 'Leave the queue')
  .action(async (file, opts) => {
    const root = findRepoRoot(process.cwd());
    if (!root) throw new Error('No Synapse checkout here');
    const hub = await connect(root);
    if (opts.leave) {
      await hub.call('DELETE', '/file-queue', { file });
      console.log('Left the queue.');
    } else {
      const item = await hub.call<{ position: number; offerUntil?: string }>('POST', '/file-queue', { file });
      console.log(item.offerUntil ? `Your turn. Retry the strict edit by ${item.offerUntil}.` : `Position ${item.position}. Check Inbox for your turn.`);
    }
  });
program.command('release-file <file>')
  .description('Release your workspace claims on a repository-relative path')
  .action(async (file) => {
    const root = findRepoRoot(process.cwd());
    if (!root) throw new Error('No Synapse checkout here');
    const hub = await connect(root);
    const result = await hub.call<{ changed: number }>('POST', '/file-release', { file });
    console.log(result.changed ? 'File released.' : 'You do not hold this file.');
  });
guardCmd
  .command('install')
  .description('Add the guard hooks to the coding tools on this machine for this project')
  .option('--tools <list>', `Comma-separated: ${TOOLS.join(',')}, or all (default: the ones found here)`)
  .option('--strict', 'Block the edit instead of asking')
  .action((opts) => {
    const tools = parseTools(opts.tools);
    reportSetup(tools, setupTools(process.cwd(), { tools, strict: opts.strict }));
  });
guardCmd
  .command('run')
  .description('Hook entry point: reads the event from stdin')
  .option('--strict', 'Block the edit instead of asking')
  .option('--tool <name>', 'The tool whose own hook file runs this')
  .action(async (opts: { strict?: boolean; tool?: HookTool }) => {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    try {
      const { stdout, stderr, exitCode } = await runHook(JSON.parse(raw) as HookInput, opts);
      if (stdout) console.log(JSON.stringify(stdout));
      if (stderr) console.error(stderr);
      if (exitCode) process.exitCode = exitCode;
    } catch (err) {
      // Cursor treats a missing answer as a failure, so say yes explicitly.
      if (opts.tool === 'cursor') console.log(JSON.stringify({ permission: 'allow' }));
      // Never stop someone from working because the hub is off.
      console.error(`synapse guard skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

program
  .command('watch')
  .description('Claim whatever this checkout changed, whichever editor or agent did it')
  .option('--interval <seconds>', 'How often to look', '10')
  .option('--no-desktop', 'Do not show desktop notifications')
  .action(async (opts) => {
    const root = findRepoRoot(process.cwd());
    if (!root) throw new Error('No .synapse.json here. Run "synapse init" or "synapse join" first.');
    const every = Math.max(3, Number.parseInt(opts.interval, 10) || 10) * 1000;
    console.log('Watching. Press Ctrl+C to stop.');
    let last = '';
    let known = new Set<string>();
    const tell = (text: string) => {
      console.log(text);
      if (opts.desktop) desktopNotify('Synapse', text);
    };
    for (;;) {
      try {
        const { files, overlaps, nearby } = await syncOnce(root);
        const line = overlaps.length
          ? `OVERLAP: ${overlaps.join(', ')}`
          : `${files.length} unmerged file(s), no overlap${nearby.length ? `; other functions in use: ${nearby.join(', ')}` : ''}`;
        if (line !== last) console.log(line);
        last = line;
        // Editors without hooks have no other way to show an overlap.
        const fresh = overlaps.filter((o) => !known.has(o));
        if (fresh.length > 0 && opts.desktop) desktopNotify('Synapse', `Also being edited: ${fresh.join(', ')}`);
        known = new Set(overlaps);
        for (const file of await collectFreed(root)) tell(`${file} is free now`);
      } catch (err) {
        console.error(`Hub not reachable: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, every));
    }
  });

program
  .command('pr-comment')
  .description('Comment on pull requests when another branch changes the same files')
  .command('install')
  .description('Add the GitHub workflow to this repository')
  .action(() => {
    console.log(`Written: ${installPrComment(process.cwd()).join(', ')}. Commit both files to turn it on.`);
  });

program
  .command('wait <file>')
  .description('Wait until no teammate holds this file. Works next to any editor or agent')
  .option('--timeout <minutes>', 'Stop waiting after this long. The team is still told when the file is free')
  .action(async (file, opts) => {
    const until = opts.timeout ? Date.now() + Number.parseFloat(opts.timeout) * 60_000 : Infinity;
    let announced = false;
    for (;;) {
      const answer = await askForFile(process.cwd(), file).catch((err: unknown) => {
        if (!announced) throw err;
        return undefined; // a short outage should not end a long wait
      });
      if (!answer) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      if (answer.state === 'free') {
        console.log(`${answer.file} is free.`);
        return;
      }
      if (!announced) {
        const who = answer.holders.map((h) => `${h.memberId} on ${h.branch}`).join(', ');
        console.log(`${answer.file} is held by ${who}. Waiting. You can stop with Ctrl+C; the hub still tells the team.`);
        announced = true;
      }
      if (Date.now() >= until) {
        console.log(`${answer.file} is still held.`);
        process.exitCode = 1;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  });

program
  .command('backup [file]')
  .description('Copy the hub database (run where the hub runs)')
  .action((file) => {
    console.log(`Backup written to ${runBackup(process.cwd(), file)}`);
  });

program
  .command('summary')
  .description('Show what the team did in the last 24 hours')
  .action(async () => console.log(await runSummary(process.cwd())));

program
  .command('status')
  .description('Display current sprint pulse, active WIPs, and pending HITL approvals')
  .action(async () => {
    const pulse = await runStatus(process.cwd());
    console.log(`Latest Seq: ${pulse.latestSeq}`);
    console.log(`Active Sessions: ${pulse.activeSessions.length}`);
    console.log(`Active WIP Claims: ${pulse.activeWips.length}`);
    for (const w of pulse.activeWips) {
      console.log(`  - [${w.id}] ${w.memberId}/${w.agentId} (${w.branch}) -> ${w.files.join(', ')}`);
    }
    console.log(`Pending HITL Approvals: ${pulse.pendingApprovals.length}`);
    for (const a of pulse.pendingApprovals) {
      console.log(`  - [${a.kind}] ${a.id}: ${a.title} (by ${a.proposedBy}${a.breaking ? ', BREAKING' : ''})`);
    }
    console.log(`Open A2A Handoffs: ${pulse.openHandoffs.length}`);
  });

program
  .command('approve <kind> <id>')
  .description('Approve a pending decision, contract, or handoff (HITL)')
  .option('--reviewer <name>', 'Human reviewer identifier')
  .action(async (kind, id, opts) => {
    const res = await runApproval({
      cwd: process.cwd(),
      targetKind: kind,
      targetId: id,
      decision: 'approve',
      reviewer: opts.reviewer,
    });
    console.log('Approved:', JSON.stringify(res, null, 2));
  });

program
  .command('reject <kind> <id>')
  .description('Reject a pending decision, contract, or handoff (HITL)')
  .option('--reviewer <name>', 'Human reviewer identifier')
  .option('--reason <reason>', 'Rejection reason', 'Rejected by reviewer')
  .action(async (kind, id, opts) => {
    const res = await runApproval({
      cwd: process.cwd(),
      targetKind: kind,
      targetId: id,
      decision: 'reject',
      reviewer: opts.reviewer,
      reason: opts.reason,
    });
    console.log('Rejected:', JSON.stringify(res, null, 2));
  });

program
  .command('audit')
  .description('Show recent append-only audit events')
  .option('-n, --limit <count>', 'Max events', '25')
  .action(async (opts) => {
    const events = await runAudit(process.cwd(), Number.parseInt(opts.limit, 10));
    for (const e of events) {
      console.log(`#${e.seq} [${e.timestamp}] (${e.actorType}:${e.actorId}) ${e.action} -> ${e.summary}`);
    }
  });

program
  .command('doctor')
  .description('Run configuration, harness rule, and hub connectivity diagnostics')
  .option('--tools <list>', `Comma-separated: ${TOOLS.join(',')}, or all (default: the ones found here)`)
  .action(async (opts) => {
    const report = await runDoctor(findRepoRoot(process.cwd()) ?? process.cwd(), parseTools(opts.tools));
    for (const c of report.checks) {
      console.log(`${c.pass ? '[OK]' : '[FAIL]'} ${c.name}: ${c.detail}`);
    }
    if (!report.ok) process.exit(1);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
