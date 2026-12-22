import { orderedFollowUps } from "./context.js";
import { isValidScopeImpact } from "./scope.js";

const SOURCE_TYPES = new Set(["original-prompt", "follow-up"]);
const CLASSIFICATIONS = new Set(["explicit", "inferred"]);
const PRIORITIES = new Set(["high", "medium", "low"]);
const STATUSES = new Set(["draft", "approved"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value) {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function sourceTypeLabel(path) {
  return `${path}.type must be "original-prompt" or "follow-up".`;
}

function validateRawSource(source, path, errors, task) {
  if (!isPlainObject(source)) {
    errors.push(`${path} must be an object.`);
    return;
  }
  if (!SOURCE_TYPES.has(source.type)) errors.push(sourceTypeLabel(path));
  if (!Number.isInteger(source.followUpIndex) || source.followUpIndex < 0) {
    errors.push(`${path}.followUpIndex must be 0 for the original prompt or a positive follow-up number.`);
  } else {
    if (source.type === "original-prompt" && source.followUpIndex !== 0) {
      errors.push(`${path}.followUpIndex must be 0 for the original prompt.`);
    }
    if (source.type === "follow-up") {
      if (source.followUpIndex < 1) {
        errors.push(`${path}.followUpIndex must be 1 or more for a follow-up.`);
      } else if (task) {
        const count = orderedFollowUps(task).length;
        if (source.followUpIndex > count) {
          errors.push(`${path}.followUpIndex must be between 1 and ${count}.`);
        }
      }
    }
  }
  if (!isNonEmptyString(source.quote)) {
    errors.push(`${path}.quote must be a non-empty string from the source prompt.`);
  }
}

function validateSavedSource(source, path, errors, task) {
  if (!isPlainObject(source)) {
    errors.push(`${path} must be an object.`);
    return;
  }
  if (!SOURCE_TYPES.has(source.type)) errors.push(sourceTypeLabel(path));
  if (!isNonEmptyString(source.quote)) {
    errors.push(`${path}.quote must be a non-empty string from the source prompt.`);
  }
  if (!isNonEmptyString(source.promptId)) {
    errors.push(`${path}.promptId must reference the task prompt ID.`);
  }
  if (source.type === "original-prompt") {
    if (source.followUpIndex !== null && source.followUpIndex !== undefined) {
      errors.push(`${path}.followUpIndex must be null for the original prompt.`);
    }
    if (task && isNonEmptyString(source.promptId) && source.promptId !== task.originalPrompt?.id) {
      errors.push(`${path}.promptId does not match the task original prompt.`);
    }
  } else if (source.type === "follow-up") {
    if (!Number.isInteger(source.followUpIndex) || source.followUpIndex < 1) {
      errors.push(`${path}.followUpIndex must be a positive follow-up number.`);
    } else if (task) {
      const followUps = orderedFollowUps(task);
      if (source.followUpIndex > followUps.length) {
        errors.push(`${path}.followUpIndex must be between 1 and ${followUps.length}.`);
      }
      const expected = followUps[source.followUpIndex - 1];
      if (expected && isNonEmptyString(source.promptId) && source.promptId !== expected.id) {
        errors.push(`${path}.promptId does not match the referenced follow-up prompt.`);
      }
    }
  }
}

function validateSource(source, path, errors, context) {
  if (context.raw) validateRawSource(source, path, errors, context.task);
  else validateSavedSource(source, path, errors, context.task);
}

function validateRequirement(requirement, index, errors, context) {
  const path = `requirements[${index}]`;
  if (!isPlainObject(requirement)) {
    errors.push(`${path} must be an object.`);
    return null;
  }
  if (!isNonEmptyString(requirement.id)) errors.push(`${path}.id must be a non-empty string.`);
  if (!isNonEmptyString(requirement.description)) errors.push(`${path}.description must be a non-empty string.`);
  validateSource(requirement.source, `${path}.source`, errors, context);
  if (!CLASSIFICATIONS.has(requirement.classification)) {
    errors.push(`${path}.classification must be "explicit" or "inferred".`);
  }
  if (
    !Array.isArray(requirement.acceptanceCriteria) ||
    requirement.acceptanceCriteria.length === 0 ||
    requirement.acceptanceCriteria.some((item) => !isNonEmptyString(item))
  ) {
    errors.push(`${path}.acceptanceCriteria must contain at least one non-empty string.`);
  }
  if (!isNonEmptyString(requirement.verificationApproach)) {
    errors.push(`${path}.verificationApproach must be a non-empty string.`);
  }
  if (!PRIORITIES.has(requirement.priority)) {
    errors.push(`${path}.priority must be "high", "medium", or "low".`);
  }
  if (!Array.isArray(requirement.assumptions) || requirement.assumptions.some((item) => !isNonEmptyString(item))) {
    errors.push(`${path}.assumptions must be an array of non-empty strings.`);
  } else if (requirement.classification === "inferred" && requirement.assumptions.length === 0) {
    errors.push(`${path}.assumptions must explain an inferred requirement.`);
  }
  for (const key of ["ambiguity", "missingInformation"]) {
    const value = requirement[key];
    if (value === undefined) {
      errors.push(`${path}.${key} must be present (use null when there is none).`);
    } else if (value === null) {
      // null means no ambiguity or missing information.
    } else if (!isNonEmptyString(value)) {
      if (context.raw && typeof value === "string") {
        // Providers may use an empty string for "none" in raw JSON output.
      } else {
        errors.push(`${path}.${key} must be null or a non-empty string.`);
      }
    }
  }
  for (const impactKey of ["ambiguityImpact", "missingInformationImpact"]) {
    const impact = requirement[impactKey];
    if (impact === "" && context.raw) continue;
    if (impact !== undefined && impact !== null && !isValidScopeImpact(impact)) {
      errors.push(`${path}.${impactKey} must be "blocking", "non-blocking", or null.`);
    }
  }
  return isNonEmptyString(requirement.id) ? requirement.id : null;
}

function validateRelatedRequirementIds(value, path, errors, requirementIds) {
  if (!Array.isArray(value) || value.some((id) => !isNonEmptyString(id))) {
    errors.push(`${path} must be an array of requirement IDs.`);
    return;
  }
  for (const id of value) {
    if (!requirementIds.has(id)) errors.push(`${path} references unknown requirement ID: ${id}.`);
  }
}

function validateTraceItems(items, key, errors, context, requirementIds) {
  if (!Array.isArray(items)) {
    errors.push(`${key} must be an array.`);
    return;
  }
  const ids = new Set();
  items.forEach((item, index) => {
    const path = `${key}[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${path} must be an object.`);
      return;
    }
    if (!isNonEmptyString(item.id)) errors.push(`${path}.id must be a non-empty string.`);
    else if (ids.has(item.id)) errors.push(`${path}.id is duplicated: ${item.id}.`);
    else ids.add(item.id);
    if (key === "ambiguities" && !isNonEmptyString(item.description)) {
      errors.push(`${path}.description must be a non-empty string.`);
    }
    if (!isNonEmptyString(item.question)) errors.push(`${path}.question must be a non-empty string.`);
    if (
      item.impact !== undefined &&
      item.impact !== null &&
      !isValidScopeImpact(item.impact) &&
      !(context.raw && item.impact === "")
    ) {
      errors.push(`${path}.impact must be "blocking", "non-blocking", or null.`);
    }
    validateSource(item.source, `${path}.source`, errors, context);
    validateRelatedRequirementIds(item.relatedRequirementIds, `${path}.relatedRequirementIds`, errors, requirementIds);
  });
}

