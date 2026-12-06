# Contributing to `synapse-mcp`

Thank you for considering contributing to **synapse-mcp**!

## Architecture Rules
1. **Hexagonal Dependency Rule:** `packages/core` must never import framework or I/O libraries (no Fastify, SQLite, MCP SDK, or `node:fs`).
2. **Determinism First:** All state transitions must go through `packages/core/src/domain/state-machine.ts`. Never trust client wall-clock timestamps for event ordering.
3. **`stdout` Hygiene:** In `packages/mcp-bridge`, `stdout` is strictly reserved for MCP JSON-RPC frames. Always log to `stderr`.
4. **LLM-Free Tests:** All tests must be 100% deterministic without calling external LLM APIs.

## Local Development
```bash
npm install
npm run build
npm run typecheck
npm run lint
npm test
```

## Pull Request Checklist
- [ ] All unit and integration tests pass (`npm test`)
- [ ] TypeScript strict check passes (`npm run typecheck`)
- [ ] ESLint passes (`npm run lint`)
- [ ] New domain entities include Zod schemas and audit log coverage
