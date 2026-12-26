import {
  ContextSearchResult,
  PromptSanitizer,
  PulseData,
  Verbosity,
} from '@synapse-mcp/core';

export interface BudgetOptions {
  verbosity?: Verbosity;
  maxTokens?: number;
}

export class ContextBudgeter {
  static formatPulse(pulse: PulseData, options: BudgetOptions = {}): string {
    const verbosity: Verbosity = options.verbosity ?? 'compact';
    const maxChars = Math.max(400, (options.maxTokens ?? 1000) * 4);

    if (verbosity === 'compact') {
      const compactPayload = {
        latestSeq: pulse.latestSeq,
        sinceSeq: pulse.sinceSeq,
        activeSessions: pulse.activeSessions.map((s) => ({
          sessionId: s.sessionId,
          memberId: s.memberId,
          agentId: s.agentId,
          role: s.role,
        })),
        activeWips: pulse.activeWips.map((w) => ({
          id: w.id,
          member: w.memberId,
          agent: w.agentId,
          story: w.storyRef,
          branch: w.branch,
          files: w.files,
        })),
        pendingApprovals: pulse.pendingApprovals.map((a) => ({
          kind: a.kind,
          id: a.id,
          title: a.title,
          breaking: a.breaking,
        })),
        openHandoffs: pulse.openHandoffs.map((h) => ({
          id: h.id,
          fromProjectId: h.fromProjectId,
          to: h.assignee?.name ?? h.toAgentId ?? h.toRole,
          branch: h.workBranch ?? h.checkpoint?.branch,
          hasCheckpoint: h.checkpoint ? true : undefined,
          title: h.title,
          status: h.status,
          version: h.version,
        })),
        activeContracts: pulse.activeContracts.map((c) => ({
          id: c.id,
          name: `${c.name}@${c.contractVersion}`,
          breaking: c.breaking,
        })),
        recentDecisions: pulse.recentDecisions.map((d) => ({
          id: d.id,
          title: d.title,
          story: d.storyRef,
        })),
        deltaCount: pulse.deltaEvents.length,
        hint: 'Use get_context_detail(kind, id) for full details.',
      };
      return PromptSanitizer.wrapUntrustedData('team_pulse_compact', compactPayload, maxChars);
    }

    if (verbosity === 'normal') {
      const normalPayload = {
        latestSeq: pulse.latestSeq,
        sinceSeq: pulse.sinceSeq,
        activeSessions: pulse.activeSessions,
        activeWips: pulse.activeWips,
        pendingApprovals: pulse.pendingApprovals,
        openHandoffs: pulse.openHandoffs.map((h) => ({
          id: h.id,
          fromProjectId: h.fromProjectId,
          fromAgent: h.fromAgent,
          toRole: h.toRole,
          toAgentId: h.toAgentId,
          assignee: h.assignee?.name,
          title: h.title,
          summary: h.summary,
          status: h.status,
          version: h.version,
          dodChecklist: h.dodChecklist,
        })),
        activeContracts: pulse.activeContracts.map((c) => ({
          id: c.id,
          name: c.name,
          contractVersion: c.contractVersion,
          kind: c.kind,
          breaking: c.breaking,
          relatedFiles: c.relatedFiles,
        })),
        recentDecisions: pulse.recentDecisions.map((d) => ({
          id: d.id,
          title: d.title,
          decision: d.decision,
          relatedFiles: d.relatedFiles,
        })),
        deltaEvents: pulse.deltaEvents.slice(-15).map((e) => ({
          seq: e.seq,
          action: e.action,
          summary: e.summary,
        })),
      };
      return PromptSanitizer.wrapUntrustedData('team_pulse_normal', normalPayload, maxChars);
    }

    return PromptSanitizer.wrapUntrustedData('team_pulse_full', pulse, maxChars);
  }

  static formatSearch(result: ContextSearchResult, options: BudgetOptions = {}): string {
    const verbosity: Verbosity = options.verbosity ?? 'compact';
    const maxChars = Math.max(400, (options.maxTokens ?? 1000) * 4);

    if (verbosity === 'compact') {
      const compact = {
        decisions: result.decisions.map((d) => ({ id: d.id, title: d.title, status: d.status })),
        contracts: result.contracts.map((c) => ({
          id: c.id,
          name: `${c.name}@${c.contractVersion}`,
          status: c.status,
        })),
        lessons: result.lessons.map((l) => ({
          id: l.id,
          scope: l.scope,
          symptom: l.symptom.slice(0, 120),
        })),
        handoffs: result.handoffs.map((h) => ({
          id: h.id,
          fromProjectId: h.fromProjectId,
          title: h.title,
          to: h.assignee?.name ?? h.toAgentId ?? h.toRole,
          status: h.status,
        })),
        hint: 'Use get_context_detail(kind, id) to inspect full record.',
      };
      return PromptSanitizer.wrapUntrustedData('context_search_compact', compact, maxChars);
    }

    return PromptSanitizer.wrapUntrustedData('context_search', result, maxChars);
  }
}