function validateConflicts(conflicts, errors, context, requirementIds) {
  if (!Array.isArray(conflicts)) {
    errors.push("conflicts must be an array.");
    return;
  }
  const ids = new Set();
  conflicts.forEach((item, index) => {
    const path = `conflicts[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${path} must be an object.`);
      return;
    }
    if (!isNonEmptyString(item.id)) errors.push(`${path}.id must be a non-empty string.`);
    else if (ids.has(item.id)) errors.push(`${path}.id is duplicated: ${item.id}.`);
    else ids.add(item.id);
    if (!isNonEmptyString(item.description)) errors.push(`${path}.description must be a non-empty string.`);
    validateSource(item.originalSource, `${path}.originalSource`, errors, context);
    if (isPlainObject(item.originalSource) && item.originalSource.type !== "original-prompt") {
      errors.push(`${path}.originalSource.type must be "original-prompt".`);
    }
    validateSource(item.followUpSource, `${path}.followUpSource`, errors, context);
    if (isPlainObject(item.followUpSource) && item.followUpSource.type !== "follow-up") {
      errors.push(`${path}.followUpSource.type must be "follow-up".`);
    }
    validateRelatedRequirementIds(item.relatedRequirementIds, `${path}.relatedRequirementIds`, errors, requirementIds);
    if (!isNonEmptyString(item.question)) errors.push(`${path}.question must be a non-empty string.`);
    if (
      item.impact !== undefined &&
      item.impact !== null &&
      !isValidScopeImpact(item.impact) &&
      !(context.raw && item.impact === "")
    ) {
      errors.push(`${path}.impact must be "blocking", "non-blocking", or null.`);
    }
  });
}

