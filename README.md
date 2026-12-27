# `synapse-mcp`

**Deterministic Shared Context MCP + A2A Harness** with a **Dual-Layer SQLite Graph Brain**, **Agile Workflows**, and **Human-in-the-Loop (HITL)** approval gates.

Built with **Hexagonal Architecture (Ports & Adapters)** in TypeScript, zero native C++ build dependencies (uses Node.js built-in `node:sqlite`), and licensed under **MIT**.

---

## Why `synapse-mcp`?

Coding agents (Cursor, Antigravity, Claude Code, VS Code Copilot) are powerful individually, but blind in teams:
- They cannot see **unpushed WIP edits** happening on teammates' machines.
- They lose **architectural rationale** ("why we chose session cookies over JWT") across sessions.
- They cannot **hand off tasks (A2A)** with Definition of Done checks or detect **Blast Radius** across related contracts and files.

`synapse-mcp` wraps probabilistic coding agents in a **deterministic engineering harness**:
- **Deterministic State Machines & Optimistic Locking:** Invalid transitions and stale updates are rejected deterministically.
- **Dual-Layer Graph Brain:** Personal local graph (`.synapse/local-graph.db`) + shared team graph (`graph_nodes` / `graph_edges`) with bounded 1–3 hop BFS Blast Radius (`query_impact`).
- **Context Window Engineering:** Monotonic `seq` Delta Sync (`sinceSeq`), Progressive Disclosure (`compact | normal | full` + `get_context_detail`), and `maxTokens` budgeting.
- **Multi-Session & Multi-Agent Aware:** Distinct `memberId + sessionId + agentId + role` identities with concurrent slot locking, `.synapse/state-*.json` checkpoints, TTL lease expiry, and standard **A2A JSON-RPC 2.0** (`/.well-known/agent-card.json`, `POST /a2a` for `message/send` and `tasks/get`).
- **Role-Based HITL Security:** Distinct `agentToken` (for coding agents) and `adminToken` (for human reviewers, stored `0600` outside the repo in `~/.synapse/credentials/`). Agents cannot self-approve proposals or spoof `actorType: "human"`.
- **4-Layer Decision Cascade (System-1 / Open-Source Jev Pattern):** Pluggable `DecisionEnginePort` (`rules` $\rightarrow$ optional HTTP System-1 model like **Laya**, **Clef**, **ModernBERT**, **vLLM Semantic Router**, or **Jev** $\rightarrow$ confidence gate $\rightarrow$ HITL escalation). Automatically catches unflagged breaking contract shrinkage and ranks context relevance to save main LLM tokens.
- **Workflow Profiles & Multi-IDE Adapters:** `strict-agile`, `balanced`, and `flow` profiles; auto-generates `AGENTS.md`, `.cursor/rules/synapse.mdc`, `CLAUDE.md`, and `.github/copilot-instructions.md`.
- **Privacy & Security Guard Rails:** `metadata-only` (default) drops `snippet` fields, strips fenced code blocks from prose, and redacts common secret patterns; `full-context` (opt-in) retains redacted snippets. All shared team data is wrapped in `<untrusted_team_data>` delimiters. See [SECURITY.md](./SECURITY.md) for boundaries.

---

## Quick Start (30 Seconds, No Docker Required)

**Requirements:** Node.js `>= 22.5.0` (built-in `node:sqlite`).

```bash
npm install
npm run build
```

Initialize your project and generate IDE harness rules:
```bash
node packages/cli/dist/bin.js init --project my-team-app --profile balanced --privacy metadata-only
```

Start the self-hosted Hub (or use `docker compose up -d`):
```bash
node packages/cli/dist/bin.js hub start
```

Check status, approve pending HITL proposals, or run diagnostics:
```bash
node packages/cli/dist/bin.js status
node packages/cli/dist/bin.js approve contract <id>
node packages/cli/dist/bin.js audit
node packages/cli/dist/bin.js doctor
```

---

## Team setup (self-hosted, with dashboard)

Try it with sample data first: `npm install && npm run demo`, then open http://127.0.0.1:4747.

**Host (one machine on your network):**
```bash
npm install && npm run build
CLI=/path/to/synapse-mcp/packages/cli/dist/bin.js   # your own clone
# then, in your project folder
node $CLI init --project my-app
node $CLI hub start --host 0.0.0.0
node $CLI invite ayse --url http://192.168.1.20:4747   # second terminal, one per teammate
```

**Teammate:** in the project folder, run the one line that `invite` prints:

