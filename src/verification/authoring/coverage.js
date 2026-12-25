import { redactEndpointFields } from "../../cli/endpoints.js";
import { buildRequirementScopeItems } from "../../requirements/scope.js";
import { VERIFICATION_METHODS } from "../constants.js";
import { VerificationError } from "../errors.js";
import { redactDeep } from "../redact.js";
import { proposalCheckMatchesCriterion } from "./apply.js";
import {
  PROPOSAL_STATUS,
  loadRunAuthoringState,
  readProposalDocument,
} from "./proposals.js";

const CATEGORY = Object.freeze({
  EXECUTABLE: "executable",
  ACCEPTED_PROPOSAL: "accepted-proposal",
  PENDING_PROPOSAL: "pending-proposal",
  REJECTED_PROPOSAL: "rejected-proposal",
  MANUAL_REVIEW: "manual-review",
  NO_SAFE_PROPOSAL: "no-safe-proposal",
});

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function statusCounts(proposals, status) {
  return proposals.filter((proposal) => proposal?.status === status).length;
}

export function computeCoverage({
  run,
  plan,
  snapshot,
  proposalDocument = null,
  proposalError = null,
  generatedAt = new Date().toISOString(),
}) {
  const proposals = Array.isArray(proposalDocument?.proposals)
    ? proposalDocument.proposals
    : [];
  const planRequirements = new Map(
    (Array.isArray(plan?.requirements) ? plan.requirements : [])
      .filter((entry) => entry && typeof entry.requirementId === "string")
      .map((entry) => [entry.requirementId, entry]),
  );

  const requirements = [];
  const gaps = [];
  const summary = {
    requirements: 0,
    criteria: 0,
    executableCriteria: 0,
    acceptedProposalCriteria: 0,
    pendingProposalCriteria: 0,
    rejectedProposalCriteria: 0,
    manualReviewCriteria: 0,
    noSafeProposalCriteria: 0,
    manualReviewRequirements: 0,
    unresolvedScopeRequirements: 0,
    gaps: 0,
    covered: false,
  };

  for (const requirement of Array.isArray(snapshot?.requirements)
    ? snapshot.requirements
    : []) {
    summary.requirements += 1;
    const planRequirement = planRequirements.get(requirement.id) ?? null;
    const planMethod = planRequirement?.method ?? VERIFICATION_METHODS.MANUAL_REVIEW;
    const materialScope = buildRequirementScopeItems(snapshot, requirement).filter(
      (item) => item.material === true,
    );
    const manualReviewRequirement =
      planMethod === VERIFICATION_METHODS.MANUAL_REVIEW || materialScope.length > 0;
    const manualReviewReasons = [];
    if (planMethod === VERIFICATION_METHODS.MANUAL_REVIEW) {
      manualReviewReasons.push("The requirement method is manual-review.");
    }
    for (const item of materialScope) {
      manualReviewReasons.push(`Unresolved material scope question: ${item.text}`);
    }
    if (manualReviewRequirement) summary.manualReviewRequirements += 1;
    if (materialScope.length > 0) summary.unresolvedScopeRequirements += 1;

    const criteria = (Array.isArray(requirement.acceptanceCriteria)
      ? requirement.acceptanceCriteria
      : []
    ).map((criterionText, index) => {
      summary.criteria += 1;
      const planCriterion =
        (Array.isArray(planRequirement?.criteria)
          ? planRequirement.criteria.find((entry) => entry?.index === index)
          : null) ??
        planRequirement?.criteria?.[index] ??
        null;
      const method = planCriterion?.method ?? VERIFICATION_METHODS.MANUAL_REVIEW;
      const executable =
        method !== VERIFICATION_METHODS.MANUAL_REVIEW &&
        Array.isArray(planCriterion?.checks) &&
        planCriterion.checks.length > 0;
      const related = proposals.filter(
        (proposal) =>
          proposal?.requirementId === requirement.id &&
          proposal?.criterionIndex === index,
      );
      const pendingProposalIds = related
        .filter((proposal) => proposal.status === PROPOSAL_STATUS.PENDING)
        .map((proposal) => proposal.id);
      const acceptedProposals = related.filter(
        (proposal) =>
          proposal.status === PROPOSAL_STATUS.ACCEPTED &&
          proposalCheckMatchesCriterion(proposal, planCriterion),
      );
      const acceptedProposalIds = acceptedProposals.map((proposal) => proposal.id);
      const rejectedProposals = related.filter(
        (proposal) => proposal.status === PROPOSAL_STATUS.REJECTED,
      );
      const rejectedProposalIds = rejectedProposals.map((proposal) => proposal.id);
      const staleProposals = related.filter(
        (proposal) =>
          proposal.status === PROPOSAL_STATUS.STALE ||
          (proposal.status === PROPOSAL_STATUS.ACCEPTED &&
            !acceptedProposalIds.includes(proposal.id)),
      );
      const staleProposalIds = staleProposals.map((proposal) => proposal.id);

      let category;
      let code = null;
      let explanation = null;
      let gapProposalIds = [];
      if (executable) {
        category = acceptedProposalIds.length > 0
          ? CATEGORY.ACCEPTED_PROPOSAL
          : CATEGORY.EXECUTABLE;
        summary.executableCriteria += 1;
        if (acceptedProposalIds.length > 0) summary.acceptedProposalCriteria += 1;
      } else if (pendingProposalIds.length > 0) {
        category = CATEGORY.PENDING_PROPOSAL;
        code = "pending-human-review";
        explanation = `Pending proposal${pendingProposalIds.length > 1 ? "s" : ""} ${pendingProposalIds.join(", ")} need human review and acceptance before this criterion is executable.`;
        gapProposalIds = pendingProposalIds;
        summary.pendingProposalCriteria += 1;
      } else if (materialScope.length > 0) {
        const rejectedText =
          rejectedProposals.length > 0
            ? ` Model proposals for this criterion were rejected: ${rejectedProposals
                .map(
                  (proposal) =>
                    `${proposal.id}: ${proposal.rejectionReason ?? "no reason recorded"}`,
                )
                .join(" | ")}.`
            : "";
        const staleText =
          staleProposals.length > 0
            ? ` Stale proposals: ${staleProposals
                .map(
                  (proposal) =>
                    `${proposal.id}: ${proposal.staleReason ?? "The proposal is outdated."}`,
                )
                .join(" | ")}.`
            : "";
        category = CATEGORY.MANUAL_REVIEW;
        code = "unresolved-requirement-scope";
        explanation = `The requirement has unresolved material scope questions and must stay in manual review: ${materialScope
          .map((item) => item.text)
          .join(" | ")}.${rejectedText}${staleText}`;
        gapProposalIds = [...rejectedProposalIds, ...staleProposalIds];
        summary.manualReviewCriteria += 1;
      } else if (rejectedProposalIds.length > 0) {
        const staleText =
          staleProposals.length > 0
            ? ` Stale proposals: ${staleProposals
                .map(
                  (proposal) =>
                    `${proposal.id}: ${proposal.staleReason ?? "The proposal is outdated."}`,
                )
                .join(" | ")}.`
            : "";
        category = CATEGORY.REJECTED_PROPOSAL;
        code = "rejected-proposal";
        explanation = `Proposals for this criterion were rejected: ${rejectedProposals
          .map(
            (proposal) =>
              `${proposal.id}: ${proposal.rejectionReason ?? "no reason recorded"}`,
          )
          .join(" | ")}.${staleText}`;
        gapProposalIds = [...rejectedProposalIds, ...staleProposalIds];
        summary.rejectedProposalCriteria += 1;
      } else if (staleProposalIds.length > 0) {
        category = CATEGORY.NO_SAFE_PROPOSAL;
        code = "stale-proposal";
        explanation = `Proposals for this criterion are stale: ${staleProposals
          .map(
            (proposal) =>
              `${proposal.id}: ${proposal.staleReason ?? "The proposal is outdated."}`,
          )
          .join(" | ")} Generate new proposals or map a check manually.`;
        gapProposalIds = staleProposalIds;
        summary.noSafeProposalCriteria += 1;
      } else {
        category = CATEGORY.NO_SAFE_PROPOSAL;
        code = "no-safe-proposal";
        explanation = `No safe proposal is available for this criterion. ${manualReviewReasons.join(" ")} It requires manual review or a manual check mapping.`;
        summary.noSafeProposalCriteria += 1;
      }

      const gap = explanation
        ? {
            requirementId: requirement.id,
            criterionIndex: index,
            criterionNumber: index + 1,
            category,
            code,
            explanation,
            proposalIds: gapProposalIds,
          }
        : null;
      if (gap) gaps.push(gap);

      return {
        requirementId: requirement.id,
        criterionIndex: index,
        criterionNumber: index + 1,
        criterion: criterionText,
        method,
        executable,
        viaAcceptedProposal: acceptedProposalIds.length > 0,
        category,
        acceptedProposalIds,
        pendingProposalIds,
        rejectedProposalIds,
        staleProposalIds,
        gap,
      };
    });

    requirements.push({
      requirementId: requirement.id,
      description: requirement.description,
      method: planMethod,
      manualReviewRequirement,
      materialUnresolvedScope: materialScope.length > 0,
      manualReviewReasons,
      criteria,
    });
  }

  summary.gaps = gaps.length;
  summary.covered = gaps.length === 0;

  const proposalSummary = {
    total: proposals.length,
    pending: statusCounts(proposals, PROPOSAL_STATUS.PENDING),
    accepted: statusCounts(proposals, PROPOSAL_STATUS.ACCEPTED),
    rejected: statusCounts(proposals, PROPOSAL_STATUS.REJECTED),
    stale: statusCounts(proposals, PROPOSAL_STATUS.STALE),
    validatorRejections: proposals.filter(
      (proposal) =>
        proposal?.status === PROPOSAL_STATUS.REJECTED &&
        proposal.rejectedBy === "validator",
    ).length,
    readable: proposalError === null || proposalError === undefined,
    error: proposalError ?? null,
  };

  return redactEndpointFields(redactDeep({
    schemaVersion: 1,
    kind: "agent-qa-verification-coverage",
    generatedAt,
    runId: run?.id ?? null,
    taskId: run?.taskId ?? null,
    runStatus: run?.status ?? null,
    requirementSet: {
      version: snapshot?.version ?? null,
      contentHash: run?.requirementSet?.contentHash ?? null,
    },
    contextHash: proposalDocument?.context?.hash ?? null,
    provider: proposalDocument?.context?.provider ?? null,
    proposals: proposalSummary,
    summary,
    manualReviewRequirements: requirements
      .filter((requirement) => requirement.manualReviewRequirement)
      .map((requirement) => ({
        requirementId: requirement.requirementId,
        description: requirement.description,
        method: requirement.method,
        reasons: requirement.manualReviewReasons,
      })),
    requirements,
    gaps,
  }));
}

