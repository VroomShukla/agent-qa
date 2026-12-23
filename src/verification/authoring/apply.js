import { createHash } from "node:crypto";
import { buildRequirementScopeItems } from "../../requirements/scope.js";
import { validateBrowserRecipe } from "../browser/recipe.js";
import { validateLocalBaseUrl } from "../browser/policy.js";
import { VERIFICATION_METHODS } from "../constants.js";
import { VerificationError } from "../errors.js";
import {
  checkProjectPathPolicy,
  validateRelativeProjectPath,
} from "../methods/file-inspection.js";
import { aggregateRequirementMethod } from "../planner.js";
import { validatePlan } from "../planner.js";

export const PROPOSAL_METHODS = Object.freeze([
  VERIFICATION_METHODS.PROJECT_TESTS,
  VERIFICATION_METHODS.BROWSER,
  VERIFICATION_METHODS.FILE_INSPECTION,
]);

const BROWSER_PLACEHOLDER_BASE_URL = "http://127.0.0.1:4173/";

export function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function criterionStateHash(criterion) {
  const checks = (Array.isArray(criterion?.checks) ? criterion.checks : []).map((check) => ({
    id: check?.id ?? null,
    method: check?.method ?? null,
    type: check?.type ?? null,
    ...(check?.testId !== undefined ? { testId: check.testId } : {}),
    ...(check?.path !== undefined ? { path: check.path } : {}),
    ...(check?.text !== undefined ? { text: check.text } : {}),
    ...(check?.recipe !== undefined ? { recipe: check.recipe } : {}),
    ...(check?.additionalEnv !== undefined ? { additionalEnv: check.additionalEnv } : {}),
    ...(check?.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}),
  }));
  return sha256Text(JSON.stringify({ method: criterion?.method ?? null, checks }));
}

export function clonePlan(plan) {
  return JSON.parse(JSON.stringify(plan));
}

function collectUsedCheckIds(plan) {
  const ids = new Set();
  for (const requirement of Array.isArray(plan?.requirements) ? plan.requirements : []) {
    for (const criterion of Array.isArray(requirement?.criteria) ? requirement.criteria : []) {
      for (const check of Array.isArray(criterion?.checks) ? criterion.checks : []) {
        if (typeof check?.id === "string") ids.add(check.id);
      }
    }
  }
  return ids;
}

function nextCheckId(plan) {
  const used = collectUsedCheckIds(plan);
  let number = 1;
  let id = `CHK-${String(number).padStart(3, "0")}`;
  while (used.has(id)) {
    number += 1;
    id = `CHK-${String(number).padStart(3, "0")}`;
  }
  return id;
}

export function findPlanCriterion(plan, requirementId, criterionIndex) {
  const planRequirement = (Array.isArray(plan?.requirements) ? plan.requirements : []).find(
    (entry) => entry?.requirementId === requirementId,
  );
  if (!planRequirement) return null;
  const criteria = Array.isArray(planRequirement.criteria) ? planRequirement.criteria : [];
  const criterion =
    criteria.find((entry) => entry?.index === criterionIndex) ?? criteria[criterionIndex];
  if (!criterion) return null;
  return { planRequirement, criterion };
}

function requirementReason(planRequirement, methods) {
  if (
    Array.isArray(planRequirement.unresolvedItems) &&
    planRequirement.unresolvedItems.some((item) => item?.material === true)
  ) {
    return "Manual review is required because the requirement has material unresolved ambiguity or missing information.";
  }
  if (methods.every((method) => method === VERIFICATION_METHODS.FILE_INSPECTION)) {
    return "All acceptance criteria are explicit static file facts.";
  }
  if (methods.every((method) => method === VERIFICATION_METHODS.MANUAL_REVIEW)) {
    return "One or more acceptance criteria need manual review.";
  }
  if (methods.includes(VERIFICATION_METHODS.MANUAL_REVIEW)) {
    return "One or more acceptance criteria need manual review.";
  }
  if (methods.every((method) => method === VERIFICATION_METHODS.PROJECT_TESTS)) {
    return "All acceptance criteria are mapped to explicit project tests.";
  }
  if (methods.every((method) => method === VERIFICATION_METHODS.BROWSER)) {
    return "All acceptance criteria are mapped to explicit browser recipes.";
  }
  if (methods.includes(VERIFICATION_METHODS.BROWSER)) {
    return "Acceptance criteria use explicit browser recipes and other supported checks.";
  }
  return "Acceptance criteria use explicit project tests and file inspection.";
}

