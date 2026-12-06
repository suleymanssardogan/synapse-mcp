import {
  DodItem,
  GovernanceStatus,
  HandoffStatus,
  WorkflowProfile,
} from './entities.js';
import { InvalidStateTransitionError, VerificationGateError } from './errors.js';

const GOVERNANCE_TRANSITIONS: Record<GovernanceStatus, readonly GovernanceStatus[]> = {
  draft: ['pending_approval', 'active', 'rejected'],
  pending_approval: ['active', 'rejected'],
  active: ['superseded', 'archived'],
  rejected: ['archived'],
  superseded: ['archived'],
  archived: [],
};

const HANDOFF_TRANSITIONS: Record<HandoffStatus, readonly HandoffStatus[]> = {
  open: ['in_progress', 'pending_approval', 'done', 'rejected'],
  in_progress: ['pending_approval', 'done', 'rejected'],
  pending_approval: ['done', 'rejected', 'in_progress'],
  done: [],
  rejected: ['open'],
};

export function assertGovernanceTransition(
  entity: 'decision' | 'contract',
  from: GovernanceStatus,
  to: GovernanceStatus,
): void {
  const allowed = GOVERNANCE_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new InvalidStateTransitionError(entity, from, to);
  }
}

export function assertHandoffTransition(
  from: HandoffStatus,
  to: HandoffStatus,
  dodChecklist: DodItem[] = [],
  requireDodComplete = false,
): void {
  const allowed = HANDOFF_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new InvalidStateTransitionError('handoff', from, to);
  }
  if ((to === 'done' || to === 'pending_approval') && requireDodComplete && dodChecklist.length > 0) {
    const unverified = dodChecklist.filter((d) => !d.verified).map((d) => d.item);
    if (unverified.length > 0) {
      throw new VerificationGateError(
        `Cannot transition handoff to "${to}" while DoD items remain unverified`,
        { unverified },
      );
    }
  }
}

export interface WorkflowPolicyRules {
  requireStoryRefOnWip: boolean;
  requireApprovalForDecision: boolean;
  requireApprovalForContract: (breaking: boolean) => boolean;
  requireApprovalForHandoffDone: boolean;
  requireDodVerifiedForHandoffDone: boolean;
}

export function getWorkflowPolicy(profile: WorkflowProfile): WorkflowPolicyRules {
  switch (profile) {
    case 'strict-agile':
      return {
        requireStoryRefOnWip: true,
        requireApprovalForDecision: true,
        requireApprovalForContract: () => true,
        requireApprovalForHandoffDone: true,
        requireDodVerifiedForHandoffDone: true,
      };
    case 'balanced':
      return {
        requireStoryRefOnWip: false,
        requireApprovalForDecision: true,
        requireApprovalForContract: (breaking: boolean) => breaking,
        requireApprovalForHandoffDone: false,
        requireDodVerifiedForHandoffDone: true,
      };
    case 'flow':
      return {
        requireStoryRefOnWip: false,
        requireApprovalForDecision: false,
        requireApprovalForContract: () => false,
        requireApprovalForHandoffDone: false,
        requireDodVerifiedForHandoffDone: false,
      };
  }
}

export function resolveInitialGovernanceStatus(
  profile: WorkflowProfile,
  entity: 'decision' | 'contract',
  breaking = false,
): GovernanceStatus {
  const policy = getWorkflowPolicy(profile);
  const needsApproval =
    entity === 'decision'
      ? policy.requireApprovalForDecision
      : policy.requireApprovalForContract(breaking);
  return needsApproval ? 'pending_approval' : 'active';
}
