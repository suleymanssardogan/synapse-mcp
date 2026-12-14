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