export function validateProposalTarget({ snapshot, plan, requirementId, criterionIndex }) {
  const requirement = (Array.isArray(snapshot?.requirements) ? snapshot.requirements : []).find(
    (entry) => entry?.id === requirementId,
  );
  if (!requirement) {
    throw new VerificationError(
      `Requirement ${requirementId} is not in the approved requirement snapshot for this run.`,
      "REQUIREMENT_NOT_FOUND",
    );
  }
  const criteria = Array.isArray(requirement.acceptanceCriteria)
    ? requirement.acceptanceCriteria
    : [];
  if (
    !Number.isInteger(criterionIndex) ||
    criterionIndex < 0 ||
    criterionIndex >= criteria.length
  ) {
    throw new VerificationError(
      `Criterion number must be between 1 and ${criteria.length} for ${requirementId}.`,
      "INVALID_CRITERION_NUMBER",
    );
  }
  const material = buildRequirementScopeItems(snapshot, requirement).filter(
    (item) => item.material === true,
  );
  if (material.length > 0) {
    throw new VerificationError(
      `Requirement ${requirementId} has unresolved material scope questions and must stay in manual review: ${material
        .map((item) => item.text)
        .join(" | ")}`,
      "MANUAL_REVIEW_REQUIRED",
    );
  }
  const found = findPlanCriterion(plan, requirementId, criterionIndex);
  if (!found) {
    throw new VerificationError(
      `Requirement ${requirementId} criterion ${criterionIndex + 1} is not in the plan.`,
      "CRITERION_NOT_IN_PLAN",
    );
  }
  if (found.criterion.method !== VERIFICATION_METHODS.MANUAL_REVIEW) {
    throw new VerificationError(
      `Requirement ${requirementId} criterion ${criterionIndex + 1} already has an executable check (${found.criterion.method}). Proposals only cover criteria that need a check.`,
      "CRITERION_ALREADY_EXECUTABLE",
    );
  }
  return { requirement, criterionText: criteria[criterionIndex], ...found };
}

function validateFileCheck(fileCheck) {
  if (!fileCheck || typeof fileCheck !== "object" || Array.isArray(fileCheck)) {
    throw new VerificationError("fileCheck must be an object.", "INVALID_FILE_CHECK");
  }
  if (fileCheck.type !== "file-exists" && fileCheck.type !== "file-contains") {
    throw new VerificationError(
      'fileCheck.type must be "file-exists" or "file-contains".',
      "INVALID_FILE_CHECK",
    );
  }
  const pathValidation = validateRelativeProjectPath(fileCheck.path);
  if (!pathValidation.valid) {
    throw new VerificationError(
      `fileCheck.path is not safe: ${pathValidation.error}`,
      "UNSAFE_FILE_PATH",
    );
  }
  const policy = checkProjectPathPolicy(pathValidation.normalized);
  if (!policy.allowed) {
    throw new VerificationError(
      `fileCheck.path is not allowed: ${policy.message}`,
      "UNSAFE_FILE_PATH",
    );
  }
  if (fileCheck.type === "file-contains") {
    if (
      typeof fileCheck.text !== "string" ||
      fileCheck.text.length === 0 ||
      fileCheck.text.includes("\0") ||
      fileCheck.text.length > 5000
    ) {
      throw new VerificationError(
        "fileCheck.text must be a non-empty string of 5000 characters or fewer without null bytes.",
        "INVALID_FILE_CHECK",
      );
    }
  }
  return {
    type: fileCheck.type,
    path: pathValidation.normalized,
    ...(fileCheck.type === "file-contains" ? { text: fileCheck.text } : {}),
  };
}

