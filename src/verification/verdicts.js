import { buildRequirementScopeItems, classifyScopeItem, isValidScopeImpact } from "../requirements/scope.js";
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

function inferKindFromText(text) {
  const value = String(text ?? "").trim().toLowerCase();
  if (value.startsWith("conflict")) return "conflict";
  if (value.startsWith("ambiguity")) return "ambiguity";
  if (value.startsWith("missing information")) return "missing-information";
  if (value.startsWith("question")) return "question";
  return "unresolved";
}

function normalizeScopeItems(planRequirement) {
  const source =
    Array.isArray(planRequirement?.unresolvedItems) && planRequirement.unresolvedItems.length > 0
      ? planRequirement.unresolvedItems
      : Array.isArray(planRequirement?.unresolved)
        ? planRequirement.unresolved
        : [];
  const items = [];
  const seen = new Set();
  for (const raw of source) {
    if (typeof raw === "string") {
      const text = raw.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const kind = inferKindFromText(text);
      const classified = classifyScopeItem({ text, kind });
      items.push({
        text,
        kind,
        message: text,
        impact: classified.impact,
        material: classified.impact === "blocking",
        classification: classified.classification,
        source: null,
      });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const text = String(raw.text ?? raw.message ?? "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const kind = typeof raw.kind === "string" && raw.kind.trim() ? raw.kind : inferKindFromText(text);
    let impact = null;
    let classification = null;
    if (isValidScopeImpact(raw.impact)) {
      impact = raw.impact;
      classification =
        raw.classification === "recorded" || raw.classification === "inferred"
          ? raw.classification
          : "recorded";
    } else if (typeof raw.material === "boolean") {
      impact = raw.material ? "blocking" : "non-blocking";
      classification =
        raw.classification === "recorded" || raw.classification === "inferred"
          ? raw.classification
          : "recorded";
    } else {
      const classified = classifyScopeItem({ text, kind });
      impact = classified.impact;
      classification = classified.classification;
    }
    items.push({
      text,
      kind,
      message: typeof raw.message === "string" && raw.message.trim() ? raw.message.trim() : text,
      impact,
      material: impact === "blocking",
      classification,
      source: typeof raw.source === "string" ? raw.source : null,
      ...(typeof raw.id === "string" && raw.id ? { id: raw.id } : {}),
    });
  }
  return items;
}

function scopeText(items) {
  return items.map((item) => item.text).join(" | ");
}

function overallExplanation(verdict, criteriaResults, scope) {
  const pick = (outcomes) =>
    [...new Set(
      criteriaResults
        .filter((result) => outcomes.includes(result.effectiveOutcome))
        .map((result) => result.summary),
    )].join(" ");

  const material = scope?.unresolvedScopeQuestions ?? [];
  const nonBlocking = scope?.nonBlockingInformation ?? [];

  if (verdict === VERDICTS.PASS) {
    const methods = new Set(criteriaResults.map((result) => result.method));
    let explanation = "Direct evidence satisfies every acceptance criterion.";
    if (methods.size === 1 && methods.has(VERIFICATION_METHODS.FILE_INSPECTION)) {
      explanation = "Direct file-inspection evidence satisfies every acceptance criterion.";
    } else if (methods.size === 1 && methods.has(VERIFICATION_METHODS.PROJECT_TESTS)) {
      explanation = "Direct project-test evidence satisfies every acceptance criterion.";
    } else if (methods.size === 1 && methods.has(VERIFICATION_METHODS.BROWSER)) {
      explanation = "Direct browser evidence satisfies every acceptance criterion.";
    }
    if (nonBlocking.length > 0) {
      return `${explanation} Non-blocking missing information is recorded separately and does not block these verified acceptance criteria: ${scopeText(nonBlocking)}.`;
    }
    return explanation;
  }
  if (verdict === VERDICTS.FAIL) {
    return `Direct evidence contradicts at least one acceptance criterion. ${pick(["fail"])}`.trim();
  }
  if (verdict === VERDICTS.NEEDS_REVIEW) {
    const details = pick(["inconclusive", "manual-review"]);
    if (scope?.allCriteriaVerified && details.length === 0 && material.length > 0) {
      return `All acceptance criteria have direct passing evidence. The requirement needs review because material scope questions are unresolved: ${scopeText(material)}.`;
    }
    const unresolvedText = material.length > 0 ? ` Unresolved scope questions: ${scopeText(material)}` : "";
    return `Evidence is incomplete or needs human review. ${details}${unresolvedText}`.trim();
  }
  const unresolvedText = material.length > 0 ? ` Unresolved scope questions remain: ${scopeText(material)}` : "";
  return `The check was skipped because access or a prerequisite was missing. ${pick(["blocked"])}${unresolvedText}`.trim();
}

export function evaluateRequirement({
  requirement,
  planRequirement,
  criteriaResults,
  requirementSet = null,
}) {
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

  const scopeItems = requirementSet
    ? buildRequirementScopeItems(requirementSet, requirement)
    : normalizeScopeItems(planRequirement);
  const materialScopeQuestions = scopeItems.filter((item) => item.material);
  const nonBlockingInformation = scopeItems.filter((item) => !item.material);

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

  if (verdict === VERDICTS.PASS && materialScopeQuestions.length > 0) {
    verdict = VERDICTS.NEEDS_REVIEW;
  }

  const verifiedCriteria = effectiveResults
    .filter((result) => result.effectiveOutcome === "pass")
    .map((result) => ({
      index: result.index,
      criterion: result.criterion,
      method: result.method,
      summary: result.summary,
    }));
  const allCriteriaVerified = effectiveResults.every(
    (result) => result.effectiveOutcome === "pass",
  );
  const scope = {
    criteriaStatus: allCriteriaVerified
      ? "verified"
      : verifiedCriteria.length > 0
        ? "partially-verified"
        : "not-verified",
    allCriteriaVerified,
    verifiedCriteria,
    unresolvedScopeQuestions: materialScopeQuestions,
    nonBlockingInformation,
  };
  const explanation = overallExplanation(verdict, effectiveResults, scope);
  const reasons = effectiveResults.map((result) => result.summary);

  return {
    requirementId: requirement.id,
    description: requirement.description,
    method: planRequirement.method,
    verdict,
    explanation,
    reasons,
    scope,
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