function validateExtractionFields(data, errors, context) {
  const requirementIds = new Set();
  if (!Array.isArray(data.requirements) || data.requirements.length === 0) {
    errors.push("requirements must be a non-empty array.");
  } else {
    data.requirements.forEach((requirement, index) => {
      const id = validateRequirement(requirement, index, errors, context);
      if (id) {
        if (requirementIds.has(id)) errors.push(`requirements[${index}].id is duplicated: ${id}.`);
        requirementIds.add(id);
      }
    });
  }
  validateTraceItems(data.ambiguities, "ambiguities", errors, context, requirementIds);
  validateTraceItems(data.unresolvedQuestions, "unresolvedQuestions", errors, context, requirementIds);
  validateConflicts(data.conflicts, errors, context, requirementIds);
}

export function validateRawExtraction(data, { task = null } = {}) {
  const errors = [];
  if (!isPlainObject(data)) {
    return { valid: false, errors: ["Extraction data must be a JSON object."] };
  }
  validateExtractionFields(data, errors, { task, raw: true });
  return { valid: errors.length === 0, errors };
}

export function validateRequirementSet(set, { task = null } = {}) {
  const errors = [];
  if (!isPlainObject(set)) {
    return { valid: false, errors: ["Requirement set must be a JSON object."] };
  }
  if (set.schemaVersion !== 1) errors.push("schemaVersion must be 1.");
  if (!isNonEmptyString(set.taskId)) errors.push("taskId must be a non-empty string.");
  else if (task && task.id !== set.taskId) errors.push(`taskId "${set.taskId}" does not match task "${task.id}".`);
  if (!Number.isInteger(set.version) || set.version < 1) errors.push("version must be a positive integer.");
  if (!isPlainObject(set.project) || !isNonEmptyString(set.project.name) || !isNonEmptyString(set.project.directory)) {
    errors.push("project must include name and directory strings.");
  }
  if (!isTimestamp(set.extractedAt)) errors.push("extractedAt must be an ISO timestamp string.");
  if (!isPlainObject(set.provider)) {
    errors.push("provider must be an object.");
  } else {
    if (!isNonEmptyString(set.provider.id)) errors.push("provider.id must be a non-empty string.");
    if (!isNonEmptyString(set.provider.name)) errors.push("provider.name must be a non-empty string.");
    if (!isNonEmptyString(set.provider.model)) errors.push("provider.model must be a non-empty string.");
    if (
      set.provider.endpoint !== undefined &&
      set.provider.endpoint !== null &&
      !isNonEmptyString(set.provider.endpoint)
    ) {
      errors.push("provider.endpoint must be a non-empty string when present.");
    }
  }
  if (!STATUSES.has(set.status)) errors.push('status must be "draft" or "approved".');
  if (set.status === "approved") {
    if (!isTimestamp(set.approvedAt)) errors.push("approvedAt must be an ISO timestamp for an approved set.");
  } else if (set.status === "draft" && set.approvedAt !== null && set.approvedAt !== undefined) {
    errors.push("approvedAt must be null for a draft set.");
  }
  validateExtractionFields(set, errors, { task, raw: false });
  return { valid: errors.length === 0, errors };
}
