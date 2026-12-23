import { VERIFICATION_METHODS } from "./constants.js";
import { aggregateRequirementMethod, buildPlan } from "./planner.js";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function testIdentity(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.kind === "node-test-file" && typeof entry.testFile === "string") {
    return `node-test-file:${entry.testFile}`;
  }
  if (
    entry.kind === "package-script" &&
    typeof entry.packageManager === "string" &&
    typeof entry.script === "string"
  ) {
    return `package-script:${entry.packageManager}:${entry.script}`;
  }
  return null;
}

export function testCommandKey(entry) {
  const identity = testIdentity(entry);
  if (!identity || !entry?.command || typeof entry.command !== "object") return null;
  return [
    identity,
    entry.command.executable,
    JSON.stringify(Array.isArray(entry.command.args) ? entry.command.args : []),
    entry.command.cwd,
  ].join("\u0000");
}

function requirementReason(method, methods, hasBlockingScope) {
  if (hasBlockingScope) {
    return "Manual review is required because the requirement has material unresolved ambiguity or missing information.";
  }
  if (method === VERIFICATION_METHODS.FILE_INSPECTION) {
    return "All acceptance criteria are explicit static file facts.";
  }
  if (method === VERIFICATION_METHODS.MANUAL_REVIEW) {
    return "One or more acceptance criteria need manual review.";
  }
  if (method === VERIFICATION_METHODS.PROJECT_TESTS) {
    if (methods.every((item) => item === VERIFICATION_METHODS.PROJECT_TESTS)) {
      return "All acceptance criteria are mapped to explicit project tests.";
    }
    if (
      methods.every(
        (item) =>
          item === VERIFICATION_METHODS.PROJECT_TESTS ||
          item === VERIFICATION_METHODS.FILE_INSPECTION,
      )
    ) {
      return "Acceptance criteria use explicit project tests and file inspection.";
    }
    return "Acceptance criteria use reused verification mappings including project tests.";
  }
  if (method === VERIFICATION_METHODS.BROWSER) {
    if (methods.every((item) => item === VERIFICATION_METHODS.BROWSER)) {
      return "All acceptance criteria are mapped to explicit browser recipes.";
    }
    const extras = [];
    if (methods.includes(VERIFICATION_METHODS.PROJECT_TESTS)) extras.push("project tests");
    if (methods.includes(VERIFICATION_METHODS.FILE_INSPECTION)) extras.push("file inspection");
    if (extras.length > 0) {
      return `Acceptance criteria use explicit browser recipes and ${extras.join(" and ")}.`;
    }
    return "Acceptance criteria use reused verification mappings including browser checks.";
  }
  return "Re-verification reused preserved verification mappings.";
}

function cloneFileChecks(checks) {
  return checks.map((check) => ({
    id: check.id,
    method: VERIFICATION_METHODS.FILE_INSPECTION,
    type: check.type,
    path: check.path,
    ...(check.type === "file-contains" ? { text: check.text } : {}),
  }));
}

function cloneBrowserChecks(checks) {
  return checks.map((check) => ({
    id: check.id,
    method: VERIFICATION_METHODS.BROWSER,
    type: "browser",
    recipe: clone(check.recipe),
    ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}),
  }));
}

/**
 * Build a new verification plan that reuses compatible mappings from an older
 * validated plan. Test catalog IDs are never reused directly. Tests are matched
 * by identity and command against fresh discovery results.
 */
