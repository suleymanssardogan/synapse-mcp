# Security Policy

## Reporting a Vulnerability
If you discover a security vulnerability in `synapse-mcp`, please report it privately via GitHub Security Advisories instead of opening a public issue.

## Security Model
- **Role-Based Tokens:** `synapse-mcp` requires two distinct tokens (minimum 16 characters each):
  - `agentToken`: Issued to coding agents (`mcp-bridge`). Cannot approve/reject HITL proposals or force-release other sessions' WIP claims.
  - `adminToken`: Held only by human reviewers (`~/.synapse/credentials/<projectId>.json`, mode `0600`, outside the Git repository). Required for `/api/v1/approvals/:id/decide` and admin force-release.
- **Privacy Guard:** `metadata-only` strips `snippet` fields and fenced code blocks from prose fields and redacts common secret patterns. It is a best-effort guard rail — avoid pasting unfenced proprietary source code into free-text descriptions.
- **Indirect Prompt Injection Defense:** Shared team data returned to coding agents is sanitized and wrapped inside `<untrusted_team_data>` delimiters.
