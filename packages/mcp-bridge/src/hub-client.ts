import { SynapseError } from '@synapse-mcp/core';

export class HubNetworkError extends Error {
  constructor(message: string, public override readonly cause?: unknown) {
    super(message);
    this.name = 'HubNetworkError';
  }
}

export function isHubNetworkError(err: unknown): err is HubNetworkError {
  return err instanceof HubNetworkError;
}

export class HubClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 5000,
  ) {}

  async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl.replace(/\/+$/, '')}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        throw new HubNetworkError(
          `Hub unreachable at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }

      const text = await res.text();
      let parsed: Record<string, unknown> | undefined;
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = undefined;
        }
      }

      if (!res.ok) {
        throw new SynapseError(
          String(parsed?.error ?? `HTTP_${res.status}`),
          String(parsed?.message ?? (text.slice(0, 200) || `Hub request failed with HTTP ${res.status}`)),
          res.status,
          parsed?.details as Record<string, unknown> | undefined,
        );
      }

      if (text && parsed === undefined) {
        throw new SynapseError('INVALID_RESPONSE', `Hub returned non-JSON response (HTTP ${res.status})`, 502);
      }
      return (parsed ?? {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
