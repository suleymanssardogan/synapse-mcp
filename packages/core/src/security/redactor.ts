import { PrivacyMode } from '../domain/entities.js';

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'openai_key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: 'db_uri_creds', regex: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s]+:[^@\s]+@/gi },
  {
    name: 'env_secret_assignment',
    regex: /\b([A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*["']?[^\s"']{6,}["']?/g,
  },
];

const FENCED_CODE_REGEX = /```[\s\S]*?(?:```|$)/g;

/**
 * Best-effort privacy filter applied before data leaves a developer's machine.
 *
 * - Secrets are always redacted (both modes).
 * - `metadata-only` drops the dedicated `snippet` field and strips fenced code blocks
 *   from free-text fields. It cannot detect unfenced code pasted into prose, so it is a
 *   guard rail, not a guarantee.
 */
export class PrivacyGuard {
  constructor(private readonly mode: PrivacyMode) {}

  getMode(): PrivacyMode {
    return this.mode;
  }

  redactSecrets(input: string): string {
    let output = input;
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.name === 'env_secret_assignment') {
        output = output.replace(pattern.regex, '$1=[REDACTED]');
      } else if (pattern.name === 'db_uri_creds') {
        output = output.replace(pattern.regex, '$1://[REDACTED]@');
      } else if (pattern.name === 'bearer_token') {
        output = output.replace(pattern.regex, 'Bearer [REDACTED]');
      } else {
        output = output.replace(pattern.regex, '[REDACTED]');
      }
    }
    return output;
  }

  sanitizeSnippet(snippet: string | undefined): string | undefined {
    if (!snippet) {
      return undefined;
    }
    if (this.mode === 'metadata-only') {
      return undefined;
    }
    return this.redactSecrets(snippet);
  }

  /** Free-text prose fields (summary, context, resolution, intent...). */
  sanitizeText(text: string): string {
    const redacted = this.redactSecrets(text);
    if (this.mode === 'metadata-only') {
      return redacted.replace(FENCED_CODE_REGEX, '[CODE_BLOCK_REMOVED: metadata-only]');
    }
    return redacted;
  }

  /** Structured metadata that is legitimately code-like (e.g. contract schemas): secrets only. */
  sanitizeStructured(text: string): string {
    return this.redactSecrets(text);
  }
}