export function applyProposalToPlan({ snapshot, plan, proposal }) {
  const candidate = clonePlan(plan);
  const { planRequirement, criterion } = validateProposalTarget({
    snapshot,
    plan: candidate,
    requirementId: proposal.requirementId,
    criterionIndex: proposal.criterionIndex,
  });
  const checkId = nextCheckId(candidate);
  const method = proposal.method;

  if (method === VERIFICATION_METHODS.PROJECT_TESTS) {
    const testId = typeof proposal.testId === "string" ? proposal.testId : "";
    const catalog = Array.isArray(candidate.testCatalog) ? candidate.testCatalog : [];
    if (!catalog.some((entry) => entry?.id === testId)) {
      throw new VerificationError(
        `testId does not reference an existing discovered test in testCatalog: ${testId || "(missing)"}.`,
        "TEST_NOT_IN_CATALOG",
      );
    }
    if (
      criterion.method === VERIFICATION_METHODS.PROJECT_TESTS &&
      criterion.checks.some((check) => check?.testId === testId)
    ) {
      throw new VerificationError(
        `Test ${testId} is already mapped to ${proposal.requirementId} criterion ${proposal.criterionIndex + 1}.`,
        "TEST_ALREADY_MAPPED",
      );
    }
    if (criterion.method !== VERIFICATION_METHODS.PROJECT_TESTS) {
      criterion.checks = [];
      criterion.method = VERIFICATION_METHODS.PROJECT_TESTS;
      criterion.reason = `Project test ${testId} was proposed for this criterion.`;
    }
    criterion.checks.push({
      id: checkId,
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      type: "project-test",
      testId,
    });
  } else if (method === VERIFICATION_METHODS.BROWSER) {
    const recipeValidation = validateBrowserRecipe(proposal.recipe);
    if (!recipeValidation.valid) {
      throw new VerificationError(
        `The browser recipe is not valid: ${recipeValidation.errors.join(" ")}`,
        "INVALID_BROWSER_RECIPE",
      );
    }
    if (criterion.method !== VERIFICATION_METHODS.BROWSER) {
      criterion.checks = [];
      criterion.method = VERIFICATION_METHODS.BROWSER;
      criterion.reason = "Browser recipe was proposed for this criterion.";
    }
    criterion.checks.push({
      id: checkId,
      method: VERIFICATION_METHODS.BROWSER,
      type: "browser",
      recipe: JSON.parse(JSON.stringify(proposal.recipe)),
    });
  } else if (method === VERIFICATION_METHODS.FILE_INSPECTION) {
    const fileCheck = validateFileCheck(proposal.fileCheck);
    if (
      criterion.method === VERIFICATION_METHODS.FILE_INSPECTION &&
      criterion.checks.some(
        (check) =>
          check?.type === fileCheck.type &&
          check?.path === fileCheck.path &&
          (fileCheck.type !== "file-contains" || check?.text === fileCheck.text),
      )
    ) {
      throw new VerificationError(
        "This file-inspection check is already mapped to the criterion.",
        "CHECK_ALREADY_MAPPED",
      );
    }
    if (criterion.method !== VERIFICATION_METHODS.FILE_INSPECTION) {
      criterion.checks = [];
      criterion.method = VERIFICATION_METHODS.FILE_INSPECTION;
      criterion.reason =
        "The criterion describes an explicit static file fact, so file inspection was proposed.";
    }
    criterion.checks.push({
      id: checkId,
      method: VERIFICATION_METHODS.FILE_INSPECTION,
      type: fileCheck.type,
      path: fileCheck.path,
      ...(fileCheck.type === "file-contains" ? { text: fileCheck.text } : {}),
    });
  } else {
    throw new VerificationError(
      `Unsupported proposal method: ${String(method)}. Proposals cannot assign manual review.`,
      "UNSUPPORTED_PROPOSAL_METHOD",
    );
  }

  const methods = planRequirement.criteria.map((entry) => entry.method);
  planRequirement.method = aggregateRequirementMethod(methods);
  planRequirement.reason = requirementReason(planRequirement, methods);
  return { plan: candidate, checkId };
}

