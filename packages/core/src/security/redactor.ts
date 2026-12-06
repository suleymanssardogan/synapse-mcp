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

  sanitizeText(text: string): string {
    return this.redactSecrets(text);
  }
}