```bash
npm install -g http://192.168.1.20:4747/synapse.tgz && synapse join http://192.168.1.20:4747 <code>
```

The hub builds this package from the version it runs. The command installs `synapse`, joins, and connects the
coding tools it finds on the machine (`--tools all`, `--tools cursor,codex` or `--no-setup` to choose). The host
does the same for their own machine with `node $CLI setup`. Someone who cloned and built the repo can instead run
`node /path/to/synapse-mcp/packages/cli/dist/bin.js join <url> <code>`; a clone does not provide a `synapse` command.

**Your own agent rules stay:** `init` and `join` add a marked Synapse section to `CLAUDE.md`, `AGENTS.md` and
`.github/copilot-instructions.md`. Text outside the markers is never changed, and running them again updates
only that section.

**Guard:** `setup` installs advisory hooks that warn before an edit, claim files after an edit, and release
the claims when the session ends. Use `synapse setup --strict` to have hooked edit tools reserve files or functions
at the Hub before writing. The Hub grants a conflicting reservation to one session, and a rejected multi-file edit
acquires no files. Strict hooks block when the Hub cannot confirm the reservation. Advisory hooks allow work to
continue while the Hub is unreachable.

| Tool | What happens on a held file |
| --- | --- |
| Claude Code, GitHub Copilot (CLI and VS Code) | The tool asks you |
| Cursor, Codex, Gemini CLI, Devin / Windsurf | The first try is refused and the agent is told to ask you. The same edit passes after that |
| A covered edit tool with `--strict` | The edit is refused until the reservation is granted |
| Any other editor, or typing by hand | `watch` shows a desktop notification after the change |

The hook files contain paths of your machine, so they are hidden from git through `.git/info/exclude`. Codex runs
project hooks only after you trust them once with `/hooks`. In VS Code, the older "Local" agent reads these hooks
only with the setting `chat.useClaudeHooks`.

Run `synapse doctor --tools claude,cursor,copilot,codex,gemini` to check each project's hook and MCP settings,
start the local MCP bridge for a stdio handshake, and verify Hub authentication. Confirm hook execution in the
client, including trust settings. With strict hooks, let the hook acquire the reservation for a covered edit.
MCP claims and `watch` use separate session IDs. Use them for work outside the strict hook path.

**Watcher (any editor or agent):** `node $CLI watch` claims every file your checkout changed
that the main branch does not have yet, and releases them once merged. It shows desktop notifications for
overlaps and freed files (`--no-desktop` turns them off).

**When a file is free:** whoever the guard warned is told once the file has been free for a minute, through
Slack or Telegram, the dashboard and `watch`. Editing it anyway cancels this. From any terminal or agent,
`node $CLI wait src/a.ts` waits for a file, and MCP clients have the `wait_for_file` tool. Free does not mean
merged: the message names the branch and says when a claim only timed out.

**Pull request comment:** `node $CLI pr-comment install` adds a GitHub workflow to your project. On each pull
request it lists other branches from the last 30 days that change the same files, and says which files git cannot
merge. It uses git and GitHub only, so the hub does not have to be reachable. Pull requests from forks are skipped.

