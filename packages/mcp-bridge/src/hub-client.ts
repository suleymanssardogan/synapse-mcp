import { SynapseError } from '@synapse-mcp/core';

export class HubClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 5000,
  ) {}

  async request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl.replace(/\/+$/, '')}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const text = await res.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};

      if (!res.ok) {
        throw new SynapseError(
          String(parsed.error ?? 'HUB_ERROR'),
          String(parsed.message ?? `Hub request failed with HTTP ${res.status}`),
          res.status,
          parsed.details as Record<string, unknown> | undefined,
        );
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
