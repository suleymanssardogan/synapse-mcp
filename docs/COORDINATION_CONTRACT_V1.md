# Coordination contract v1

Status: executable acceptance contract for the existing 0.1.0 API. This document
separates server guarantees from behavior that participating agents must honor.

## File claims and sessions

- A claim covers normalized repository-relative file paths within a project.
  Matching paths conflict across different sessions, including different branches
  or two agents belonging to the same member. Claims in the same session do not
  conflict with each other.
- A claim may name the functions it touches per file (`symbols`). When both claims
  name functions for a file, they conflict only if a function, or a class and one
  of its members, matches. A file without names is claimed as a whole. Import
  lines never conflict.
- `PUT /api/v1/wip/:id` replaces an active claim's files and functions and renews
  its lease without releasing it. Only the owner session may do this.
- A conflict is a warning: the server persists the new active claim and returns
  `conflicts`. The agent must stop editing, coordinate, and release its conflicting
  claim. A successful HTTP response alone is not permission to edit.
- Claims do not intercept filesystem writes, merge Git branches, transmit WIP
  source contents (function names are sent), or lock functions. Unregistered edits remain invisible.
- Only the claimed owner session can release a claim through the normal API;
  the admin role may force release. Session IDs are supplied by clients sharing
  the project agent token. This is cooperative coordination, not authenticated
  isolation between mutually hostile agents.
- A lease is valid only while `expiresAt > server time`. Heartbeats renew valid
  leases with each claim's own TTL. At or after expiry, heartbeat must not revive
  the claim. Expiry appends one `wip.expired` event and increments its version.
  Reconnection requires a fresh claim and a fresh conflict check before editing.
- Heartbeat, claim and pulse operations perform lazy expiry; there is no promise
  of a background reaper running at the exact expiry instant.

## Approval and handoff

- Workflow profiles determine which proposals require approval. In `balanced`,
  breaking contracts remain pending until the admin token approves them.
- An agent token cannot approve proposals by claiming to be a human. Protecting
  the admin credential from a process that can read the same user's home directory
  still requires a separate OS permission/process boundary.
- Handoff updates require the current `expectedVersion`. A stale version fails
  rather than overwriting a newer update. In `balanced`, unchecked DoD items block
  completion. A checked boolean is a declaration; it is not independent proof
  that tests ran or that the work is correct.

## Offline recovery and graph interpretation

- WIP claims require a live Hub response and are not queued offline.
- Team lessons can be queued durably in the bridge checkpoint. Retries retain
  their idempotency key; duplicate delivery creates a single lesson. This is not
  a claim that all operations support offline writes or exactly-once transport.
- Reopening the bridge and Hub must retain session identity, queued lessons,
  approved contracts and completed handoffs.
- Impact results describe recorded graph relationships within depth/result caps.
  Empty results do not establish the absence of dependencies; this is not a full
  AST dependency analyzer. Cached offline context can be stale.
- `maxTokens` is a character-based estimate, not a tokenizer-enforced ceiling.
  The current circuit breaker is a per-key call-window limiter.

## Compatibility

No database format or API response shape changes are introduced. Existing
warning-only conflicts, profile rules, valid-lease renewal and idempotency remain
unchanged. Expired-lease resurrection is corrected: existing databases are lazily
expired on heartbeat instead of renewed. Historical audit events remain intact;
expiry adds an event using the existing schema. The schema-v1 fixture exercises
the existing forward migration and subsequent heartbeat behavior.

## Reproduce acceptance checks

Use Node >=22.5 and install dependencies, then run from the repository root:

```text
npm ci --ignore-scripts
npm run build
npx vitest run packages/storage-sqlite/test/lease-contract.test.ts packages/mcp-bridge/test/coordination-contract.test.ts
npm test
npm run typecheck
npm run lint
```

The acceptance test uses two scripted BridgeService clients, real localhost HTTP,
file-backed SQLite, checkpoint files and an owned source fixture. It closes and
reopens the Hub, database and one bridge. No model APIs or external repositories
are used. Normal shutdown/reopening does not establish power-loss/crash durability.

| Check | Required observable result |
| --- | --- |
| Two simultaneous claims of the same path | One clean response, one conflict response; both claims persisted |
| Script obeys conflict warning | One initial edit; losing script makes no edit |
| Release and retry | New claim has zero conflicts |
| Agent attempts approval | HTTP 403; proposal remains pending |
| Admin approves | Contract becomes active and appears in known graph impact |
| Incomplete DoD | Completion rejected |
| Stale handoff version | Update rejected; current state preserved |
| Claim while Hub is offline | Request fails; no offline claim queued |
| Duplicate queued lesson after reopening | Two deliveries flushed; one stored lesson |
| Lease at expiry and 1 ms later | No renewal; exactly one expiry event |
| Valid lease 1 ms before expiry | Renewal uses the claim TTL |
| Historical schema-v1 database | Migrates; expired claim stays expired; old audit hash unchanged |

## Independent IDE-agent pilot (not yet measured)

Use an owned fixture repository and two independently running coding agents with
the same Hub, distinct session IDs and their normal IDE adapters. Give both a
small change touching the same shared type and different consumers. A human
reviewer retains the admin token. Record tool traces and diffs without secrets.

Run the same task with and without Synapse, keeping task, model and starting
revision fixed. Repeat before drawing performance conclusions. Record:

- Overlapping-edit attempts, conflict warnings, edits made after a warning,
  overwritten changes and manual merge/rework time.
- Whether a breaking proposal was used before approval, whether the losing agent
  released its claim, and whether reconnecting agents re-claimed expired files.
- Task completion, application tests and reviewer intervention count.
- Input/output tokens from provider usage records, plus tool latency and total
  elapsed time. Missing provider usage must be recorded as missing.

Release gate: no overwrite after a reported conflict, no agent self-approval,
no silent stale-version update, and one stored record for duplicate lesson
delivery. Report failures as failures. Scripted acceptance alone establishes
neither IDE-agent compliance nor token/time savings.
