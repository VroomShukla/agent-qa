import { VERIFICATION_METHODS, VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { validateRelativeProjectPath } from "./methods/file-inspection.js";

const PATH_QUOTED = "`([^`\\r\\n]+)`|\"([^\"\\r\\n]+)\"|'([^'\\r\\n]+)'";
const PATH_BARE =
  "((?:[A-Za-z0-9_.-]+[\\\\/])+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)";
const STRING_QUOTED = "`([^`\\r\\n]+)`|\"([^\"\\r\\n]+)\"|'([^'\\r\\n]+)'";

const FILE_EXISTS_PATTERN = new RegExp(
  `^(?:the\\s+)?(?:file\\s+)?(?:${PATH_QUOTED}|${PATH_BARE})\\s+exists\\s*\\.?$`,
  "i",
);
const FILE_CONTAINS_PATTERN = new RegExp(
  `^(?:the\\s+)?(?:file\\s+)?(?:${PATH_QUOTED}|${PATH_BARE})\\s+(?:contains|includes)\\s+(?:the\\s+(?:exact\\s+)?(?:text|string)\\s+)?(?:${STRING_QUOTED})\\s*\\.?$`,
  "i",
);

function firstCapture(match, start, end) {
  for (let index = start; index <= end; index += 1) {
    if (match[index] !== undefined) return match[index];
  }
  return null;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function classifyCriterion(criterionText) {
  if (!isNonEmptyString(criterionText)) {
    return {
      method: VERIFICATION_METHODS.MANUAL_REVIEW,
      reason: "The criterion text is empty or unclear.",
    };
  }
  const text = criterionText.trim();

  const containsMatch = text.match(FILE_CONTAINS_PATTERN);
  if (containsMatch) {
    const path = firstCapture(containsMatch, 1, 4);
    const literal = firstCapture(containsMatch, 5, 7);
    if (path && literal && literal.length > 0) {
      return {
        method: VERIFICATION_METHODS.FILE_INSPECTION,
        reason: "The criterion describes an exact text check in a named project file.",
        check: { type: "file-contains", path, text: literal },
      };
    }
  }

  const existsMatch = text.match(FILE_EXISTS_PATTERN);
  if (existsMatch) {
    const path = firstCapture(existsMatch, 1, 4);
    if (path) {
      return {
        method: VERIFICATION_METHODS.FILE_INSPECTION,
        reason: "The criterion describes the existence of a named project file.",
        check: { type: "file-exists", path },
      };
    }
  }

  return {
    method: VERIFICATION_METHODS.MANUAL_REVIEW,
    reason:
      "The criterion is not a clear static file fact. Runtime behavior and unclear criteria need another verification method.",
  };
}

function unresolvedForRequirement(set, requirement) {
  const unresolved = [];
  if (isNonEmptyString(requirement.ambiguity)) {
    unresolved.push(`Ambiguity: ${requirement.ambiguity.trim()}`);
  }
  if (isNonEmptyString(requirement.missingInformation)) {
    unresolved.push(`Missing information: ${requirement.missingInformation.trim()}`);
  }
  for (const item of Array.isArray(set.ambiguities) ? set.ambiguities : []) {
    if (Array.isArray(item?.relatedRequirementIds) && item.relatedRequirementIds.includes(requirement.id)) {
      unresolved.push(`${item.id ?? "Ambiguity"}: ${item.question ?? item.description ?? "Unresolved ambiguity"}`);
    }
  }
  for (const item of Array.isArray(set.unresolvedQuestions) ? set.unresolvedQuestions : []) {
    if (Array.isArray(item?.relatedRequirementIds) && item.relatedRequirementIds.includes(requirement.id)) {
      unresolved.push(`${item.id ?? "Question"}: ${item.question ?? "Unresolved question"}`);
    }
  }
  for (const item of Array.isArray(set.conflicts) ? set.conflicts : []) {
    if (Array.isArray(item?.relatedRequirementIds) && item.relatedRequirementIds.includes(requirement.id)) {
      unresolved.push(`${item.id ?? "Conflict"}: ${item.question ?? item.description ?? "Unresolved conflict"}`);
    }
  }
  return [...new Set(unresolved)];
}

export function buildPlan({
  runId,
  taskId,
  set,
  contentHash,
  generatedAt = new Date().toISOString(),
}) {
  let checkCounter = 0;
  const requirements = set.requirements.map((requirement) => {
    const unresolved = unresolvedForRequirement(set, requirement);
    const criteria = requirement.acceptanceCriteria.map((criterionText, index) => {
      if (unresolved.length > 0) {
        return {
          index,
          criterion: criterionText,
          method: VERIFICATION_METHODS.MANUAL_REVIEW,
          reason: `Unresolved ambiguity or missing information must not become an assumption: ${unresolved.join(" | ")}`,
          checks: [],
        };
      }
      const classification = classifyCriterion(criterionText);
      if (classification.method === VERIFICATION_METHODS.FILE_INSPECTION) {
        checkCounter += 1;
        return {
          index,
          criterion: criterionText,
          method: VERIFICATION_METHODS.FILE_INSPECTION,
          reason: classification.reason,
          checks: [
            {
              id: `CHK-${String(checkCounter).padStart(3, "0")}`,
              method: VERIFICATION_METHODS.FILE_INSPECTION,
              type: classification.check.type,
              path: classification.check.path,
              ...(classification.check.type === "file-contains" ? { text: classification.check.text } : {}),
            },
          ],
        };
      }
      return {
        index,
        criterion: criterionText,
        method: VERIFICATION_METHODS.MANUAL_REVIEW,
        reason: classification.reason,
        checks: [],
      };
    });

    const allFileInspection =
      criteria.length > 0 &&
      criteria.every((criterion) => criterion.method === VERIFICATION_METHODS.FILE_INSPECTION);
    return {
      requirementId: requirement.id,
      description: requirement.description,
      classification: requirement.classification,
      priority: requirement.priority,
      verificationApproach: requirement.verificationApproach,
      method: allFileInspection
        ? VERIFICATION_METHODS.FILE_INSPECTION
        : VERIFICATION_METHODS.MANUAL_REVIEW,
      reason:
        unresolved.length > 0
          ? "Manual review is required because the requirement has unresolved ambiguity or missing information."
          : allFileInspection
            ? "All acceptance criteria are explicit static file facts."
            : "One or more acceptance criteria need manual review.",
      unresolved,
      criteria,
    };
  });

  return {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    runId,
    taskId,
    requirementSetVersion: set.version,
    requirementSetHash: contentHash,
    generatedAt,
    planner: "deterministic-file-and-manual-v1",
    requirements,
  };
}

export function validatePlan(plan, { runId, taskId, snapshot, contentHash }) {
  const errors = [];
  if (!isPlainObject(plan)) {
    return { valid: false, errors: ["Plan must be a JSON object."] };
  }
  if (plan.schemaVersion !== VERIFICATION_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${VERIFICATION_SCHEMA_VERSION}.`);
  }
  if (plan.runId !== runId) errors.push(`runId must be "${runId}".`);
  if (plan.taskId !== taskId) errors.push(`taskId must be "${taskId}".`);
  if (plan.requirementSetVersion !== snapshot.version) {
    errors.push(`requirementSetVersion must be ${snapshot.version}.`);
  }
  if (plan.requirementSetHash !== contentHash) {
    errors.push("requirementSetHash must match the approved requirement snapshot hash.");
  }
  if (!isNonEmptyString(plan.generatedAt) || !Number.isFinite(Date.parse(plan.generatedAt))) {
    errors.push("generatedAt must be an ISO timestamp string.");
  }

  const snapshotRequirements = new Map(
    snapshot.requirements.map((requirement) => [requirement.id, requirement]),
  );
  if (!Array.isArray(plan.requirements)) {
    errors.push("requirements must be an array.");
    return { valid: false, errors };
  }
  if (plan.requirements.length !== snapshot.requirements.length) {
    errors.push(`requirements must contain exactly ${snapshot.requirements.length} entries.`);
  }

  const seenRequirementIds = new Set();
  const seenCheckIds = new Set();
  plan.requirements.forEach((planRequirement, requirementIndex) => {
    const path = `requirements[${requirementIndex}]`;
    if (!isPlainObject(planRequirement)) {
      errors.push(`${path} must be an object.`);
      return;
    }
    if (!isNonEmptyString(planRequirement.requirementId)) {
      errors.push(`${path}.requirementId must be a non-empty string.`);
      return;
    }
    if (seenRequirementIds.has(planRequirement.requirementId)) {
      errors.push(`${path}.requirementId is duplicated: ${planRequirement.requirementId}.`);
      return;
    }
    seenRequirementIds.add(planRequirement.requirementId);

    const sourceRequirement = snapshotRequirements.get(planRequirement.requirementId);
    if (!sourceRequirement) {
      errors.push(`${path}.requirementId is not in the approved requirement set.`);
      return;
    }
    if (planRequirement.description !== sourceRequirement.description) {
      errors.push(`${path}.description must match the approved requirement. Edit the requirement set and approve it again to change requirement text.`);
    }
    if (planRequirement.method !== VERIFICATION_METHODS.FILE_INSPECTION && planRequirement.method !== VERIFICATION_METHODS.MANUAL_REVIEW) {
      errors.push(`${path}.method must be "file-inspection" or "manual-review".`);
    }
    if (!isNonEmptyString(planRequirement.reason)) {
      errors.push(`${path}.reason must be a non-empty string.`);
    }
    if (!Array.isArray(planRequirement.criteria)) {
      errors.push(`${path}.criteria must be an array.`);
      return;
    }
    if (planRequirement.criteria.length !== sourceRequirement.acceptanceCriteria.length) {
      errors.push(`${path}.criteria must contain exactly ${sourceRequirement.acceptanceCriteria.length} acceptance criteria.`);
    }

    const criterionMethods = [];
    planRequirement.criteria.forEach((planCriterion, criterionIndex) => {
      const criterionPath = `${path}.criteria[${criterionIndex}]`;
      if (!isPlainObject(planCriterion)) {
        errors.push(`${criterionPath} must be an object.`);
        return;
      }
      if (planCriterion.index !== criterionIndex) {
        errors.push(`${criterionPath}.index must be ${criterionIndex}.`);
      }
      if (planCriterion.criterion !== sourceRequirement.acceptanceCriteria[criterionIndex]) {
        errors.push(`${criterionPath}.criterion must match the approved acceptance criterion.`);
      }
      if (planCriterion.method !== VERIFICATION_METHODS.FILE_INSPECTION && planCriterion.method !== VERIFICATION_METHODS.MANUAL_REVIEW) {
        errors.push(`${criterionPath}.method must be "file-inspection" or "manual-review".`);
        return;
      }
      criterionMethods.push(planCriterion.method);
      if (!isNonEmptyString(planCriterion.reason)) {
        errors.push(`${criterionPath}.reason must be a non-empty string.`);
      }
      if (!Array.isArray(planCriterion.checks)) {
        errors.push(`${criterionPath}.checks must be an array.`);
        return;
      }

      if (planCriterion.method === VERIFICATION_METHODS.MANUAL_REVIEW) {
        if (planCriterion.checks.length !== 0) {
          errors.push(`${criterionPath}.checks must be empty for manual-review.`);
        }
        return;
      }

      if (planCriterion.checks.length === 0) {
        errors.push(`${criterionPath}.checks must contain at least one file-inspection check.`);
      }
      const classification = classifyCriterion(planCriterion.criterion);
      if (classification.method !== VERIFICATION_METHODS.FILE_INSPECTION) {
        errors.push(
          `${criterionPath}: file inspection cannot verify this criterion because it is not a clear static file fact. Use manual-review.`,
        );
      }

      planCriterion.checks.forEach((check, checkIndex) => {
        const checkPath = `${criterionPath}.checks[${checkIndex}]`;
        if (!isPlainObject(check)) {
          errors.push(`${checkPath} must be an object.`);
          return;
        }
        if (!isNonEmptyString(check.id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(check.id)) {
          errors.push(`${checkPath}.id must contain only letters, numbers, dots, underscores, or hyphens.`);
        } else if (seenCheckIds.has(check.id)) {
          errors.push(`${checkPath}.id is duplicated: ${check.id}.`);
        } else {
          seenCheckIds.add(check.id);
        }
        if (check.method !== VERIFICATION_METHODS.FILE_INSPECTION) {
          errors.push(`${checkPath}.method must be "file-inspection".`);
        }
        if (check.type !== "file-exists" && check.type !== "file-contains") {
          errors.push(`${checkPath}.type must be "file-exists" or "file-contains".`);
          return;
        }
        const pathValidation = validateRelativeProjectPath(check.path);
        if (!pathValidation.valid) {
          errors.push(`${checkPath}.path is not safe: ${pathValidation.error}`);
        }
        if (check.type === "file-contains") {
          if (!isNonEmptyString(check.text) || check.text.includes("\0")) {
            errors.push(`${checkPath}.text must be a non-empty string without null bytes.`);
          } else if (check.text.length > 5000) {
            errors.push(`${checkPath}.text must be 5000 characters or shorter.`);
          }
        }
      });
    });

    if (planRequirement.criteria.length === sourceRequirement.acceptanceCriteria.length) {
      const expectedMethod =
        criterionMethods.length === sourceRequirement.acceptanceCriteria.length &&
        criterionMethods.every((method) => method === VERIFICATION_METHODS.FILE_INSPECTION)
          ? VERIFICATION_METHODS.FILE_INSPECTION
          : VERIFICATION_METHODS.MANUAL_REVIEW;
      if (planRequirement.method !== expectedMethod) {
        errors.push(`${path}.method must be "${expectedMethod}" for the assigned criterion methods.`);
      }
    }
  });

  for (const requirementId of snapshotRequirements.keys()) {
    if (!seenRequirementIds.has(requirementId)) {
      errors.push(`The plan is missing requirement ${requirementId}.`);
    }
  }

  return { valid: errors.length === 0, errors };
}
