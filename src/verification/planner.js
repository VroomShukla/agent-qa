import { buildRequirementScopeItems } from "../requirements/scope.js";
import { VERIFICATION_METHODS, VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { validateRelativeProjectPath } from "./methods/file-inspection.js";
import { DEFAULT_BROWSER_TIMEOUT_MS } from "./browser/policy.js";
import {
  validateBrowserCheckTimeout,
  validateBrowserPlanSection,
  validateBrowserRecipe,
} from "./browser/recipe.js";
import {
  isValidEnvironmentVariableName,
  MAX_ADDITIONAL_ENV_VARS,
  validateTestCatalogEntry,
} from "./project-tests/discovery.js";

const ALLOWED_METHODS = new Set(Object.values(VERIFICATION_METHODS));

export function aggregateRequirementMethod(criterionMethods) {
  if (!Array.isArray(criterionMethods) || criterionMethods.length === 0) {
    return VERIFICATION_METHODS.MANUAL_REVIEW;
  }
  if (criterionMethods.every((method) => method === VERIFICATION_METHODS.FILE_INSPECTION)) {
    return VERIFICATION_METHODS.FILE_INSPECTION;
  }
  if (criterionMethods.every((method) => method === VERIFICATION_METHODS.PROJECT_TESTS)) {
    return VERIFICATION_METHODS.PROJECT_TESTS;
  }
  if (criterionMethods.every((method) => method === VERIFICATION_METHODS.BROWSER)) {
    return VERIFICATION_METHODS.BROWSER;
  }
  if (criterionMethods.every((method) => method === VERIFICATION_METHODS.MANUAL_REVIEW)) {
    return VERIFICATION_METHODS.MANUAL_REVIEW;
  }
  if (criterionMethods.includes(VERIFICATION_METHODS.MANUAL_REVIEW)) {
    return VERIFICATION_METHODS.MANUAL_REVIEW;
  }
  if (criterionMethods.includes(VERIFICATION_METHODS.BROWSER)) {
    return VERIFICATION_METHODS.BROWSER;
  }
  if (criterionMethods.includes(VERIFICATION_METHODS.PROJECT_TESTS)) {
    return VERIFICATION_METHODS.PROJECT_TESTS;
  }
  return VERIFICATION_METHODS.MANUAL_REVIEW;
}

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


export function buildPlan({
  runId,
  taskId,
  set,
  contentHash,
  generatedAt = new Date().toISOString(),
  testDiscovery = null,
}) {
  let checkCounter = 0;
  const testCatalog = Array.isArray(testDiscovery?.candidates)
    ? testDiscovery.candidates.map((candidate) => ({
        ...candidate,
        command: {
          ...candidate.command,
          args: [...candidate.command.args],
        },
      }))
    : [];
  const requirements = set.requirements.map((requirement) => {
    const unresolvedItems = buildRequirementScopeItems(set, requirement);
    const unresolved = unresolvedItems.map((item) => item.text);
    const blockingUnresolved = unresolvedItems.filter((item) => item.material);
    const criteria = requirement.acceptanceCriteria.map((criterionText, index) => {
      if (blockingUnresolved.length > 0) {
        return {
          index,
          criterion: criterionText,
          method: VERIFICATION_METHODS.MANUAL_REVIEW,
          reason: `Unresolved ambiguity or missing information must not become an assumption: ${blockingUnresolved.map((item) => item.text).join(" | ")}`,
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

    const method = aggregateRequirementMethod(criteria.map((criterion) => criterion.method));
    const reason =
      blockingUnresolved.length > 0
        ? "Manual review is required because the requirement has material unresolved ambiguity or missing information."
        : method === VERIFICATION_METHODS.FILE_INSPECTION
          ? "All acceptance criteria are explicit static file facts."
          : method === VERIFICATION_METHODS.PROJECT_TESTS
            ? criteria.every((criterion) => criterion.method === VERIFICATION_METHODS.PROJECT_TESTS)
              ? "All acceptance criteria are mapped to explicit project tests."
              : "Acceptance criteria use explicit project tests and file inspection."
            : "One or more acceptance criteria need manual review.";
    return {
      requirementId: requirement.id,
      description: requirement.description,
      classification: requirement.classification,
      priority: requirement.priority,
      verificationApproach: requirement.verificationApproach,
      method,
      reason,
      unresolved,
      unresolvedItems,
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
    planner: "deterministic-file-manual-project-tests-browser-v3",
    browser: {
      engine: "playwright",
      browser: "chromium",
      server: { mode: "existing" },
      baseUrl: null,
      timeoutMs: DEFAULT_BROWSER_TIMEOUT_MS,
    },
    testDiscovery: {
      readOnly: true,
      discoveredAt: generatedAt,
      packageManager: testDiscovery?.packageManager ?? null,
      scripts: Array.isArray(testDiscovery?.scripts) ? testDiscovery.scripts : [],
      testFiles: Array.isArray(testDiscovery?.testFiles) ? testDiscovery.testFiles : [],
      warnings: Array.isArray(testDiscovery?.warnings) ? testDiscovery.warnings : [],
    },
    testCatalog,
    requirements,
  };
}

export function validatePlan(
  plan,
  { runId, taskId, snapshot, contentHash, processExecutable = process.execPath },
) {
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

  const catalogById = new Map();
  if (plan.testCatalog !== undefined) {
    if (!Array.isArray(plan.testCatalog)) {
      errors.push("testCatalog must be an array.");
    } else {
      plan.testCatalog.forEach((entry, index) => {
        const entryPath = `testCatalog[${index}]`;
        const entryErrors = validateTestCatalogEntry(entry, { processExecutable });
        for (const entryError of entryErrors) {
          errors.push(`${entryPath}: ${entryError}`);
        }
        if (entry && typeof entry.id === "string") {
          if (catalogById.has(entry.id)) {
            errors.push(`${entryPath}.id is duplicated: ${entry.id}.`);
          } else {
            catalogById.set(entry.id, entry);
          }
        }
      });
    }
  }
  if (plan.testDiscovery !== undefined && !isPlainObject(plan.testDiscovery)) {
    errors.push("testDiscovery must be an object when present.");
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
  let hasBrowserChecks = false;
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
    if (!ALLOWED_METHODS.has(planRequirement.method)) {
      errors.push(`${path}.method must be "file-inspection", "manual-review", "project-tests", or "browser".`);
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
      if (!ALLOWED_METHODS.has(planCriterion.method)) {
        errors.push(`${criterionPath}.method must be "file-inspection", "manual-review", "project-tests", or "browser".`);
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

      if (planCriterion.method === VERIFICATION_METHODS.BROWSER) {
        hasBrowserChecks = true;
        if (planCriterion.checks.length === 0) {
          errors.push(`${criterionPath}.checks must contain at least one browser check.`);
        }
        planCriterion.checks.forEach((check, checkIndex) => {
          const checkPath = `${criterionPath}.checks[${checkIndex}]`;
          if (!isPlainObject(check)) {
            errors.push(`${checkPath} must be an object.`);
            return;
          }
          const allowedCheckKeys = ["id", "method", "type", "recipe", "timeoutMs"];
          for (const key of Object.keys(check)) {
            if (!allowedCheckKeys.includes(key)) {
              errors.push(`${checkPath} has unsupported property "${key}".`);
            }
          }
          if (!isNonEmptyString(check.id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(check.id)) {
            errors.push(`${checkPath}.id must contain only letters, numbers, dots, underscores, or hyphens.`);
          } else if (seenCheckIds.has(check.id)) {
            errors.push(`${checkPath}.id is duplicated: ${check.id}.`);
          } else {
            seenCheckIds.add(check.id);
          }
          if (check.method !== VERIFICATION_METHODS.BROWSER) {
            errors.push(`${checkPath}.method must be "${VERIFICATION_METHODS.BROWSER}".`);
          }
          if (check.type !== "browser") {
            errors.push(`${checkPath}.type must be "browser".`);
          }
          const timeoutError = validateBrowserCheckTimeout(check.timeoutMs);
          if (timeoutError) errors.push(`${checkPath}.timeoutMs is not valid: ${timeoutError}`);
          const recipeValidation = validateBrowserRecipe(check.recipe);
          for (const recipeError of recipeValidation.errors) {
            errors.push(`${checkPath}.recipe: ${recipeError}`);
          }
        });
        return;
      }

      if (planCriterion.method === VERIFICATION_METHODS.PROJECT_TESTS) {
        if (planCriterion.checks.length === 0) {
          errors.push(`${criterionPath}.checks must contain at least one project-test check.`);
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
          if (check.method !== VERIFICATION_METHODS.PROJECT_TESTS) {
            errors.push(`${checkPath}.method must be "${VERIFICATION_METHODS.PROJECT_TESTS}".`);
          }
          if (check.type !== "project-test") {
            errors.push(`${checkPath}.type must be "project-test".`);
          }
          if (!isNonEmptyString(check.testId)) {
            errors.push(`${checkPath}.testId must be a non-empty string.`);
          } else if (!catalogById.has(check.testId)) {
            errors.push(`${checkPath}.testId must reference an entry in testCatalog: ${check.testId}.`);
          }
          if (check.additionalEnv !== undefined) {
            if (!Array.isArray(check.additionalEnv)) {
              errors.push(`${checkPath}.additionalEnv must be an array of environment variable names.`);
            } else {
              if (check.additionalEnv.length > MAX_ADDITIONAL_ENV_VARS) {
                errors.push(`${checkPath}.additionalEnv must contain ${MAX_ADDITIONAL_ENV_VARS} names or fewer.`);
              }
              const seenEnvNames = new Set();
              check.additionalEnv.forEach((envName, envIndex) => {
                if (!isValidEnvironmentVariableName(envName)) {
                  errors.push(
                    `${checkPath}.additionalEnv[${envIndex}] must be a valid environment variable name.`,
                  );
                } else if (seenEnvNames.has(envName.toLowerCase())) {
                  errors.push(`${checkPath}.additionalEnv[${envIndex}] is duplicated: ${envName}.`);
                } else {
                  seenEnvNames.add(envName.toLowerCase());
                }
              });
            }
          }
        });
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
      const expectedMethod = aggregateRequirementMethod(criterionMethods);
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

  const browserSectionErrors = validateBrowserPlanSection(plan.browser, { hasBrowserChecks });
  for (const browserError of browserSectionErrors) {
    errors.push(browserError);
  }

  return { valid: errors.length === 0, errors };
}