export function buildReusedPlan({
  runId,
  taskId,
  snapshot,
  contentHash,
  sourcePlan,
  sourcePlanHash,
  sourceRunId,
  testDiscovery,
  workspaceChanges,
  generatedAt = new Date().toISOString(),
}) {
  const basePlan = buildPlan({
    runId,
    taskId,
    set: snapshot,
    contentHash,
    generatedAt,
    testDiscovery,
  });

  const sourceCatalog = Array.isArray(sourcePlan.testCatalog) ? sourcePlan.testCatalog : [];
  const sourceCatalogById = new Map(
    sourceCatalog
      .filter((entry) => entry && typeof entry.id === "string")
      .map((entry) => [entry.id, entry]),
  );
  const sourceCommandCounts = new Map();
  for (const entry of sourceCatalog) {
    const key = testCommandKey(entry);
    if (!key) continue;
    sourceCommandCounts.set(key, (sourceCommandCounts.get(key) ?? 0) + 1);
  }

  const newCatalog = basePlan.testCatalog;
  const newByCommand = new Map();
  for (const entry of newCatalog) {
    const key = testCommandKey(entry);
    if (!key) continue;
    const entries = newByCommand.get(key) ?? [];
    entries.push(entry);
    newByCommand.set(key, entries);
  }

  const matchedTests = new Map();
  function matchProjectTest(oldTestId) {
    if (matchedTests.has(oldTestId)) return matchedTests.get(oldTestId);
    const oldEntry = sourceCatalogById.get(oldTestId);
    let match;
    if (!oldEntry) {
      match = {
        candidate: null,
        reason: "The source plan test catalog does not contain this test ID.",
      };
    } else {
      const key = testCommandKey(oldEntry);
      const sourceCount = key ? sourceCommandCounts.get(key) ?? 0 : 0;
      const candidates = key ? newByCommand.get(key) ?? [] : [];
      if (!key) {
        match = {
          candidate: null,
          reason: "The old test mapping has no safe test identity and command.",
        };
      } else if (sourceCount > 1) {
        match = {
          candidate: null,
          reason: "The old test catalog contains multiple entries with the same identity and command.",
        };
      } else if (candidates.length === 0) {
        match = {
          candidate: null,
          reason:
            "No newly discovered test has the same test identity and command. The mapping was dropped.",
        };
      } else if (candidates.length > 1) {
        match = {
          candidate: null,
          reason:
            "More than one newly discovered test has the same identity and command, so the mapping was dropped as ambiguous.",
        };
      } else {
        const candidate = candidates[0];
        if (Number.isInteger(oldEntry.command?.timeoutMs)) {
          candidate.command.timeoutMs = oldEntry.command.timeoutMs;
        }
        match = {
          candidate,
          reason: "Test identity and command still match after rediscovery.",
        };
      }
    }
    matchedTests.set(oldTestId, match);
    return match;
  }

  const sourceRequirementsById = new Map(
    (Array.isArray(sourcePlan.requirements) ? sourcePlan.requirements : [])
      .filter((entry) => entry && typeof entry.requirementId === "string")
      .map((entry) => [entry.requirementId, entry]),
  );
  const preserved = [];
  const dropped = [];

  const requirements = basePlan.requirements.map((baseRequirement) => {
    const sourceRequirement = sourceRequirementsById.get(baseRequirement.requirementId);
    if (!sourceRequirement || !Array.isArray(sourceRequirement.criteria)) {
      return clone(baseRequirement);
    }
    const blockingScope =
      Array.isArray(baseRequirement.unresolvedItems) &&
      baseRequirement.unresolvedItems.some((item) => item.material === true);

    const criteria = baseRequirement.criteria.map((baselineCriterion, criterionIndex) => {
      const sourceCriterion = sourceRequirement.criteria[criterionIndex];
      if (!sourceCriterion) return clone(baselineCriterion);
      const requirementId = baseRequirement.requirementId;

      if (sourceCriterion.method === VERIFICATION_METHODS.MANUAL_REVIEW) {
        preserved.push({
          requirementId,
          criterionIndex,
          method: sourceCriterion.method,
          sourceCheckId: null,
          reason: "Manual-review assignment was reused.",
        });
        return {
          index: criterionIndex,
          criterion: baselineCriterion.criterion,
          method: VERIFICATION_METHODS.MANUAL_REVIEW,
          reason: sourceCriterion.reason,
          checks: [],
        };
      }

      if (sourceCriterion.method === VERIFICATION_METHODS.FILE_INSPECTION) {
        const checks = cloneFileChecks(sourceCriterion.checks);
        for (const check of checks) {
          preserved.push({
            requirementId,
            criterionIndex,
            method: sourceCriterion.method,
            sourceCheckId: check.id,
            reason: "File-inspection check was reused.",
          });
        }
        return {
          index: criterionIndex,
          criterion: baselineCriterion.criterion,
          method: VERIFICATION_METHODS.FILE_INSPECTION,
          reason: sourceCriterion.reason,
          checks,
        };
      }

      if (sourceCriterion.method === VERIFICATION_METHODS.BROWSER) {
        const checks = cloneBrowserChecks(sourceCriterion.checks);
        for (const check of checks) {
          preserved.push({
            requirementId,
            criterionIndex,
            method: sourceCriterion.method,
            sourceCheckId: check.id,
            reason: "Browser recipe and timeout were reused.",
          });
        }
        return {
          index: criterionIndex,
          criterion: baselineCriterion.criterion,
          method: VERIFICATION_METHODS.BROWSER,
          reason: sourceCriterion.reason,
          checks,
        };
      }

      if (sourceCriterion.method === VERIFICATION_METHODS.PROJECT_TESTS) {
        const keptChecks = [];
        let droppedForCriterion = 0;
        for (const check of sourceCriterion.checks) {
          const match = matchProjectTest(check.testId);
          if (!match.candidate) {
            droppedForCriterion += 1;
            dropped.push({
              requirementId,
              criterionIndex,
              method: VERIFICATION_METHODS.PROJECT_TESTS,
              sourceCheckId: check.id,
              sourceTestId: check.testId,
              reason: match.reason,
            });
            continue;
          }
          const kept = {
            id: check.id,
            method: VERIFICATION_METHODS.PROJECT_TESTS,
            type: "project-test",
            testId: match.candidate.id,
            ...(Array.isArray(check.additionalEnv) && check.additionalEnv.length > 0
              ? { additionalEnv: [...check.additionalEnv] }
              : {}),
          };
          keptChecks.push(kept);
          preserved.push({
            requirementId,
            criterionIndex,
            method: VERIFICATION_METHODS.PROJECT_TESTS,
            sourceCheckId: check.id,
            sourceTestId: check.testId,
            testId: match.candidate.id,
            reason: match.reason,
          });
        }
        if (keptChecks.length === 0) {
          const fallbackMethod = baselineCriterion.method;
          const droppedEntries = dropped.filter(
            (entry) =>
              entry.requirementId === requirementId && entry.criterionIndex === criterionIndex,
          );
          for (const entry of droppedEntries) entry.fallbackMethod = fallbackMethod;
          return {
            ...clone(baselineCriterion),
            reason: `${baselineCriterion.reason} All mapped project tests were dropped during re-verification planning.`,
          };
        }
        return {
          index: criterionIndex,
          criterion: baselineCriterion.criterion,
          method: VERIFICATION_METHODS.PROJECT_TESTS,
          reason:
            droppedForCriterion > 0
              ? "Some project-test mappings were reused after test rediscovery. Unmatched test mappings were dropped."
              : sourceCriterion.reason,
          checks: keptChecks,
        };
      }

      const droppedEntry = {
        requirementId,
        criterionIndex,
        method: sourceCriterion.method ?? null,
        sourceCheckId: null,
        reason: "The source criterion method is not supported for reuse.",
        fallbackMethod: baselineCriterion.method,
      };
      dropped.push(droppedEntry);
      return clone(baselineCriterion);
    });

    const methods = criteria.map((criterion) => criterion.method);
    const method = aggregateRequirementMethod(methods);
    return {
      ...clone(baseRequirement),
      method,
      reason: requirementReason(method, methods, blockingScope),
      criteria,
    };
  });

  let checkNumber = 0;
  for (const requirement of requirements) {
    for (const criterion of requirement.criteria) {
      for (const check of criterion.checks) {
        checkNumber += 1;
        check.id = `CHK-${String(checkNumber).padStart(3, "0")}`;
      }
    }
  }

  const browser =
    sourcePlan.browser && typeof sourcePlan.browser === "object" && !Array.isArray(sourcePlan.browser)
      ? clone(sourcePlan.browser)
      : clone(basePlan.browser);

  return {
    ...basePlan,
    browser,
    requirements,
    derivedFrom: {
      schemaVersion: 1,
      sourceRunId,
      sourcePlanHash,
      sourceTaskId: sourcePlan.taskId,
      sourceRequirementSetVersion: sourcePlan.requirementSetVersion,
      sourceRequirementSetHash: sourcePlan.requirementSetHash,
      plannedAt: generatedAt,
      workspaceChanges: clone(workspaceChanges),
    },
    mappingReview: {
      preserved,
      dropped,
      summary: {
        preserved: preserved.length,
        dropped: dropped.length,
      },
    },
  };
}
