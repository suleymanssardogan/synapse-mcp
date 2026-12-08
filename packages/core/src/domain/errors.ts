export class SynapseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidStateTransitionError extends SynapseError {
  constructor(entity: string, from: string, to: string, reason?: string) {
    super(
      'INVALID_STATE_TRANSITION',
      `Invalid ${entity} state transition from "${from}" to "${to}"${reason ? `: ${reason}` : ''}`,
      409,
      { entity, from, to, reason },
    );
  }
}

export class ConcurrencyConflictError extends SynapseError {
  constructor(entity: string, id: string, expectedVersion: number) {
    super(
      'CONCURRENCY_CONFLICT',
      `Optimistic lock failed for ${entity} "${id}" at version ${expectedVersion}`,
      409,
      { entity, id, expectedVersion },
    );
  }
}

export class NotFoundError extends SynapseError {
  constructor(entity: string, id: string) {
    super('NOT_FOUND', `${entity} "${id}" not found`, 404, { entity, id });
  }
}

export class UnauthorizedError extends SynapseError {
  constructor(message = 'Unauthorized') {
    super('UNAUTHORIZED', message, 401);
  }
}

export class ForbiddenError extends SynapseError {
  constructor(message = 'Forbidden', details?: Record<string, unknown>) {
    super('FORBIDDEN', message, 403, details);
  }
}

export class CircuitBreakerOpenError extends SynapseError {
  constructor(toolName: string, retryAfterMs: number) {
    super(
      'CIRCUIT_BREAKER_OPEN',
      `Circuit breaker open for tool "${toolName}". Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
      429,
      { toolName, retryAfterMs },
    );
  }
}

export class VerificationGateError extends SynapseError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VERIFICATION_GATE_FAILED', message, 422, details);
  }
}
