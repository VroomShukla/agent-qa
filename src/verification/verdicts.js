import { VERDICTS, VERIFICATION_METHODS } from "./constants.js";
import { VerificationError } from "./errors.js";

const REVIEW_OUTCOMES = new Set(["inconclusive", "manual-review"]);

export function combineCheckOutcomes(checkResults) {
  const outcomes = checkResults.map((result) => result.outcome);
  if (outcomes.length === 0) return "inconclusive";
  if (outcomes.includes("fail")) return "fail";
  if (outcomes.some((outcome) => REVIEW_OUTCOMES.has(outcome))) return "inconclusive";
  if (outcomes.includes("blocked")) return "blocked";
  if (outcomes.every((outcome) => outcome === "pass")) return "pass";
  return "inconclusive";
}

function overallExplanation(verdict, criteriaResults, unresolved) {
  const pick = (outcomes) =>
    [...new Set(
      criteriaResults
        .filter((result) => outcomes.includes(result.effectiveOutcome))
        .map((result) => result.summary),
    )].join(" ");

  if (verdict === VERDICTS.PASS) {
    return "Direct file-inspection evidence satisfies every acceptance criterion.";
  }
  if (verdict === VERDICTS.FAIL) {
    return `Direct evidence contradicts at least one acceptance criterion. ${pick(["fail"])}`.trim();
  }
  if (verdict === VERDICTS.NEEDS_REVIEW) {
    const details = pick(["inconclusive", "manual-review"]);
    const unresolvedText =
      Array.isArray(unresolved) && unresolved.length > 0
        ? ` Unresolved questions: ${unresolved.join(" | ")}`
        : "";
    return `Evidence is incomplete or needs human review. ${details}${unresolvedText}`.trim();
  }
  return `The check was skipped because access or a prerequisite was missing. ${pick(["blocked"])}`.trim();
}

export function evaluateRequirement({ requirement, planRequirement, criteriaResults }) {
  if (!Array.isArray(criteriaResults) || criteriaResults.length === 0) {
    throw new VerificationError(
      `Requirement ${requirement?.id ?? "unknown"} has no criterion results.`,
      "NO_CRITERION_RESULTS",
    );
  }
  const evidenceIds = [];
  const checkIds = [];
  const effectiveResults = criteriaResults.map((result) => {
    if (!Array.isArray(result.evidenceIds) || result.evidenceIds.length === 0) {
      throw new VerificationError(
        `Criterion ${result.index} of requirement ${requirement.id} has no evidence reference.`,
        "EVIDENCE_REQUIRED",
      );
    }
    for (const evidenceId of result.evidenceIds) {
      if (!evidenceIds.includes(evidenceId)) evidenceIds.push(evidenceId);
    }
    for (const checkId of Array.isArray(result.checkIds) ? result.checkIds : []) {
      if (!checkIds.includes(checkId)) checkIds.push(checkId);
    }
    const effectiveOutcome =
      result.method === VERIFICATION_METHODS.MANUAL_REVIEW ? "manual-review" : result.outcome;
    return { ...result, effectiveOutcome };
  });

  if (evidenceIds.length === 0) {
    throw new VerificationError(
      `Requirement ${requirement.id} has no evidence reference. Every verdict needs evidence.`,
      "EVIDENCE_REQUIRED",
    );
  }

  let verdict;
  if (effectiveResults.some((result) => result.effectiveOutcome === "fail")) {
    verdict = VERDICTS.FAIL;
  } else if (effectiveResults.some((result) => REVIEW_OUTCOMES.has(result.effectiveOutcome))) {
    verdict = VERDICTS.NEEDS_REVIEW;
  } else if (effectiveResults.some((result) => result.effectiveOutcome === "blocked")) {
    verdict = VERDICTS.NOT_TESTED;
  } else if (effectiveResults.every((result) => result.effectiveOutcome === "pass")) {
    verdict = VERDICTS.PASS;
  } else {
    verdict = VERDICTS.NEEDS_REVIEW;
  }

  const unresolved = Array.isArray(planRequirement?.unresolved) ? planRequirement.unresolved : [];
  if (verdict === VERDICTS.PASS && unresolved.length > 0) {
    verdict = VERDICTS.NEEDS_REVIEW;
  }

  const explanation = overallExplanation(verdict, effectiveResults, unresolved);
  const reasons = effectiveResults.map((result) => result.summary);

  return {
    requirementId: requirement.id,
    description: requirement.description,
    method: planRequirement.method,
    verdict,
    explanation,
    reasons,
    evidenceIds,
    checkIds,
    criteria: effectiveResults.map((result) => ({
      index: result.index,
      criterion: result.criterion,
      method: result.method,
      outcome: result.effectiveOutcome,
      summary: result.summary,
      evidenceIds: result.evidenceIds,
      checkIds: result.checkIds ?? [],
    })),
  };
}

export function overallResultFromVerdicts(verdicts) {
  const values = (Array.isArray(verdicts) ? verdicts : []).map((entry) =>
    typeof entry === "string" ? entry : entry?.verdict,
  );
  if (values.includes(VERDICTS.FAIL)) return VERDICTS.FAIL;
  if (values.includes(VERDICTS.NEEDS_REVIEW)) return VERDICTS.NEEDS_REVIEW;
  if (values.includes(VERDICTS.NOT_TESTED)) return VERDICTS.NOT_TESTED;
  if (values.length > 0 && values.every((value) => value === VERDICTS.PASS)) return VERDICTS.PASS;
  return VERDICTS.NOT_TESTED;
}

export function summarizeVerdicts(verdicts) {
  const summary = {
    total: Array.isArray(verdicts) ? verdicts.length : 0,
    pass: 0,
    fail: 0,
    needsReview: 0,
    notTested: 0,
  };
  for (const entry of Array.isArray(verdicts) ? verdicts : []) {
    if (entry.verdict === VERDICTS.PASS) summary.pass += 1;
    else if (entry.verdict === VERDICTS.FAIL) summary.fail += 1;
    else if (entry.verdict === VERDICTS.NEEDS_REVIEW) summary.needsReview += 1;
    else if (entry.verdict === VERDICTS.NOT_TESTED) summary.notTested += 1;
  }
  return summary;
}
