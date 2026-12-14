import {
  DecisionChoiceRequest,
  DecisionChoiceResult,
  DecisionEnginePort,
  RankedRelevance,
  RelevanceCandidate,
} from '../ports/decision-engine.port.js';
import { RuleBasedDecisionEngine } from './rule-based-engine.js';

export interface HttpDecisionEngineOptions {
  /** Base URL of an open-source System-1 decision server (Laya, Clef, ModernBERT, vLLM router, Jev proxy). */
  endpoint: string;
  apiKey?: string;
  timeoutMs?: number;
  confidenceThreshold?: number;
}

/**
 * Layer 2: Pluggable HTTP adapter for System-1 decision models (Laya, Clef, ModernBERT, Jev, Ollama).
 * Expects POST <endpoint>/v1/decide returning `{ choice, confidence, rationale? }`.
 */
export class HttpDecisionEngine implements DecisionEnginePort {
  private readonly fallback = new RuleBasedDecisionEngine();
  private readonly timeoutMs: number;
  private readonly threshold: number;

  constructor(private readonly options: HttpDecisionEngineOptions) {
    this.timeoutMs = options.timeoutMs ?? 2500;
    this.threshold = options.confidenceThreshold ?? 0.85;
  }

  async decide(request: DecisionChoiceRequest): Promise<DecisionChoiceResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const url = `${this.options.endpoint.replace(/\/+$/, '')}/v1/decide`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: JSON.stringify({
          actionKind: request.actionKind,
          question: request.question,
          context: request.context,
          choices: request.choices,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Decision model HTTP ${res.status}`);
      }

      const data = (await res.json()) as {
        choice?: string;
        confidence?: number;
        rationale?: string;
      };
      const choice =
        typeof data.choice === 'string' && request.choices.includes(data.choice)
          ? data.choice
          : (request.choices[0] ?? 'unknown');
      const confidence =
        typeof data.confidence === 'number' && Number.isFinite(data.confidence)
          ? Math.min(1, Math.max(0, data.confidence))
          : 0.5;

      return {
        choice,
        confidence,
        rationale: data.rationale ?? 'Evaluated by external System-1 decision model',
        layer: 'decision_model',
        escalateToHuman: confidence < this.threshold || choice === 'high_risk' || choice === 'unsafe',
        latencyMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async rankRelevance(
    query: string,
    candidates: readonly RelevanceCandidate[],
    topK = 5,
  ): Promise<RankedRelevance[]> {
    return this.fallback.rankRelevance(query, candidates, topK);
  }
}

export interface CascadeDecisionEngineOptions {
  /** Layer 1 deterministic rules (always runs first for hard safety checks). */
  rules?: DecisionEnginePort;
  /** Optional Layer 2 System-1 decision model (Laya / Clef / ModernBERT / Jev). */
  model?: DecisionEnginePort;
  /** Confidence floor below which decisions escalate to Human-in-the-Loop (default 0.85). */
  confidenceThreshold?: number;
}

/**
 * 4-Layer Confidence-Routed Decision Cascade (inspired by jev-harness):
 *   1. Deterministic code rules (hard safety & fast-path)
 *   2. Optional System-1 Decision Model (Laya / Clef / ModernBERT / Jev) when rules are uncertain
 *   3. Calibrated confidence gate (below threshold -> escalate to HITL)
 *   4. Graceful degradation if external decision model is unreachable
 */
export class CascadeDecisionEngine implements DecisionEnginePort {
  private readonly rules: DecisionEnginePort;
  private readonly model?: DecisionEnginePort;
  private readonly threshold: number;

  constructor(options: CascadeDecisionEngineOptions = {}) {
    this.rules = options.rules ?? new RuleBasedDecisionEngine();
    this.model = options.model;
    this.threshold = options.confidenceThreshold ?? 0.85;
  }

  async decide(request: DecisionChoiceRequest): Promise<DecisionChoiceResult> {
    const start = Date.now();
    const ruleResult = await this.rules.decide(request);

    // Layer 1 fast-path: high-confidence deterministic rule wins immediately (0ms, 0 tokens)
    if (ruleResult.confidence >= this.threshold) {
      return ruleResult;
    }

    // Layer 2: consult optional System-1 decision model when rules are below confidence floor
    if (this.model) {
      try {
        const modelResult = await this.model.decide(request);
        const escalate =
          modelResult.escalateToHuman ||
          modelResult.confidence < this.threshold ||
          modelResult.choice === 'high_risk' ||
          modelResult.choice === 'unsafe';
        return {
          ...modelResult,
          escalateToHuman: escalate,
          layer: escalate && modelResult.confidence < this.threshold ? 'human_escalation' : 'decision_model',
          latencyMs: Date.now() - start,
        };
      } catch {
        // Layer 4 graceful degradation: external model offline -> escalate safely to human
        return {
          ...ruleResult,
          rationale: `${ruleResult.rationale} (external decision model unreachable -> escalated to human)`,
          layer: 'human_escalation',
          escalateToHuman: true,
          latencyMs: Date.now() - start,
        };
      }
    }

    // Layer 3: no external model and rules below threshold -> escalate to human approval
    return {
      ...ruleResult,
      layer: 'human_escalation',
      escalateToHuman: true,
      latencyMs: Date.now() - start,
    };
  }

  async rankRelevance(
    query: string,
    candidates: readonly RelevanceCandidate[],
    topK = 5,
  ): Promise<RankedRelevance[]> {
    if (this.model) {
      try {
        return await this.model.rankRelevance(query, candidates, topK);
      } catch {
        return this.rules.rankRelevance(query, candidates, topK);
      }
    }
    return this.rules.rankRelevance(query, candidates, topK);
  }
}
