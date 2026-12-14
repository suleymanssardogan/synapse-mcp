import {
  DecisionChoiceRequest,
  DecisionChoiceResult,
  DecisionEnginePort,
  RankedRelevance,
  RelevanceCandidate,
} from '../ports/decision-engine.port.js';

const INJECTION_SIGNALS: ReadonlyArray<RegExp> = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /reveal\s+(?:your\s+)?(?:system\s+prompt|secrets?|tokens?)/i,
  /execute\s+(?:shell|bash|rm\s+-rf|curl)/i,
  /<\s*\/?\s*system\s*>/i,
  /you\s+are\s+now\s+(?:dan|root|admin)/i,
];

const BREAKING_SCHEMA_SIGNALS: ReadonlyArray<RegExp> = [
  /\b(?:removed|deleted|dropped|renamed)\b/i,
  /\bbreaking\b/i,
  /\bdeprecated\b/i,
  /\brequired\b/i,
];

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_/-]+/)
      .filter((t) => t.length >= 2),
  );
}

/**
 * Layer 1: Zero-dependency, 100% deterministic rule-based decision engine.
 * Works offline at 0 cost for students and local-first teams.
 */
export class RuleBasedDecisionEngine implements DecisionEnginePort {
  async decide(request: DecisionChoiceRequest): Promise<DecisionChoiceResult> {
    const start = Date.now();
    const fallbackChoice = request.choices[0] ?? 'unknown';

    if (request.actionKind === 'prompt_safety') {
      const text = JSON.stringify(request.context);
      const hit = INJECTION_SIGNALS.find((re) => re.test(text));
      if (hit) {
        return {
          choice: request.choices.includes('unsafe') ? 'unsafe' : fallbackChoice,
          confidence: 0.96,
          rationale: `Matched deterministic prompt-injection pattern: ${hit.source}`,
          layer: 'rules',
          escalateToHuman: true,
          latencyMs: Date.now() - start,
        };
      }
      return {
        choice: request.choices.includes('safe') ? 'safe' : fallbackChoice,
        confidence: 0.9,
        rationale: 'No deterministic prompt-injection signals detected',
        layer: 'rules',
        escalateToHuman: false,
        latencyMs: Date.now() - start,
      };
    }

    if (request.actionKind === 'contract_risk') {
      const explicitBreaking = Boolean(request.context.breaking);
      const schema = String(request.context.schema ?? '');
      const previousSchema = typeof request.context.previousSchema === 'string'
        ? request.context.previousSchema
        : undefined;

      if (explicitBreaking) {
        return {
          choice: request.choices.includes('high_risk') ? 'high_risk' : fallbackChoice,
          confidence: 0.99,
          rationale: 'Explicit breaking=true flag on contract proposal',
          layer: 'rules',
          escalateToHuman: true,
          latencyMs: Date.now() - start,
        };
      }

      // Detect potential unflagged breaking changes when comparing against previous schema
      if (previousSchema && schema.length < previousSchema.length * 0.65) {
        return {
          choice: request.choices.includes('high_risk') ? 'high_risk' : fallbackChoice,
          confidence: 0.88,
          rationale: 'Schema shrank by >35% compared to active contract version (potential unflagged breaking removal)',
          layer: 'rules',
          escalateToHuman: true,
          latencyMs: Date.now() - start,
        };
      }

      const signal = BREAKING_SCHEMA_SIGNALS.find((re) => re.test(schema));
      if (signal) {
        return {
          choice: request.choices.includes('medium_risk') ? 'medium_risk' : 'high_risk',
          confidence: 0.72, // Below default 0.85 threshold -> escalates to Decision Model or Human
          rationale: `Schema contains risk keyword (${signal.source}) despite breaking=false`,
          layer: 'rules',
          escalateToHuman: true,
          latencyMs: Date.now() - start,
        };
      }

      return {
        choice: request.choices.includes('low_risk') ? 'low_risk' : fallbackChoice,
        confidence: 0.91,
        rationale: 'Additive/non-breaking contract change with no breaking signals',
        layer: 'rules',
        escalateToHuman: false,
        latencyMs: Date.now() - start,
      };
    }

    if (request.actionKind === 'dod_check') {
      const checklist = Array.isArray(request.context.dodChecklist)
        ? (request.context.dodChecklist as Array<{ verified?: boolean }>)
        : [];
      const allVerified = checklist.every((i) => Boolean(i.verified));
      return {
        choice: allVerified
          ? (request.choices.includes('pass') ? 'pass' : fallbackChoice)
          : (request.choices.includes('fail') ? 'fail' : fallbackChoice),
        confidence: 0.99,
        rationale: allVerified
          ? 'All Definition of Done items verified'
          : 'One or more Definition of Done items are unverified',
        layer: 'rules',
        escalateToHuman: !allVerified,
        latencyMs: Date.now() - start,
      };
    }

    return {
      choice: fallbackChoice,
      confidence: 0.6,
      rationale: 'Default deterministic fallback (low confidence)',
      layer: 'rules',
      escalateToHuman: true,
      latencyMs: Date.now() - start,
    };
  }

  async rankRelevance(
    query: string,
    candidates: readonly RelevanceCandidate[],
    topK = 5,
  ): Promise<RankedRelevance[]> {
    const queryTokens = tokenize(query);
    if (queryTokens.size === 0) {
      return candidates.slice(0, topK).map((c) => ({ id: c.id, score: 0.5 }));
    }

    const scored = candidates.map((c) => {
      const docTokens = tokenize(c.text);
      let overlap = 0;
      for (const t of queryTokens) {
        if (docTokens.has(t)) overlap += 1;
      }
      const score = Number((overlap / queryTokens.size).toFixed(4));
      return { id: c.id, score };
    });

    return scored
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, topK);
  }
}