export function validateProposalCandidate({
  snapshot,
  plan,
  proposal,
  runId,
  taskId,
  contentHash,
  allowMissingBrowserBaseUrl = false,
}) {
  let candidate;
  let checkId;
  try {
    const applied = applyProposalToPlan({ snapshot, plan, proposal });
    candidate = applied.plan;
    checkId = applied.checkId;
  } catch (error) {
    if (error instanceof VerificationError) {
      return { valid: false, errors: [error.message], code: error.code };
    }
    throw error;
  }

  let browserBaseUrlMissing = false;
  if (proposal.method === VERIFICATION_METHODS.BROWSER) {
    const baseValidation = validateLocalBaseUrl(candidate.browser?.baseUrl);
    if (!baseValidation.valid) {
      if (!allowMissingBrowserBaseUrl) {
        return {
          valid: false,
          errors: [
            `browser.baseUrl must be a valid local base URL in plan.json before this browser proposal can be accepted. ${baseValidation.error}`,
          ],
          code: "BROWSER_BASE_URL_REQUIRED",
        };
      }
      if (candidate.browser && typeof candidate.browser === "object") {
        browserBaseUrlMissing = true;
        candidate.browser = {
          ...candidate.browser,
          baseUrl: BROWSER_PLACEHOLDER_BASE_URL,
        };
      }
    }
  }

  const validation = validatePlan(candidate, {
    runId,
    taskId,
    snapshot,
    contentHash,
  });
  if (!validation.valid) {
    return {
      valid: false,
      errors: validation.errors,
      browserBaseUrlMissing,
    };
  }
  return {
    valid: true,
    errors: [],
    plan: candidate,
    checkId,
    browserBaseUrlMissing,
  };
}

export function proposalCheckMatchesCriterion(proposal, criterion) {
  if (!proposal || !criterion) return false;
  const checks = Array.isArray(criterion.checks) ? criterion.checks : [];
  const check = checks.find((entry) => entry?.id === proposal.appliedCheckId);
  if (!check) return false;
  if (check.method !== proposal.method) return false;
  if (proposal.method === VERIFICATION_METHODS.PROJECT_TESTS) {
    return check.type === "project-test" && check.testId === proposal.testId;
  }
  if (proposal.method === VERIFICATION_METHODS.BROWSER) {
    return (
      check.type === "browser" &&
      JSON.stringify(check.recipe ?? null) === JSON.stringify(proposal.recipe ?? null)
    );
  }
  if (proposal.method === VERIFICATION_METHODS.FILE_INSPECTION) {
    if (check.type !== proposal.fileCheck?.type || check.path !== proposal.fileCheck?.path) {
      return false;
    }
    return (
      proposal.fileCheck.type !== "file-contains" ||
      check.text === proposal.fileCheck.text
    );
  }
  return false;
}

export function proposalSignature(proposal) {
  if (!proposal) return "";
  const base = `${proposal.requirementId}|${proposal.criterionIndex}|${proposal.method}`;
  if (proposal.method === VERIFICATION_METHODS.PROJECT_TESTS) {
    return `${base}|${proposal.testId ?? ""}`;
  }
  if (proposal.method === VERIFICATION_METHODS.BROWSER) {
    return `${base}|${JSON.stringify(proposal.recipe ?? null)}`;
  }
  if (proposal.method === VERIFICATION_METHODS.FILE_INSPECTION) {
    return `${base}|${JSON.stringify(proposal.fileCheck ?? null)}`;
  }
  return base;
}
