export { CircuitBreaker, type CircuitBreakerOptions } from './harness/guardrails.js';
export { ContextBudgeter, type BudgetOptions } from './harness/context-budgeter.js';
export { SessionStore, type LocalSessionState, type OutboxEntry } from './harness/session-store.js';
export { readGitSnapshot, type GitSnapshot } from './git-context.js';
export { HubClient, HubNetworkError, isHubNetworkError } from './hub-client.js';
export { BridgeService, type BridgeServiceOptions } from './bridge-service.js';
export { createSynapseMcpServer } from './mcp-server.js';