**Daily summary:** set `SYNAPSE_DAILY_SUMMARY=18:00` (the hub's local time) next to a Slack or Telegram setting to
get who worked on which files, overlaps and open reviews once a day. Quiet days send nothing.
`node $CLI summary` prints it at any time.

**Conflicts per function:** the guard and the watcher read which functions a change touches in
TypeScript, JavaScript, Python, Go and Java. Two people in the same function get the usual warning. Two
people in different functions of one file do not: the agent only gets a note. New files, other
languages, files that do not parse and claims made through the MCP tools still count as whole files.
Only function names are sent to the hub, never code. A change that breaks a function in another
place, for example through a shared type, is not detected.

**Notifications:** set `SYNAPSE_SLACK_WEBHOOK` (a Slack incoming webhook URL), or `SYNAPSE_TELEGRAM_TOKEN` and
`SYNAPSE_TELEGRAM_CHAT`, before `node $CLI hub start`.

**Backup:** `node $CLI backup` writes a copy of the hub database.

**Single-file install:** `npm run pack:team` creates `synapse-team-<version>.tgz`. A teammate runs
`npm install -g ./synapse-team-<version>.tgz` and gets the `synapse` command.

**Dashboard (Synapse Tower):** open the hub URL and paste a key from
`~/.synapse/credentials/<project>.json`. It shows who holds which file, collisions,
approval requests (admin key only), handoffs, team memory and the audit log.

**Security notes**
- Each member gets a personal agent key. The hub takes their identity from that key,
  so they cannot act under a teammate's name. Admins can revoke keys from the dashboard.
- The shared `agentToken` from `init` still works for backward compatibility and does not
  identify anyone. Do not hand it to teammates.
- `/synapse.tgz` is public on the hub and is installed over the same plain HTTP connection.
- The hub speaks plain HTTP. Use it only on a trusted network or a private VPN such as
  Tailscale. Do not expose it to the internet.

## Multi-repository workspace

A workspace runs one Hub, one membership list, and one dashboard for several Git repositories.
Each checkout belongs to a registered repository. Claims, wait lists, approvals, and project memory
stay scoped to that repository, so `src/index.ts` in `api` and `web` can be edited independently.

On the host, from a directory for the workspace manifest:

```bash
synapse workspace init "Product engineering" --repos api,web,mobile --hub-url http://192.168.1.20:4747
synapse workspace start --host 0.0.0.0
# In another terminal, from the same manifest directory
synapse workspace invite ayse
```

Each teammate redeems one invite for the workspace. In each checkout, they then connect the checkout
to its repository ID. The host can run `connect` with the workspace key created by `init`.

```bash
synapse workspace join http://192.168.1.20:4747 <code>
synapse workspace list http://192.168.1.20:4747
cd /path/to/web
synapse workspace connect http://192.168.1.20:4747 web --strict
synapse doctor
```

Use `synapse workspace bootstrap <url> --code <invite> --checkout api=/path/to/api --checkout web=/path/to/web`
to join once and set up multiple local checkouts. Run a covered edit in each installed client when asked.
Bootstrap reports a checkout as confirmed after the Hub receives its edit hook. Rerun the same command
after fixing an incomplete setup. It reuses your key and checkout IDs. Omit `--checkout` to list available
repo IDs, and use `--wait 0` to check existing reports without waiting.

Open the Hub URL and sign in with the key in `~/.synapse/workspaces`. The **Now** view shows active claims,
overlaps, and pending approvals across repositories. Select a repository for its live activity, approvals,
handoffs, and memory. Revoking a teammate's key applies across the workspace.
The workspace **Inbox** collects open handoffs and pending approvals from every repo. It also shows when a
file you waited for is free. Open a handoff directly from the inbox to read its summary and checklist.
**Blocked** links to queues waiting 15 minutes, reviews waiting 24 hours, and in-progress handoffs without
an update for 48 hours. It includes only the repositories you can access.
From an active handoff, the assignee or an admin can add another repo's handoff as a prerequisite. Dependent
work becomes ready when all prerequisites are complete, and its assignee receives a priority notice.
Sign in with your personal workspace key to switch between **Assigned to me** and **All team**. Agents
can set `toMember` to an active teammate's exact name in `send_agent_handoff`. Workspace admins can
also change or clear an assignee from an open handoff's details.
Use the file details or `synapse queue <file>` to join the workspace file queue. When all active claims
on a path end, the oldest entry has 90 seconds to reserve it through a strict edit hook. An expired offer
advances to the next member. Use `synapse release-file <file>` to release only that path from your claims.
The Inbox displays your queue position and active offers.

Open a handoff and choose **Take handoff** with your working branch to start it. The same view shows
status, branch and checklist. The assignee can save checklist progress and complete the handoff under
the destination repository's approval policy.

Before switching agents, the assignee can call `save_handoff_checkpoint` with the handoff ID, its current
version, decisions, changed paths, reported test results and the next step. The panel shows the card on
the handoff. The incoming agent can open it with `get_context_detail` using `kind: "handoff"` in the
destination checkout. Reassignment preserves the saved card and its branch.
The handoff's **Continuation history** shows earlier revisions and changes to branches, decisions, and
reported test results. Agents can read revisions through `get_handoff_history` and follow `nextBefore`.

See the [five-person workspace pilot](docs/WORKSPACE_PILOT.md) for the two fixture scenarios, the scripted
control, and reporting for native-client observations.

For an invite-only repo roster, initialize with `synapse workspace init ... --restricted`. To enable it on an
existing workspace, set `"restricted": true` in its manifest and restart the Hub. In this mode, use individual
workspace keys and grant each member access with `synapse workspace grant <url> <member> <repo> <role>`.
`guest` can read, `member` can contribute, and `maintainer` also receives a separate human review key for
breaking contracts in that repo. Review with that key in the dashboard. Use role `none` to revoke a grant and
`synapse workspace access <url>` to list grants. Contract subscriptions deliberately share a follow-up task
with the destination repo. Access to the source contract still follows the source repo's grants.

Map a workspace repository with `synapse workspace github-repo <url> <repo> <owner/repo>`. The handoff card
links to its working branch and lets an assignee or admin link a PR from the mapped repository. The Hub
checks that its head branch matches the handoff and periodically refreshes the PR state. For a private
repository, set `SYNAPSE_GITHUB_TOKEN` on the workspace host with read access to its pull requests. A merge
appears on the card, with any outstanding checklist items still visible.

Sign in with a personal key to open **Notifications**. Each repo can show instant dashboard activity or a
digest for the last completed day in the Hub's time zone. Directly assigned handoffs and active queue offers
always appear as priority notifications. The preferences apply to the workspace dashboard.

To hand an API change to a client team, call `send_agent_handoff` from the `api` checkout with `toRepo: "web"`,
a summary of the change, and a Definition of Done. `relatedFiles` refer to paths in `web`. The task appears in
the destination's Handoffs view and MCP pulse with `api` as the source. Omit `toRepo` for an ordinary local handoff.

To route breaking changes automatically after human approval, register each consumer with
`synapse workspace subscribe <url> api "GET /orders" web --role frontend`. Use the same contract name in
`propose_contract` and include its GitHub `sourcePr` URL when available. Each subscribed repo gets one task
with a checklist after approval. Subscribed breaking changes require approval in every workflow profile.
Use `synapse workspace subscriptions <url>` to list the subscriptions and `subscribe ... --remove` to remove one.

From a connected checkout, `synapse workspace pr-status <GitHub PR URL>` previews active claims on the
changed paths, linked approvals, and cross-repo handoff status. It uses your authenticated GitHub CLI and
checks that the PR belongs to the checkout's Git remote. Add `--publish` to post or update your Synapse PR
comment. Use `--remote upstream` when upstream is the PR's base repository.
The comment groups handoff completion by consumer repo and shows the remaining checklist work for each linked task.

The workspace **Clients** view shows the latest hook report accepted by the Hub for each repo, member,
agent, and client. A report includes the hook event, mode, and server time. Claude Code and Copilot's shared
hook is shown under one label. The view also lists members with no observed hook. Use `synapse doctor` on
their checkout to inspect local setup. A report older than 15 minutes is shown as having no recent activity.

Run `synapse workspace add <repo>` on the host and restart the Hub to serve a new repository. Use
`synapse workspace backup` to back up the workspace database, or `--db <path>` for a custom database path.
The workspace manifest contains no keys. To bring in existing data, stop the standalone Hub, take a backup,
include its existing project ID in `--repos`, and start the workspace with `--db /path/to/backup.db`. Have the
team redeem fresh workspace invites and connect each checkout. Standalone `synapse hub start` still serves one project.

## Monorepo Architecture

| Package | Responsibility |
| --- | --- |
| `@synapse-mcp/core` | Pure domain entities, Zod schemas, deterministic state machines, `PrivacyGuard`, `PromptSanitizer`, POSIX path normalizer, and Hexagonal Ports. |
| `@synapse-mcp/storage-sqlite` | ACID SQLite (WAL) adapter with forward-only migrations, monotonic `seq`, idempotency, optimistic locking, TTL expiry, and Property Graph CTE traversal. |
| `@synapse-mcp/server` | Self-hosted Fastify Hub: Bearer auth, REST API, SSE live stream, HITL approvals, and A2A Agent Card + Task endpoints. |
| `@synapse-mcp/mcp-bridge` | Local Stdio MCP server (`stdout`-clean), Circuit Breaker, Context Budgeter, offline outbox/checkpoint, Git snapshot reader, and personal local Graph Brain. |
| `@synapse-mcp/cli` | `synapse` CLI for onboarding (`init`), multi-IDE rule generation, Hub startup, HITL approvals, audit log, and `doctor`. |

---

## Development & Verification

See [Coordination contract v1](docs/COORDINATION_CONTRACT_V1.md) for the exact
guarantees, executable two-client acceptance scenarios, compatibility notes and
independent IDE-agent pilot criteria. Advisory clients must honor conflict warnings before editing files.

```bash
npm run build
npm run typecheck
npm run lint
npm test
```

## License

[MIT](./LICENSE)
