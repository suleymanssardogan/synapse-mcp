export type DecisionActionKind =
  | 'contract_risk'
  | 'context_relevance'
  | 'prompt_safety'
  | 'dod_check';

export type DecisionLayer = 'rules' | 'decision_model' | 'human_escalation';

export interface DecisionChoiceRequest {
  actionKind: DecisionActionKind;
  question: string;
  context: Record<string, unknown>;
  choices: readonly string[];
}

export interface DecisionChoiceResult {
  choice: string;
  confidence: number;
  rationale: string;
  layer: DecisionLayer;
  escalateToHuman: boolean;
  latencyMs: number;
}

export interface RelevanceCandidate {
  id: string;
  text: string;
}

export interface RankedRelevance {
  id: string;
  score: number;
}

export interface DecisionEnginePort {
  decide(request: DecisionChoiceRequest): Promise<DecisionChoiceResult>;
  rankRelevance(
    query: string,
    candidates: readonly RelevanceCandidate[],
    topK?: number,
  ): Promise<RankedRelevance[]>;
}
