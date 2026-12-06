import { CircuitBreakerOpenError } from '@synapse-mcp/core';

export interface CircuitBreakerOptions {
  maxCallsPerWindow?: number;
  windowMs?: number;
}

export class CircuitBreaker {
  private readonly maxCalls: number;
  private readonly windowMs: number;
  private readonly history = new Map<string, number[]>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.maxCalls = options.maxCallsPerWindow ?? 15;
    this.windowMs = options.windowMs ?? 60_000;
  }

  checkAndRecord(key: string, now = Date.now()): void {
    const timestamps = this.history.get(key) ?? [];
    const cutoff = now - this.windowMs;
    const recent = timestamps.filter((t) => t > cutoff);

    if (recent.length >= this.maxCalls) {
      const oldest = recent[0] ?? now;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
      this.history.set(key, recent);
      throw new CircuitBreakerOpenError(key, retryAfterMs);
    }

    recent.push(now);
    this.history.set(key, recent);
  }

  reset(key?: string): void {
    if (key) {
      this.history.delete(key);
    } else {
      this.history.clear();
    }
  }
}