export async function loadRunCoverage({
  cwd,
  runId,
  persist = false,
  now = () => new Date(),
}) {
  const state = await loadRunAuthoringState({ cwd, runId });
  let proposalDocument = null;
  let proposalError = null;
  try {
    const loaded = await readProposalDocument({
      cwd,
      runId,
      run: state.run,
      snapshot: state.snapshot,
      plan: state.plan,
      persist,
      now,
    });
    proposalDocument = loaded.doc;
  } catch (error) {
    if (error instanceof VerificationError) {
      proposalError = error.message;
    } else {
      throw error;
    }
  }
  return computeCoverage({
    run: state.run,
    plan: state.plan,
    snapshot: state.snapshot,
    proposalDocument,
    proposalError,
    generatedAt: toIso(now),
  });
}

export function formatCoverageText(coverage) {
  if (!coverage || typeof coverage !== "object") {
    return "Verification coverage: unavailable.\n";
  }
  const summary = coverage.summary ?? {};
  const proposals = coverage.proposals ?? {};
  const lines = [
    `Verification coverage: ${coverage.runId ?? "unknown"}`,
    `Task: ${coverage.taskId ?? "unknown"}`,
    `Generated: ${coverage.generatedAt ?? "unknown"}`,
    `Context SHA-256: ${coverage.contextHash ?? "none recorded"}`,
    `Proposals readable: ${proposals.readable ? "yes" : "no"}${
      proposals.error ? ` (${proposals.error})` : ""
    }`,
    `Proposals: total ${proposals.total ?? 0}, pending ${proposals.pending ?? 0}, accepted ${proposals.accepted ?? 0}, rejected ${proposals.rejected ?? 0} (validator ${proposals.validatorRejections ?? 0}), stale ${proposals.stale ?? 0}`,
    `Criteria: total ${summary.criteria ?? 0}; executable ${summary.executableCriteria ?? 0}; accepted-proposal ${summary.acceptedProposalCriteria ?? 0}; pending-proposal ${summary.pendingProposalCriteria ?? 0}; rejected-proposal ${summary.rejectedProposalCriteria ?? 0}; manual-review ${summary.manualReviewCriteria ?? 0}; no-safe-proposal ${summary.noSafeProposalCriteria ?? 0}`,
    `Coverage complete: ${summary.covered ? "yes" : "no"}`,
    "",
    `Manual-review requirements (${(coverage.manualReviewRequirements ?? []).length}):`,
  ];
  const manual = Array.isArray(coverage.manualReviewRequirements)
    ? coverage.manualReviewRequirements
    : [];
  if (manual.length === 0) {
    lines.push("  None.");
  } else {
    for (const requirement of manual) {
      lines.push(
        `  [${requirement.requirementId}] ${requirement.method} - ${requirement.description ?? ""}`,
      );
      for (const reason of requirement.reasons ?? []) {
        lines.push(`    Reason: ${reason}`);
      }
    }
  }
  lines.push("", "Criteria:");
  for (const requirement of coverage.requirements ?? []) {
    for (const criterion of requirement.criteria ?? []) {
      const suffix = criterion.viaAcceptedProposal ? " via accepted proposal" : "";
      lines.push(
        `  [${criterion.requirementId} criterion ${criterion.criterionNumber}] ${criterion.category}${suffix} (${criterion.method}): ${criterion.criterion}`,
      );
      if (criterion.gap) {
        lines.push(`    Gap: ${criterion.gap.code} - ${criterion.gap.explanation}`);
      }
    }
  }
  lines.push("", `Coverage gaps (${(coverage.gaps ?? []).length}):`);
  if (!Array.isArray(coverage.gaps) || coverage.gaps.length === 0) {
    lines.push("  None. Every criterion has an executable check.");
  } else {
    for (const gap of coverage.gaps) {
      const proposalText =
        Array.isArray(gap.proposalIds) && gap.proposalIds.length > 0
          ? ` [proposals: ${gap.proposalIds.join(", ")}]`
          : "";
      lines.push(
        `  [${gap.requirementId} criterion ${gap.criterionNumber}] ${gap.category} (${gap.code}): ${gap.explanation}${proposalText}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatCoverageMarkdownLines(coverage) {
  const lines = ["## Verification coverage", ""];
  if (!coverage || typeof coverage !== "object") {
    lines.push("No verification coverage information was recorded.", "");
    return lines;
  }
  const summary = coverage.summary ?? {};
  const proposals = coverage.proposals ?? {};
  lines.push(
    `- **Context SHA-256:** ${coverage.contextHash ? `\`${coverage.contextHash}\`` : "none recorded"}`,
    `- **Coverage complete:** ${summary.covered ? "yes" : "no"}`,
    `- **Criteria:** total ${summary.criteria ?? 0}`,
    `- **Executable criteria:** ${summary.executableCriteria ?? 0}`,
    `- **Accepted-proposal criteria:** ${summary.acceptedProposalCriteria ?? 0}`,
    `- **Pending-proposal criteria:** ${summary.pendingProposalCriteria ?? 0}`,
    `- **Rejected-proposal criteria:** ${summary.rejectedProposalCriteria ?? 0}`,
    `- **Manual-review criteria:** ${summary.manualReviewCriteria ?? 0}`,
    `- **No-safe-proposal criteria:** ${summary.noSafeProposalCriteria ?? 0}`,
    `- **Manual-review requirements:** ${summary.manualReviewRequirements ?? 0}`,
    `- **Proposals:** total ${proposals.total ?? 0}, pending ${proposals.pending ?? 0}, accepted ${proposals.accepted ?? 0}, rejected ${proposals.rejected ?? 0}, stale ${proposals.stale ?? 0}`,
  );
  if (proposals.error) {
    lines.push(`- **Proposal data error:** ${proposals.error}`);
  }
  lines.push("", "### Coverage gaps", "");
  if (!Array.isArray(coverage.gaps) || coverage.gaps.length === 0) {
    lines.push("No coverage gaps. Every criterion has an executable check.", "");
  } else {
    for (const gap of coverage.gaps) {
      const proposalText =
        Array.isArray(gap.proposalIds) && gap.proposalIds.length > 0
          ? ` (proposals: ${gap.proposalIds.join(", ")})`
          : "";
      lines.push(
        `- **${gap.requirementId} criterion ${gap.criterionNumber}** [${gap.category}, ${gap.code}]: ${gap.explanation}${proposalText}`,
      );
    }
    lines.push("");
  }
  if (Array.isArray(coverage.manualReviewRequirements) && coverage.manualReviewRequirements.length > 0) {
    lines.push("### Manual-review requirements", "");
    for (const requirement of coverage.manualReviewRequirements) {
      lines.push(`- **${requirement.requirementId}** (${requirement.method}):`);
      for (const reason of requirement.reasons ?? []) {
        lines.push(`  - ${reason}`);
      }
    }
    lines.push("");
  }
  return lines;
}
