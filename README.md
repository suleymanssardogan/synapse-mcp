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

**Teammate:** clone and build synapse-mcp, then in the project folder run the printed
`node /path/to/synapse-mcp/packages/cli/dist/bin.js join <url> <code>` with the path to your clone,
and add the printed MCP config to the coding agent. A clone does not provide a `synapse` command;
the printed `synapse join ...` form is for the single-file install below.

**Your own agent rules stay:** `init` and `join` add a marked Synapse section to `CLAUDE.md`, `AGENTS.md` and
`.github/copilot-instructions.md`. Text outside the markers is never changed, and running them again updates
only that section.

**Guard (Claude Code):** run `node $CLI guard install` in the project folder. Before an edit,
Claude Code asks you if a teammate holds that file (`--strict` blocks instead). After an edit the
file is claimed automatically, and claims are released when the session ends. If the hub is
unreachable the guard stays out of the way. Other coding agents still rely on the MCP tools.

**Watcher (any editor or agent):** `node $CLI watch` claims every file your checkout changed
that the main branch does not have yet, and releases them once merged.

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
- The hub speaks plain HTTP. Use it only on a trusted network or a private VPN such as
  Tailscale. Do not expose it to the internet.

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
guarantees, executable two-client acceptance scenario, compatibility notes and
independent IDE-agent pilot criteria. WIP conflicts are advisory warnings; agents
must honor them before editing files.

```bash
npm run build
npm run typecheck
npm run lint
npm test
```

## License

[MIT](./LICENSE)
