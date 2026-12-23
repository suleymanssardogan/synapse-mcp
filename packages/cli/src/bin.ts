#!/usr/bin/env node
import { Command } from 'commander';
import { PrivacyMode, WorkflowProfile } from '@synapse-mcp/core';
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
} from './commands.js';
import { HookInput, findRepoRoot, handleHook, installGuard } from './guard.js';
import { syncOnce } from './watch.js';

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

program
  .command('invite <name>')
  .description('Create a one-time invite for a teammate (admin)')
  .option('--url <url>', 'Hub address your teammate can reach, e.g. http://192.168.1.20:4747')
  .action(async (name, opts) => {
    const res = await runInvite(process.cwd(), name, opts.url);
    console.log(`Invite for ${res.name} (single use, expires ${res.expiresAt}). Send privately:\n`);
    console.log(`  ${res.command}\n`);
    console.log('If they cloned synapse-mcp instead of installing the package (use their own path):\n');
    console.log(`  ${res.cloneCommand}`);
  });

program
  .command('join <url> <code>')
  .description('Join a team hub with an invite code')
  .action(async (url, code) => {
    const res = await runJoin({ cwd: process.cwd(), url, code });
    console.log(`Joined ${res.projectId} as ${res.name}. Your key: ${res.credentialsFile}`);
    console.log('\nAdd this to your MCP client config:\n');
    console.log(JSON.stringify(res.mcpConfig, null, 2));
    console.log(`\nDashboard: ${url} (sign in with the agentToken from your key file)`);
  });

const guardCmd = program.command('guard').description('Warn before editing a file a teammate is working on');
guardCmd
  .command('install')
  .description('Add the guard hooks to Claude Code for this project')
  .option('--strict', 'Block the edit instead of asking')
  .action((opts) => {
    console.log(`Guard installed in ${installGuard(process.cwd(), opts)}. Restart Claude Code.`);
  });
guardCmd
  .command('run')
  .description('Hook entry point: reads the event from stdin')
  .option('--strict', 'Block the edit instead of asking')
  .action(async (opts) => {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    try {
      const out = await handleHook(JSON.parse(raw) as HookInput, opts);
      if (out) console.log(JSON.stringify(out));
    } catch (err) {
      // Never stop someone from working because the hub is off.
      console.error(`synapse guard skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

program
  .command('watch')
  .description('Claim whatever this checkout changed, whichever editor or agent did it')
  .option('--interval <seconds>', 'How often to look', '10')
  .action(async (opts) => {
    const root = findRepoRoot(process.cwd());
    if (!root) throw new Error('No .synapse.json here. Run "synapse init" or "synapse join" first.');
    const every = Math.max(3, Number.parseInt(opts.interval, 10) || 10) * 1000;
    console.log('Watching. Press Ctrl+C to stop.');
    let last = '';
    for (;;) {
      try {
        const { files, overlaps, nearby } = await syncOnce(root);
        const line = overlaps.length
          ? `OVERLAP: ${overlaps.join(', ')}`
          : `${files.length} unmerged file(s), no overlap${nearby.length ? `; other functions in use: ${nearby.join(', ')}` : ''}`;
        if (line !== last) console.log(line);
        last = line;
      } catch (err) {
        console.error(`Hub not reachable: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, every));
    }
  });

program
  .command('backup [file]')
  .description('Copy the hub database (run where the hub runs)')
  .action((file) => {
    console.log(`Backup written to ${runBackup(process.cwd(), file)}`);
  });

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
  .action(async () => {
    const report = await runDoctor(process.cwd());
    for (const c of report.checks) {
      console.log(`${c.pass ? '[OK]' : '[FAIL]'} ${c.name}: ${c.detail}`);
    }
    if (!report.ok) process.exit(1);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
