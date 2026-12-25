import { resolve } from "node:path";
import { readProjectConfig } from "../config.js";
import {
  ensureSafeDirectory,
  isStorageSafetyError,
  readStorageDirectory,
  readStorageFile,
  removeDirectorySafe,
  writeFileAtomic,
} from "../storage/safe-storage.js";
import { RequirementsError } from "../requirements/errors.js";
import {
  computeRequirementSetHash,
  readRequirementSetVersion,
  verifyRequirementApproval,
} from "../requirements/store.js";
import { validateRequirementSet } from "../requirements/validate.js";
import { readTask } from "../tasks/store.js";
import {
  VERIFICATION_RUN_STATUS,
  VERIFICATION_SCHEMA_VERSION,
  VERIFICATION_METHODS,
} from "./constants.js";
import { createEvidenceStore, evidenceDirectory } from "./evidence.js";
import { VerificationError } from "./errors.js";
import {
  BROWSER_SERVER_MODE_MANAGED,
  DEFAULT_SERVER_READINESS_TIMEOUT_MS,
  validateLocalBaseUrl,
} from "./browser/policy.js";
import {
  validateBrowserCheckTimeout,
  validateBrowserPlanSection,
  validateBrowserRecipe,
} from "./browser/recipe.js";
import { getVerificationMethod } from "./methods/index.js";
import { aggregateRequirementMethod, buildPlan, validatePlan } from "./planner.js";
import { discoverProjectTests } from "./project-tests/discovery.js";
import {
  parseDevelopmentServerCommand,
  resolveDevelopmentServerCommand,
} from "./server/command.js";
import {
  applyResolvedDevelopmentServerCommand,
  createDevelopmentServerRecord,
  startDevelopmentServer as startDevelopmentServerDefault,
} from "./server/lifecycle.js";
import { buildVerificationReport } from "./report.js";
import { redactDeep } from "./redact.js";
import {
  RUN_CONTEXT_FILE,
  RUN_PLAN_FILE,
  RUN_SNAPSHOT_FILE,
  RUN_VERDICTS_FILE,
  createRunDirectory,
  loadApprovedRequirementSnapshot,
  newRunId,
  readRunContext,
  readRunPlan,
  readVerificationRun,
  reportsDirectory,
  runContextPath,
  runDirectory,
  runEvidenceIndexPath,
  runFilePath,
  runPlanPath,
  runReportPath,
  runSnapshotPath,
  runVerdictsPath,
  serializeJson,
  writeJsonExclusive,
  writeTextExclusive,
} from "./store.js";
import { computeCoverage } from "./authoring/coverage.js";
import { readProposalDocument } from "./authoring/proposals.js";
import { buildReusedPlan } from "./reverification.js";
import { collectGitChangeContext } from "./workspace/git-changes.js";
import {
  WORKSPACE_FINGERPRINT_ALGORITHM,
  WORKSPACE_SNAPSHOT_LIMITS,
  collectWorkspaceState,
  compareWorkspaceInventories,
  unavailableWorkspaceChanges,
  workspaceStatesEqualAndComplete,
} from "./workspace/snapshot.js";
import {
  combineCheckOutcomes,
  evaluateRequirement,
  overallResultFromVerdicts,
  summarizeVerdicts,
} from "./verdicts.js";

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

async function storagePathExists(cwd, targetPath, { directory = false } = {}) {
  try {
    if (directory) await readStorageDirectory(cwd, targetPath);
    else await readStorageFile(cwd, targetPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function collectBrowserChecks(plan) {
  const checks = [];
  for (const planRequirement of Array.isArray(plan?.requirements) ? plan.requirements : []) {
    for (const planCriterion of Array.isArray(planRequirement?.criteria)
      ? planRequirement.criteria
      : []) {
      if (planCriterion.method !== VERIFICATION_METHODS.BROWSER) continue;
      for (const check of Array.isArray(planCriterion.checks) ? planCriterion.checks : []) {
        checks.push({
          requirementId: planRequirement.requirementId,
          criterionIndex: planCriterion.index,
          checkId: check.id,
        });
      }
    }
  }
  return checks;
}

function classifyServerFailure(code, message) {
  const detail =
    typeof message === "string" && message.length > 0
      ? message
      : "The development server could not be started.";
  switch (code) {
    case "SERVER_PORT_IN_USE":
      return {
        outcome: "blocked",
        result: "port-in-use",
        status: "port-in-use",
        summary:
          "Browser checks were not run because the configured local base URL is already in use by another process. Veriqo did not start or stop that process. Use browser.server.mode \"existing\" for a manually started server, or choose a free local port.",
      };
    case "SERVER_READINESS_TIMEOUT":
      return {
        outcome: "inconclusive",
        result: "timeout",
        status: "readiness-timeout",
        summary:
          "Browser checks were not run because the development server did not become ready before the readiness timeout.",
      };
    case "SERVER_EXITED_EARLY":
      return {
        outcome: "inconclusive",
        result: "exited-early",
        status: "exited-early",
        summary:
          "Browser checks were not run because the development server exited before it was ready.",
      };
    case "SERVER_EXECUTABLE_NOT_FOUND":
      return {
        outcome: "blocked",
        result: "executable-not-found",
        status: "executable-not-found",
        summary: `Browser checks were not run because the development server executable was not found on PATH: ${detail}`,
      };
    case "SERVER_COMMAND_INVALID":
      return {
        outcome: "blocked",
        result: "command-invalid",
        status: "command-invalid",
        summary: `Browser checks were not run because the development server command is not valid: ${detail}`,
      };
    case "SERVER_NOT_CONFIGURED":
      return {
        outcome: "blocked",
        result: "not-configured",
        status: "not-configured",
        summary:
          "Browser checks were not run because developmentServer.command is not configured in .agent-qa/config.json.",
      };
    default:
      return {
        outcome: "inconclusive",
        result: "start-failed",
        status: "start-failed",
        summary: `Browser checks were not run because the development server could not start: ${detail}`,
      };
  }
}

function buildDevelopmentServerSummary(result, record) {
  switch (result) {
    case "ready":
      return "Development server started, became ready, and was stopped by Veriqo.";
    case "permission-denied":
      return "Development server was not started because permission was denied.";
    case "not-configured":
      return "Development server was not started because developmentServer.command is not configured.";
    case "command-invalid":
      return "Development server was not started because the configured command is not valid or safe.";
    case "executable-not-found":
      return "Development server was not started because the executable was not found on PATH.";
    case "port-in-use":
      return "Development server was not started because the local base URL is already in use by another process. Veriqo did not stop that process.";
    case "timeout":
      return "Development server did not become ready before the readiness timeout.";
    case "exited-early":
      return "Development server exited before it was ready.";
    case "start-failed":
      return "Development server process could not start.";
    case "cleanup-failed":
      return "Development server started and became ready, but Veriqo could not confirm that it stopped the process tree it started.";
    case "exited-unexpectedly":
      return "Development server exited after it became ready and before Veriqo stopped it.";
    default:
      return record?.error?.message ?? "Development server lifecycle recorded.";
  }
}

async function requireInitialized(cwd) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    throw new VerificationError(error.message, "CONFIG_READ_FAILED");
  }
  if (!config) {
    throw new VerificationError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  return config;
}

async function loadSourceRunForReuse({
  cwd,
  taskId,
  sourceRunId,
  latestSnapshot,
}) {
  const sourceRun = await readVerificationRun(cwd, sourceRunId);
  if (sourceRun.taskId !== taskId) {
    throw new VerificationError(
      `Verification run ${sourceRunId} belongs to task ${sourceRun.taskId}, not task ${taskId}.`,
      "SOURCE_RUN_TASK_MISMATCH",
    );
  }
  if (
    sourceRun.status !== VERIFICATION_RUN_STATUS.PLANNED &&
    sourceRun.status !== VERIFICATION_RUN_STATUS.COMPLETED
  ) {
    throw new VerificationError(
      `Verification run ${sourceRunId} has an unknown status and cannot be reused.`,
      "SOURCE_RUN_INVALID",
    );
  }
  const sourceRequirementSet =
    sourceRun.requirementSet && typeof sourceRun.requirementSet === "object"
      ? sourceRun.requirementSet
      : null;
  if (!sourceRequirementSet) {
    throw new VerificationError(
      `Verification run ${sourceRunId} has no valid requirement set record.`,
      "SOURCE_RUN_INVALID",
    );
  }

  let sourceSnapshotText;
  try {
    sourceSnapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, sourceRunId), {
      encoding: "utf8",
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read the requirement snapshot for source run ${sourceRunId}: ${error.code ?? "read error"}`,
      "SOURCE_SNAPSHOT_READ_FAILED",
    );
  }
  if (computeRequirementSetHash(sourceSnapshotText) !== sourceRequirementSet.contentHash) {
    throw new VerificationError(
      `The requirement snapshot for source run ${sourceRunId} does not match its recorded hash.`,
      "SOURCE_SNAPSHOT_HASH_MISMATCH",
    );
  }
  let sourceSnapshot;
  try {
    sourceSnapshot = JSON.parse(sourceSnapshotText);
  } catch {
    throw new VerificationError(
      `The requirement snapshot for source run ${sourceRunId} is not valid JSON.`,
      "SOURCE_SNAPSHOT_INVALID",
    );
  }
  const snapshotValidation = validateRequirementSet(sourceSnapshot, {
    task: latestSnapshot.task,
  });
  if (!snapshotValidation.valid) {
    throw new VerificationError(
      `The requirement snapshot for source run ${sourceRunId} is not valid: ${snapshotValidation.errors
        .slice(0, 3)
        .join(" ")}`,
      "SOURCE_SNAPSHOT_INVALID",
    );
  }
  if (
    sourceRequirementSet.taskId !== taskId ||
    sourceRequirementSet.version !== sourceSnapshot.version ||
    sourceSnapshot.taskId !== taskId
  ) {
    throw new VerificationError(
      `The requirement snapshot for source run ${sourceRunId} does not match the source run record.`,
      "SOURCE_SNAPSHOT_INVALID",
    );
  }
  if (
    sourceRequirementSet.version !== latestSnapshot.version ||
    sourceRequirementSet.contentHash !== latestSnapshot.contentHash
  ) {
    throw new VerificationError(
      `Source run ${sourceRunId} used requirement set v${sourceRequirementSet.version}, but the latest approved requirement set is v${latestSnapshot.version}. Only a source run with the latest approved requirements can be reused. Create a new plan with 'veriqo verify plan ${taskId}'.`,
      "SOURCE_REQUIREMENTS_INCOMPATIBLE",
    );
  }

  let sourcePlanText;
  try {
    ({ text: sourcePlanText } = await readRunPlan(cwd, sourceRunId));
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError(
      `Could not read the plan for source run ${sourceRunId}.`,
      "SOURCE_PLAN_READ_FAILED",
    );
  }
  const sourcePlanHash = computeRequirementSetHash(sourcePlanText);
  if (sourceRun.planHash && sourceRun.planHash !== sourcePlanHash) {
    throw new VerificationError(
      `The plan file for source run ${sourceRunId} does not match the plan hash recorded by the run.`,
      "SOURCE_PLAN_INVALID",
    );
  }
  let sourcePlan;
  try {
    sourcePlan = JSON.parse(sourcePlanText);
  } catch {
    throw new VerificationError(
      `The plan for source run ${sourceRunId} is not valid JSON.`,
      "SOURCE_PLAN_INVALID",
    );
  }
  const sourcePlanValidation = validatePlan(sourcePlan, {
    runId: sourceRunId,
    taskId,
    snapshot: sourceSnapshot,
    contentHash: sourceRequirementSet.contentHash,
  });
  if (!sourcePlanValidation.valid) {
    throw new VerificationError(
      `The source plan for run ${sourceRunId} is not valid: ${sourcePlanValidation.errors
        .slice(0, 5)
        .join(" ")}${sourcePlanValidation.errors.length > 5 ? ` (${sourcePlanValidation.errors.length - 5} more errors)` : ""}`,
      "SOURCE_PLAN_INVALID",
    );
  }
  return { sourceRun, sourcePlan, sourcePlanHash };
}

async function collectReuseWorkspaceChanges({ cwd, sourceRun }) {
  let contextResult;
  try {
    contextResult = await readRunContext(cwd, sourceRun.id);
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    return unavailableWorkspaceChanges(
      `The source run workspace context could not be read (${error.message}).`,
    );
  }
  if (!contextResult) {
    return unavailableWorkspaceChanges(
      "The source run has no workspace context file. It may have been created by an older Veriqo version.",
    );
  }
  if (
    typeof sourceRun.contextHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(sourceRun.contextHash)
  ) {
    return unavailableWorkspaceChanges(
      "The source run has no workspace context hash. It may have been created by an older Veriqo version.",
    );
  }
  if (computeRequirementSetHash(contextResult.text) !== sourceRun.contextHash) {
    return unavailableWorkspaceChanges(
      "The source run workspace context hash does not match the source run record, so file-level changes cannot be confirmed.",
    );
  }
  const verifiedAfter = contextResult.data?.workspace?.after;
  let currentState;
  try {
    currentState = await collectWorkspaceState({ cwd: resolve(cwd) });
  } catch (error) {
    return unavailableWorkspaceChanges(
      `The current workspace could not be scanned (${error.message}).`,
    );
  }
  return compareWorkspaceInventories(verifiedAfter, currentState);
}

export async function createVerificationPlan({
  cwd,
  taskId,
  config = null,
  now = () => new Date(),
  fromRunId = null,
}) {
  const projectConfig = config ?? (await requireInitialized(cwd));
  if (!projectConfig) {
    throw new VerificationError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  const snapshot = await loadApprovedRequirementSnapshot({ cwd, taskId });
  const reuse =
    fromRunId === null || fromRunId === undefined
      ? null
      : await loadSourceRunForReuse({
          cwd,
          taskId,
          sourceRunId: fromRunId,
          latestSnapshot: snapshot,
        });
  const projectRoot = resolve(cwd);
  const testDiscovery = await discoverProjectTests({ cwd: projectRoot });
  const runId = newRunId();
  const createdAt = toIso(now);
  let plan;
  if (reuse) {
    const workspaceChanges = await collectReuseWorkspaceChanges({
      cwd,
      sourceRun: reuse.sourceRun,
    });
    plan = buildReusedPlan({
      runId,
      taskId,
      snapshot: snapshot.set,
      contentHash: snapshot.contentHash,
      sourcePlan: reuse.sourcePlan,
      sourcePlanHash: reuse.sourcePlanHash,
      sourceRunId: fromRunId,
      testDiscovery,
      workspaceChanges,
      generatedAt: createdAt,
    });
  } else {
    plan = buildPlan({
      runId,
      taskId,
      set: snapshot.set,
      contentHash: snapshot.contentHash,
      generatedAt: createdAt,
      testDiscovery,
    });
  }
  const planValidation = validatePlan(plan, {
    runId,
    taskId,
    snapshot: snapshot.set,
    contentHash: snapshot.contentHash,
  });
  if (!planValidation.valid) {
    throw new VerificationError(
      `The generated verification plan is not valid: ${planValidation.errors.join(" ")}`,
      "PLAN_BUILD_FAILED",
    );
  }

  const directory = await createRunDirectory(cwd, runId);
  try {
    await writeTextExclusive(cwd, runSnapshotPath(cwd, runId), snapshot.rawText);
    await writeJsonExclusive(cwd, runPlanPath(cwd, runId), plan);
    const run = {
      schemaVersion: VERIFICATION_SCHEMA_VERSION,
      id: runId,
      taskId,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
      status: VERIFICATION_RUN_STATUS.PLANNED,
      project: snapshot.project,
      requirementSet: {
        taskId,
        version: snapshot.version,
        contentHash: snapshot.contentHash,
        approvedAt: snapshot.approvedAt,
        approvalRecord: snapshot.approvalRecord,
        snapshotFile: RUN_SNAPSHOT_FILE,
      },
      ...(reuse
        ? {
            derivedFrom: {
              sourceRunId: fromRunId,
              sourcePlanHash: reuse.sourcePlanHash,
            },
          }
        : {}),
      planFile: RUN_PLAN_FILE,
      planHash: null,
      verdictsFile: null,
      evidenceIndexFile: null,
      reports: null,
      overallResult: null,
      summary: null,
    };
    await writeJsonExclusive(cwd, runFilePath(cwd, runId), run);
    return {
      run,
      plan,
      runId,
      directory,
      planPath: runPlanPath(cwd, runId),
      snapshotPath: runSnapshotPath(cwd, runId),
      runFilePath: runFilePath(cwd, runId),
    };
  } catch (error) {
    await removeDirectorySafe(cwd, directory).catch(() => {});
    throw error;
  }
}

export async function mapProjectTest({
  cwd,
  runId,
  requirementId,
  criterionNumber,
  testId,
  timeoutMs = null,
  additionalEnv = [],
}) {
  await requireInitialized(cwd);
  const run = await readVerificationRun(cwd, runId);
  if (run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} cannot be edited because it is ${run.status}. Only planned runs can be edited. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
      "RUN_NOT_EDITABLE",
    );
  }

  let snapshotText;
  try {
    snapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, runId), {
      encoding: "utf8",
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read the requirement snapshot for run ${runId}: ${error.code ?? "read error"}`,
      "SNAPSHOT_READ_FAILED",
    );
  }
  if (computeRequirementSetHash(snapshotText) !== run.requirementSet.contentHash) {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} does not match its recorded hash.`,
      "SNAPSHOT_HASH_MISMATCH",
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(snapshotText);
  } catch {
    throw new VerificationError("The requirement snapshot is not valid JSON.", "SNAPSHOT_INVALID");
  }

  const { data: plan } = await readRunPlan(cwd, runId);
  if (!Array.isArray(plan.requirements)) {
    throw new VerificationError("The verification plan has no requirements array.", "PLAN_INVALID");
  }
  const planRequirement = plan.requirements.find(
    (entry) => entry?.requirementId === requirementId,
  );
  if (!planRequirement) {
    throw new VerificationError(
      `Requirement ${requirementId} was not found in the plan for run ${runId}.`,
      "REQUIREMENT_NOT_IN_PLAN",
    );
  }
  if (
    !Number.isInteger(criterionNumber) ||
    criterionNumber < 1 ||
    criterionNumber > (Array.isArray(planRequirement.criteria) ? planRequirement.criteria.length : 0)
  ) {
    throw new VerificationError(
      `Criterion number must be between 1 and ${Array.isArray(planRequirement.criteria) ? planRequirement.criteria.length : 0} for ${requirementId}.`,
      "INVALID_CRITERION_NUMBER",
    );
  }
  const criterion = planRequirement.criteria[criterionNumber - 1];
  const catalog = Array.isArray(plan.testCatalog) ? plan.testCatalog : [];
  const catalogEntry = catalog.find((entry) => entry?.id === testId);
  if (!catalogEntry) {
    throw new VerificationError(
      `Test ID not found in the plan test catalog: ${testId}. Use 'veriqo verify discover' or read the plan testCatalog.`,
      "TEST_NOT_IN_CATALOG",
    );
  }
  if (!Array.isArray(criterion.checks)) criterion.checks = [];
  if (criterion.method === VERIFICATION_METHODS.PROJECT_TESTS) {
    if (criterion.checks.some((check) => check?.testId === testId)) {
      throw new VerificationError(
        `Test ${testId} is already mapped to ${requirementId} criterion ${criterionNumber}.`,
        "TEST_ALREADY_MAPPED",
      );
    }
  } else {
    criterion.checks = [];
    criterion.method = VERIFICATION_METHODS.PROJECT_TESTS;
    criterion.reason = `Project test ${testId} was mapped to this criterion by the user.`;
  }

  if (timeoutMs !== null && timeoutMs !== undefined) {
    if (!Number.isInteger(timeoutMs)) {
      throw new VerificationError("Timeout must be an integer in milliseconds.", "INVALID_TIMEOUT");
    }
    catalogEntry.command.timeoutMs = timeoutMs;
  }

  const usedCheckIds = new Set();
  for (const requirement of plan.requirements) {
    for (const criterionEntry of Array.isArray(requirement?.criteria) ? requirement.criteria : []) {
      for (const check of Array.isArray(criterionEntry?.checks) ? criterionEntry.checks : []) {
        if (typeof check?.id === "string") usedCheckIds.add(check.id);
      }
    }
  }
  let checkNumber = 1;
  let checkId = `CHK-${String(checkNumber).padStart(3, "0")}`;
  while (usedCheckIds.has(checkId)) {
    checkNumber += 1;
    checkId = `CHK-${String(checkNumber).padStart(3, "0")}`;
  }
  const check = {
    id: checkId,
    method: VERIFICATION_METHODS.PROJECT_TESTS,
    type: "project-test",
    testId,
    ...(Array.isArray(additionalEnv) && additionalEnv.length > 0
      ? { additionalEnv: [...additionalEnv] }
      : {}),
  };
  criterion.checks.push(check);

  const criterionMethods = planRequirement.criteria.map((entry) => entry.method);
  planRequirement.method = aggregateRequirementMethod(criterionMethods);
  if (!Array.isArray(planRequirement.unresolved) || planRequirement.unresolved.length === 0) {
    if (planRequirement.method === VERIFICATION_METHODS.PROJECT_TESTS) {
      planRequirement.reason = criterionMethods.every(
        (method) => method === VERIFICATION_METHODS.PROJECT_TESTS,
      )
        ? "All acceptance criteria are mapped to explicit project tests."
        : "Acceptance criteria use explicit project tests and file inspection.";
    } else if (planRequirement.method === VERIFICATION_METHODS.FILE_INSPECTION) {
      planRequirement.reason = "All acceptance criteria are explicit static file facts.";
    } else {
      planRequirement.reason = "One or more acceptance criteria need manual review.";
    }
  }

  const validation = validatePlan(plan, {
    runId,
    taskId: run.taskId,
    snapshot,
    contentHash: run.requirementSet.contentHash,
  });
  if (!validation.valid) {
    throw new VerificationError(
      `The edited verification plan is not valid: ${validation.errors.join(" ")}`,
      "PLAN_INVALID",
    );
  }
  await writeFileAtomic(cwd, runPlanPath(cwd, runId), serializeJson(plan));
  return { run, plan, requirement: planRequirement, criterion, check, test: catalogEntry };
}

export async function mapBrowserRecipe({
  cwd,
  runId,
  requirementId,
  criterionNumber,
  recipe,
  timeoutMs = null,
}) {
  await requireInitialized(cwd);
  const run = await readVerificationRun(cwd, runId);
  if (run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} cannot be edited because it is ${run.status}. Only planned runs can be edited. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
      "RUN_NOT_EDITABLE",
    );
  }

  let snapshotText;
  try {
    snapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, runId), {
      encoding: "utf8",
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read the requirement snapshot for run ${runId}: ${error.code ?? "read error"}`,
      "SNAPSHOT_READ_FAILED",
    );
  }
  if (computeRequirementSetHash(snapshotText) !== run.requirementSet.contentHash) {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} does not match its recorded hash.`,
      "SNAPSHOT_HASH_MISMATCH",
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(snapshotText);
  } catch {
    throw new VerificationError("The requirement snapshot is not valid JSON.", "SNAPSHOT_INVALID");
  }

  const { data: plan } = await readRunPlan(cwd, runId);
  if (!Array.isArray(plan.requirements)) {
    throw new VerificationError("The verification plan has no requirements array.", "PLAN_INVALID");
  }
  const planRequirement = plan.requirements.find(
    (entry) => entry?.requirementId === requirementId,
  );
  if (!planRequirement) {
    throw new VerificationError(
      `Requirement ${requirementId} was not found in the plan for run ${runId}.`,
      "REQUIREMENT_NOT_IN_PLAN",
    );
  }
  if (
    !Number.isInteger(criterionNumber) ||
    criterionNumber < 1 ||
    criterionNumber > (Array.isArray(planRequirement.criteria) ? planRequirement.criteria.length : 0)
  ) {
    throw new VerificationError(
      `Criterion number must be between 1 and ${Array.isArray(planRequirement.criteria) ? planRequirement.criteria.length : 0} for ${requirementId}.`,
      "INVALID_CRITERION_NUMBER",
    );
  }
  const criterion = planRequirement.criteria[criterionNumber - 1];

  const browserSection = plan.browser;
  if (!browserSection || typeof browserSection !== "object" || Array.isArray(browserSection)) {
    throw new VerificationError(
      `The plan for run ${runId} has no browser section. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
      "BROWSER_BASE_URL_REQUIRED",
    );
  }
  const baseUrlValue = browserSection.baseUrl;
  if (
    baseUrlValue === undefined ||
    baseUrlValue === null ||
    (typeof baseUrlValue === "string" && baseUrlValue.trim() === "")
  ) {
    throw new VerificationError(
      `The plan for run ${runId} has no browser.baseUrl. Edit ${runPlanPath(cwd, runId)} and set browser.baseUrl to a local URL such as http://127.0.0.1:4173 before mapping a browser recipe.`,
      "BROWSER_BASE_URL_REQUIRED",
    );
  }
  const baseValidation = validateLocalBaseUrl(baseUrlValue);
  if (!baseValidation.valid) {
    throw new VerificationError(
      `The plan browser.baseUrl is not valid: ${baseValidation.error}`,
      "BROWSER_BASE_URL_INVALID",
    );
  }
  const sectionErrors = validateBrowserPlanSection(browserSection, { hasBrowserChecks: false });
  if (sectionErrors.length > 0) {
    throw new VerificationError(
      `The plan browser section is not valid: ${sectionErrors.join(" ")}`,
      "PLAN_INVALID",
    );
  }
  const recipeValidation = validateBrowserRecipe(recipe);
  if (!recipeValidation.valid) {
    throw new VerificationError(
      `The browser recipe is not valid: ${recipeValidation.errors.join(" ")}`,
      "INVALID_BROWSER_RECIPE",
    );
  }
  const timeoutError = validateBrowserCheckTimeout(timeoutMs);
  if (timeoutError) {
    throw new VerificationError(timeoutError, "INVALID_TIMEOUT");
  }

  if (!Array.isArray(criterion.checks)) criterion.checks = [];
  if (criterion.method !== VERIFICATION_METHODS.BROWSER) {
    criterion.checks = [];
    criterion.method = VERIFICATION_METHODS.BROWSER;
    criterion.reason = "Browser recipe was mapped to this criterion by the user.";
  }

  const usedCheckIds = new Set();
  for (const requirement of plan.requirements) {
    for (const criterionEntry of Array.isArray(requirement?.criteria) ? requirement.criteria : []) {
      for (const check of Array.isArray(criterionEntry?.checks) ? criterionEntry.checks : []) {
        if (typeof check?.id === "string") usedCheckIds.add(check.id);
      }
    }
  }
  let checkNumber = 1;
  let checkId = `CHK-${String(checkNumber).padStart(3, "0")}`;
  while (usedCheckIds.has(checkId)) {
    checkNumber += 1;
    checkId = `CHK-${String(checkNumber).padStart(3, "0")}`;
  }
  const check = {
    id: checkId,
    method: VERIFICATION_METHODS.BROWSER,
    type: "browser",
    recipe,
    ...(timeoutMs !== null && timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  criterion.checks.push(check);

  const criterionMethods = planRequirement.criteria.map((entry) => entry.method);
  planRequirement.method = aggregateRequirementMethod(criterionMethods);
  if (!Array.isArray(planRequirement.unresolved) || planRequirement.unresolved.length === 0) {
    if (planRequirement.method === VERIFICATION_METHODS.BROWSER) {
      const hasProjectTests = criterionMethods.includes(VERIFICATION_METHODS.PROJECT_TESTS);
      const hasFileInspection = criterionMethods.includes(VERIFICATION_METHODS.FILE_INSPECTION);
      planRequirement.reason =
        hasProjectTests && hasFileInspection
          ? "Acceptance criteria use explicit browser recipes, project tests, and file inspection."
          : hasProjectTests
            ? "Acceptance criteria use explicit browser recipes and project tests."
            : hasFileInspection
              ? "Acceptance criteria use explicit browser recipes and file inspection."
              : "All acceptance criteria are mapped to explicit browser recipes.";
    } else if (planRequirement.method === VERIFICATION_METHODS.PROJECT_TESTS) {
      planRequirement.reason = criterionMethods.every(
        (method) => method === VERIFICATION_METHODS.PROJECT_TESTS,
      )
        ? "All acceptance criteria are mapped to explicit project tests."
        : "Acceptance criteria use explicit project tests and file inspection.";
    } else if (planRequirement.method === VERIFICATION_METHODS.FILE_INSPECTION) {
      planRequirement.reason = "All acceptance criteria are explicit static file facts.";
    } else {
      planRequirement.reason = "One or more acceptance criteria need manual review.";
    }
  }

  const validation = validatePlan(plan, {
    runId,
    taskId: run.taskId,
    snapshot,
    contentHash: run.requirementSet.contentHash,
  });
  if (!validation.valid) {
    throw new VerificationError(
      `The edited verification plan is not valid: ${validation.errors.join(" ")}`,
      "PLAN_INVALID",
    );
  }
  await writeFileAtomic(cwd, runPlanPath(cwd, runId), serializeJson(plan));
  return {
    run,
    plan,
    requirement: planRequirement,
    criterion,
    check,
    baseUrl: baseValidation.normalized,
  };
}

async function confirmSnapshotApproval(cwd, run, snapshot) {
  let task;
  let current;
  try {
    task = await readTask(cwd, run.taskId);
    if (!task) {
      throw new VerificationError(`Task not found: ${run.taskId}`, "TASK_NOT_FOUND");
    }
    current = await readRequirementSetVersion(cwd, run.taskId, run.requirementSet.version);
  } catch (error) {
    if (error instanceof RequirementsError) {
      throw new VerificationError(error.message, error.code);
    }
    throw error;
  }
  if (!current) {
    throw new VerificationError(
      `Approved requirement set v${run.requirementSet.version} for task ${run.taskId} is missing. Create a new verification plan.`,
      "REQUIREMENT_SET_NOT_FOUND",
    );
  }
  const validation = validateRequirementSet(current.set, { task });
  if (!validation.valid) {
    throw new VerificationError(
      `Requirement set v${run.requirementSet.version} for task ${run.taskId} is not valid anymore.`,
      "REQUIREMENT_SET_INVALID",
    );
  }
  const approval = await verifyRequirementApproval(cwd, run.taskId, run.requirementSet.version, {
    text: current.text,
    set: current.set,
  });
  if (!approval.ok) {
    throw new VerificationError(approval.message, approval.code);
  }
  if (approval.actualHash !== run.requirementSet.contentHash) {
    throw new VerificationError(
      `The approved requirement set changed after this plan was created. Create a new verification plan with 'veriqo verify plan ${run.taskId}'.`,
      "APPROVAL_CHANGED_AFTER_PLAN",
    );
  }
  const snapshotValidation = validateRequirementSet(snapshot, { task });
  if (!snapshotValidation.valid) {
    throw new VerificationError(
      "The requirement snapshot in this run is not valid.",
      "SNAPSHOT_INVALID",
    );
  }
}

export { evaluateTaskCompletion } from "./acceptance.js";

export async function executeVerificationRun({
  cwd,
  runId,
  now = () => new Date(),
  authorizeTest = null,
  authorizeBrowser = null,
  authorizeServer = null,
  loadPlaywright = undefined,
  browserSessionFactory = null,
  startDevelopmentServer = startDevelopmentServerDefault,
  env = process.env,
  platform = process.platform,
  maxOutputBytes = undefined,
}) {
  const projectConfig = await requireInitialized(cwd);
  const run = await readVerificationRun(cwd, runId);
  if (run.status === VERIFICATION_RUN_STATUS.COMPLETED) {
    throw new VerificationError(
      `Verification run ${runId} is already completed. It was not run again. No evidence, verdicts, reports, or timestamps were changed. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
      "RUN_ALREADY_COMPLETED",
    );
  }
  if (run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} has an unknown status: ${run.status}`,
      "RUN_INVALID",
    );
  }
  const priorOutputs = [
    { path: evidenceDirectory(cwd, runId), directory: true },
    { path: runEvidenceIndexPath(cwd, runId) },
    { path: runContextPath(cwd, runId) },
    { path: runVerdictsPath(cwd, runId) },
    { path: runReportPath(cwd, runId, "json") },
    { path: runReportPath(cwd, runId, "md") },
  ];
  for (const output of priorOutputs) {
    if (await storagePathExists(cwd, output.path, { directory: output.directory === true })) {
      throw new VerificationError(
        `Verification run ${runId} already has verification outputs. It was not run again. No evidence, verdicts, reports, or timestamps were changed. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
        "RUN_ALREADY_COMPLETED",
      );
    }
  }

  let snapshotText;
  try {
    snapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, runId), {
      encoding: "utf8",
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read the requirement snapshot for run ${runId}: ${error.code ?? "read error"}`,
      "SNAPSHOT_READ_FAILED",
    );
  }
  if (computeRequirementSetHash(snapshotText) !== run.requirementSet.contentHash) {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} does not match its recorded hash.`,
      "SNAPSHOT_HASH_MISMATCH",
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(snapshotText);
  } catch {
    throw new VerificationError("The requirement snapshot is not valid JSON.", "SNAPSHOT_INVALID");
  }

  await confirmSnapshotApproval(cwd, run, snapshot);

  let planText;
  try {
    ({ text: planText } = await readRunPlan(cwd, runId));
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError(`Could not read the plan for run ${runId}.`, "PLAN_READ_FAILED");
  }
  let plan;
  try {
    plan = JSON.parse(planText);
  } catch {
    throw new VerificationError(
      "The verification plan is not valid JSON. No checks were run.",
      "PLAN_INVALID",
    );
  }
  const planHash = computeRequirementSetHash(planText);
  const planValidation = validatePlan(plan, {
    runId,
    taskId: run.taskId,
    snapshot,
    contentHash: run.requirementSet.contentHash,
  });
  if (!planValidation.valid) {
    throw new VerificationError(
      `The verification plan is not valid. No checks were run.\n- ${planValidation.errors.join("\n- ")}`,
      "PLAN_INVALID",
    );
  }

  const rootDirectory = resolve(cwd);
  let workspaceBefore = null;
  let workspaceBeforeError = null;
  try {
    workspaceBefore = await collectWorkspaceState({ cwd: rootDirectory });
  } catch (error) {
    workspaceBeforeError = error?.message ?? "The workspace state could not be collected.";
  }
  let gitChanges;
  try {
    gitChanges = await collectGitChangeContext({ cwd: rootDirectory, env });
  } catch {
    gitChanges = {
      available: false,
      capturedAt: toIso(now),
      reason: "Git information is not available for this folder.",
      commit: null,
      branch: null,
      detached: false,
      changed: [],
      added: [],
      deleted: [],
      renamed: [],
      untracked: [],
      counts: { changed: 0, added: 0, deleted: 0, renamed: 0, untracked: 0 },
      truncated: false,
      sensitiveSkipped: 0,
      agentQaExcluded: 0,
    };
  }
  const evidenceStore = await createEvidenceStore({ cwd, runId, now });
  const browserSection =
    plan.browser && typeof plan.browser === "object" && !Array.isArray(plan.browser)
      ? plan.browser
      : {};
  const serverSection =
    browserSection.server &&
    typeof browserSection.server === "object" &&
    !Array.isArray(browserSection.server)
      ? browserSection.server
      : {};
  const serverMode = serverSection.mode ?? "existing";
  const affectedBrowserChecks = collectBrowserChecks(plan);
  const usesManagedServer =
    serverMode === BROWSER_SERVER_MODE_MANAGED && affectedBrowserChecks.length > 0;
  let serverHandle = null;
  let serverRecord = null;
  let serverPermission = {
    required: false,
    requested: false,
    granted: false,
    mode: "not-requested",
    decidedAt: null,
  };
  let serverFailure = null;
  let serverInfo = null;
  let serverResult = null;
  let serverError = null;
  let cleanupProblem = null;

  if (usesManagedServer) {
    const baseValidation = validateLocalBaseUrl(browserSection.baseUrl);
    const readinessTimeoutMs = Number.isInteger(serverSection.readinessTimeoutMs)
      ? serverSection.readinessTimeoutMs
      : DEFAULT_SERVER_READINESS_TIMEOUT_MS;
    const rawCommand = projectConfig?.developmentServer?.command;
    serverRecord = createDevelopmentServerRecord({
      command: typeof rawCommand === "string" ? rawCommand : null,
      cwd: rootDirectory,
      baseUrl: baseValidation.valid ? baseValidation.normalized : browserSection.baseUrl,
      readinessTimeoutMs,
      now,
    });
    serverPermission = {
      required: true,
      requested: false,
      granted: false,
      mode: "not-requested",
      decidedAt: null,
    };
    const markServerFailure = ({ outcome, result, code, message, summary, policyRule }) => {
      serverResult = result;
      serverError = {
        code: code ?? `SERVER_${result.toUpperCase().replace(/-/g, "_")}`,
        message: message ?? summary,
      };
      serverFailure = {
        outcome,
        result: `server-${result}`,
        summary,
        policy: { rule: policyRule ?? `server-${result}`, message: summary },
        error: { ...serverError },
      };
      serverInfo = {
        mode: "managed",
        result: serverFailure.result,
        startedByAgentQa: serverRecord?.startedByAgentQa === true,
      };
    };
    if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
      serverRecord.status = "not-configured";
      serverRecord.stop.completed = true;
      markServerFailure({
        outcome: "blocked",
        result: "not-configured",
        code: "SERVER_NOT_CONFIGURED",
        message: "developmentServer.command is not configured in .agent-qa/config.json.",
        summary:
          "Browser checks were not run because developmentServer.command is not configured in .agent-qa/config.json. Run 'veriqo init' or edit the configuration to set a development server command.",
      });
      serverRecord.error = { ...serverError };
    } else {
      const parsed = parseDevelopmentServerCommand(rawCommand);
      if (!parsed.valid) {
        serverRecord.command.requested = rawCommand.trim();
        serverRecord.stop.completed = true;
        const result =
          parsed.code === "SERVER_NOT_CONFIGURED" ? "not-configured" : "command-invalid";
        serverRecord.status = result;
        markServerFailure({
          outcome: "blocked",
          result,
          code: parsed.code,
          message: parsed.error,
          summary: `Browser checks were not run because the development server command is not valid: ${parsed.error}`,
        });
        serverRecord.error = { ...serverError };
      } else {
        const resolved = await resolveDevelopmentServerCommand({
          parsed,
          cwd: rootDirectory,
          env,
          platform,
        });
        if (!resolved.valid) {
          serverRecord.command.requested = parsed.displayCommand;
          serverRecord.command.requestedExecutable = parsed.executable;
          serverRecord.command.requestedArgs = [...parsed.args];
          const result =
            resolved.code === "SERVER_EXECUTABLE_NOT_FOUND"
              ? "executable-not-found"
              : "command-invalid";
          serverRecord.status = result;
          serverRecord.stop.completed = true;
          markServerFailure({
            outcome: "blocked",
            result,
            code: resolved.code,
            message: resolved.error,
            summary: `Browser checks were not run because the development server command could not be used: ${resolved.error}`,
          });
          serverRecord.error = { ...serverError };
        } else {
          applyResolvedDevelopmentServerCommand(serverRecord, parsed, resolved);
          const request = {
            serverId: "development-server",
            mode: "managed",
            command: parsed.displayCommand,
            requestedExecutable: resolved.requestedExecutable,
            resolvedExecutable: resolved.resolvedExecutable,
            args: [...resolved.requestedArgs],
            spawnExecutable: resolved.executable,
            spawnArgs: [...resolved.args],
            cwd: resolved.cwd,
            windowsWrapper: resolved.windowsWrapper,
            shell: false,
            environment: resolved.environment,
            baseUrl: baseValidation.normalized,
            readinessUrl: baseValidation.normalized,
            readinessTimeoutMs,
            browserChecks: affectedBrowserChecks.map((entry) => ({ ...entry })),
            stopPolicy: "Veriqo stops only the development server process tree it started.",
          };
          let decision = { granted: false, mode: "no-handler" };
          if (typeof authorizeServer === "function") {
            try {
              const answer = await authorizeServer(request);
              if (answer === true) {
                decision = { granted: true, mode: "callback" };
              } else if (answer === false) {
                decision = { granted: false, mode: "callback" };
              } else if (answer && typeof answer === "object") {
                decision = {
                  granted: answer.granted === true,
                  mode: typeof answer.mode === "string" ? answer.mode : "callback",
                };
              }
            } catch {
              decision = { granted: false, mode: "prompt-error" };
            }
          }
          serverPermission = {
            required: true,
            requested: true,
            granted: decision.granted,
            mode: decision.mode,
            decidedAt: toIso(now),
          };
          if (!serverPermission.granted) {
            serverRecord.status = "permission-denied";
            serverRecord.stop.completed = true;
            markServerFailure({
              outcome: "blocked",
              result: "permission-denied",
              code: "SERVER_PERMISSION_DENIED",
              message: "Permission to start the development server was denied.",
              summary:
                "Browser checks were not run because permission to start the development server was denied.",
              policyRule: "permission-denied",
            });
            serverRecord.error = { ...serverError };
          } else {
            try {
              serverHandle = await startDevelopmentServer({
                command: rawCommand,
                cwd: rootDirectory,
                baseUrl: baseValidation.normalized,
                readinessTimeoutMs,
                platform,
                env,
                now,
              });
              serverRecord = serverHandle?.record ?? serverRecord;
              serverRecord.status = "ready";
              serverResult = "ready";
              serverInfo = {
                mode: "managed",
                result: "ready",
                startedByAgentQa: serverRecord.startedByAgentQa === true,
                startedAt: serverRecord.startedAt,
                readyAt: serverRecord.readyAt,
                readinessDurationMs: serverRecord.readinessDurationMs,
                readinessTimeoutMs,
                baseUrl: baseValidation.normalized,
              };
            } catch (error) {
              const code = error?.code ?? "SERVER_START_FAILED";
              if (error?.details?.record) serverRecord = error.details.record;
              const classified = classifyServerFailure(code, error?.message);
              markServerFailure({
                outcome: classified.outcome,
                result: classified.result,
                code,
                message: error?.message ?? classified.summary,
                summary: classified.summary,
              });
              if (!serverRecord.error) serverRecord.error = { ...serverError };
              if (!serverRecord.status || serverRecord.status === "not-started") {
                serverRecord.status = classified.status;
              }
            }
          }
        }
      }
    }
  }

  const requirementEvaluations = [];
  try {
    for (const requirement of snapshot.requirements) {
    const planRequirement = plan.requirements.find(
      (entry) => entry.requirementId === requirement.id,
    );
    const criteriaResults = [];
    for (const planCriterion of planRequirement.criteria) {
      const criterionText = requirement.acceptanceCriteria[planCriterion.index];
      if (planCriterion.method === VERIFICATION_METHODS.MANUAL_REVIEW) {
        const method = getVerificationMethod(VERIFICATION_METHODS.MANUAL_REVIEW);
        const methodResult = await method.execute({
          requirement,
          criterionIndex: planCriterion.index,
          criterionText,
          planRequirement,
          planCriterion,
        });
        const stored = await evidenceStore.add({
          kind: methodResult.kind,
          method: planCriterion.method,
          requirementIds: [requirement.id],
          checkIds: [],
          criterionIndex: planCriterion.index,
          summary: methodResult.summary,
          data: methodResult.data,
        });
        criteriaResults.push({
          index: planCriterion.index,
          criterion: criterionText,
          method: planCriterion.method,
          outcome: methodResult.outcome,
          summary: methodResult.summary,
          evidenceIds: [stored.item.id],
          checkIds: [],
        });
        continue;
      }

      if (planCriterion.method === VERIFICATION_METHODS.BROWSER) {
        const browserChecks = getVerificationMethod(VERIFICATION_METHODS.BROWSER);
        const checkResults = [];
        for (const check of planCriterion.checks) {
          let methodResult;
          try {
            methodResult = await browserChecks.execute({
              projectRoot: resolve(cwd),
              requirement,
              criterionIndex: planCriterion.index,
              criterionText,
              planRequirement,
              planCriterion,
              check,
              plan,
              authorizeBrowser,
              now,
              loadPlaywright,
              browserSessionFactory,
              serverFailure,
              serverInfo,
            });
          } catch (error) {
            methodResult = {
              outcome: "inconclusive",
              kind: "browser-check-inconclusive",
              summary:
                "The browser check could not run because of an unexpected error. The criterion needs review.",
              data: {
                requirementId: requirement.id,
                criterionIndex: planCriterion.index,
                checkId: check.id,
                result: "execution-error",
                error: { code: error?.code ?? "BROWSER_ERROR" },
              },
              artifacts: [],
            };
          }
          const screenshots = [];
          for (const artifact of Array.isArray(methodResult.artifacts) ? methodResult.artifacts : []) {
            const storedArtifact = await evidenceStore.addArtifact({
              kind: artifact.kind ?? "browser-screenshot",
              method: planCriterion.method,
              requirementIds: [requirement.id],
              checkIds: [check.id],
              criterionIndex: planCriterion.index,
              summary: artifact.summary ?? "Screenshot captured after a browser check.",
              mediaType: artifact.mediaType ?? "image/png",
              extension: artifact.extension ?? "png",
              data: artifact.data,
            });
            screenshots.push({
              evidenceId: storedArtifact.item.id,
              label: artifact.label ?? "screenshot",
              file: storedArtifact.item.file,
              contentHash: storedArtifact.item.contentHash,
              size: storedArtifact.item.size,
              mediaType: storedArtifact.item.mediaType,
              capturedAt: artifact.capturedAt ?? null,
            });
          }
          const data = { ...(methodResult.data ?? {}) };
          if (screenshots.length > 0) {
            data.artifacts = { screenshots };
          }
          const stored = await evidenceStore.add({
            kind: methodResult.kind,
            method: planCriterion.method,
            requirementIds: [requirement.id],
            checkIds: [check.id],
            criterionIndex: planCriterion.index,
            summary: methodResult.summary,
            data,
          });
          checkResults.push({
            checkId: check.id,
            outcome: methodResult.outcome,
            summary: methodResult.summary,
            evidenceId: stored.item.id,
          });
        }
        const criterionOutcome = combineCheckOutcomes(checkResults);
        criteriaResults.push({
          index: planCriterion.index,
          criterion: criterionText,
          method: planCriterion.method,
          outcome: criterionOutcome,
          summary: checkResults.map((item) => item.summary).join(" "),
          evidenceIds: checkResults.map((item) => item.evidenceId),
          checkIds: checkResults.map((item) => item.checkId),
        });
        continue;
      }

      if (planCriterion.method === VERIFICATION_METHODS.PROJECT_TESTS) {
        const projectTests = getVerificationMethod(VERIFICATION_METHODS.PROJECT_TESTS);
        const checkResults = [];
        for (const check of planCriterion.checks) {
          let methodResult;
          try {
            methodResult = await projectTests.execute({
              projectRoot: resolve(cwd),
              requirement,
              criterionIndex: planCriterion.index,
              criterionText,
              planRequirement,
              planCriterion,
              check,
              plan,
              authorizeTest,
              now,
              env,
              platform,
              maxOutputBytes,
            });
          } catch (error) {
            methodResult = {
              outcome: "inconclusive",
              kind: "project-test-inconclusive",
              summary:
                "The project test could not run because of an unexpected error. The criterion needs review.",
              data: {
                requirementId: requirement.id,
                criterionIndex: planCriterion.index,
                checkId: check.id,
                result: "execution-error",
                error: { code: error?.code ?? "TEST_ERROR" },
                coverage: {
                  complete: false,
                  result: "runner-error",
                  message: "An unexpected error stopped the project test.",
                },
              },
            };
          }
          const stored = await evidenceStore.add({
            kind: methodResult.kind,
            method: planCriterion.method,
            requirementIds: [requirement.id],
            checkIds: [check.id],
            criterionIndex: planCriterion.index,
            summary: methodResult.summary,
            data: methodResult.data,
          });
          checkResults.push({
            checkId: check.id,
            outcome: methodResult.outcome,
            summary: methodResult.summary,
            evidenceId: stored.item.id,
          });
        }
        const criterionOutcome = combineCheckOutcomes(checkResults);
        criteriaResults.push({
          index: planCriterion.index,
          criterion: criterionText,
          method: planCriterion.method,
          outcome: criterionOutcome,
          summary: checkResults.map((item) => item.summary).join(" "),
          evidenceIds: checkResults.map((item) => item.evidenceId),
          checkIds: checkResults.map((item) => item.checkId),
        });
        continue;
      }

      const fileInspection = getVerificationMethod(VERIFICATION_METHODS.FILE_INSPECTION);
      const checkResults = [];
      for (const check of planCriterion.checks) {
        let methodResult;
        try {
          methodResult = await fileInspection.execute({
            projectRoot: resolve(cwd),
            requirementId: requirement.id,
            criterionIndex: planCriterion.index,
            check,
          });
        } catch (error) {
          methodResult = {
            outcome: "inconclusive",
            kind: "check-error",
            summary: "The check could not run because of an unexpected error.",
            data: {
              requirementId: requirement.id,
              criterionIndex: planCriterion.index,
              checkId: check.id,
              error: { code: error?.code ?? "CHECK_ERROR" },
            },
          };
        }
        const stored = await evidenceStore.add({
          kind: methodResult.kind,
          method: planCriterion.method,
          requirementIds: [requirement.id],
          checkIds: [check.id],
          criterionIndex: planCriterion.index,
          summary: methodResult.summary,
          data: methodResult.data,
        });
        checkResults.push({
          checkId: check.id,
          outcome: methodResult.outcome,
          summary: methodResult.summary,
          evidenceId: stored.item.id,
        });
      }
      const criterionOutcome = combineCheckOutcomes(checkResults);
      criteriaResults.push({
        index: planCriterion.index,
        criterion: criterionText,
        method: planCriterion.method,
        outcome: criterionOutcome,
        summary: checkResults.map((item) => item.summary).join(" "),
        evidenceIds: checkResults.map((item) => item.evidenceId),
        checkIds: checkResults.map((item) => item.checkId),
      });
    }

      requirementEvaluations.push({
        requirement,
        planRequirement,
        criteriaResults,
      });
    }
  } finally {
    if (serverHandle) {
      try {
        await serverHandle.stop();
      } catch (error) {
        serverRecord = serverHandle.record ?? serverRecord;
        if (serverRecord) {
          serverRecord.stop = {
            ...(serverRecord.stop ?? {}),
            attempted: true,
            completed: false,
            error: error?.message ?? "The development server stop command failed.",
          };
        }
      }
      serverRecord = serverHandle.record ?? serverRecord;
      const stop = serverRecord?.stop ?? {};
      if (stop.completed !== true) {
        cleanupProblem =
          "The development server process tree could not be confirmed stopped, so this criterion needs review.";
        serverResult = "cleanup-failed";
        serverError = {
          code: "SERVER_CLEANUP_FAILED",
          message:
            stop.error ??
            "Veriqo could not confirm that the development server process tree stopped.",
        };
        if (serverRecord) {
          serverRecord.status = "stop-failed";
          serverRecord.error = serverRecord.error ?? { ...serverError };
          if (serverRecord.stop) serverRecord.stop.error = stop.error ?? serverError.message;
        }
      } else if (serverRecord?.exitedBeforeStop === true) {
        cleanupProblem =
          "The development server exited before Veriqo stopped it, so this criterion needs review.";
        serverResult = "exited-unexpectedly";
        serverError = {
          code: "SERVER_EXITED_UNEXPECTEDLY",
          message:
            "The development server exited after it became ready and before Veriqo stopped it.",
        };
        if (serverRecord) {
          serverRecord.status = "exited-unexpectedly";
          serverRecord.error = serverRecord.error ?? { ...serverError };
        }
      } else {
        serverResult = "ready";
      }
      serverInfo = {
        ...(serverInfo ?? { mode: "managed" }),
        result: serverResult === "ready" ? "ready" : `server-${serverResult}`,
      };
    }
  }

  if (usesManagedServer && serverRecord) {
    const result = serverResult ?? "unknown";
    let serverSummary = buildDevelopmentServerSummary(result, serverRecord);
    if (
      result !== "ready" &&
      ![
        "permission-denied",
        "not-configured",
        "command-invalid",
        "executable-not-found",
        "port-in-use",
      ].includes(result) &&
      serverRecord.stop?.attempted === true &&
      serverRecord.stop?.completed === false
    ) {
      serverSummary += " Cleanup did not complete.";
    }
    await evidenceStore.add({
      kind: "development-server",
      method: VERIFICATION_METHODS.BROWSER,
      requirementIds: [
        ...new Set(affectedBrowserChecks.map((entry) => entry.requirementId)),
      ],
      checkIds: affectedBrowserChecks.map((entry) => entry.checkId),
      criterionIndex: null,
      summary: serverSummary,
      data: {
        ...serverRecord,
        permission: { ...serverPermission },
        result,
        error: serverRecord.error ?? serverError ?? null,
        browserChecks: affectedBrowserChecks.map((entry) => ({ ...entry })),
      },
    });
  }

  if (cleanupProblem) {
    for (const evaluation of requirementEvaluations) {
      for (const criterionResult of evaluation.criteriaResults) {
        if (
          criterionResult.method === VERIFICATION_METHODS.BROWSER &&
          criterionResult.outcome === "pass"
        ) {
          criterionResult.outcome = "inconclusive";
          criterionResult.summary = `${criterionResult.summary} ${cleanupProblem}`.trim();
        }
      }
    }
  }

  let workspaceAfter = null;
  let workspaceAfterError = null;
  try {
    workspaceAfter = await collectWorkspaceState({ cwd: rootDirectory });
  } catch (error) {
    workspaceAfterError = error?.message ?? "The workspace state could not be collected.";
  }
  const workspaceStable =
    workspaceBefore && workspaceAfter
      ? workspaceStatesEqualAndComplete(workspaceBefore, workspaceAfter)
      : false;
  const completedAt = toIso(now);
  const context = {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    runId,
    taskId: run.taskId,
    createdAt: completedAt,
    workspace: {
      algorithm: workspaceBefore?.algorithm ?? WORKSPACE_FINGERPRINT_ALGORITHM,
      limits: workspaceBefore?.limits ?? WORKSPACE_SNAPSHOT_LIMITS,
      before: workspaceBefore,
      after: workspaceAfter,
      stable: workspaceStable,
      changedDuringRun: !workspaceStable,
      ...(workspaceBeforeError ? { beforeError: workspaceBeforeError } : {}),
      ...(workspaceAfterError ? { afterError: workspaceAfterError } : {}),
    },
    gitChanges,
  };
  const safeContext = redactDeep(context);
  const contextText = serializeJson(safeContext);
  await writeTextExclusive(cwd, runContextPath(cwd, runId), contextText);
  const contextHash = computeRequirementSetHash(contextText);

  const verdicts = requirementEvaluations.map(({ requirement, planRequirement, criteriaResults }) =>
    evaluateRequirement({
      requirement,
      planRequirement,
      criteriaResults,
      requirementSet: snapshot,
    }),
  );

  const evidenceIndex = await evidenceStore.writeIndex();
  const evidenceIndexHash = computeRequirementSetHash(serializeJson(evidenceIndex));
  const evidenceBundle = { ...evidenceStore.bundle(), index: evidenceIndex };
  const overallResult = overallResultFromVerdicts(verdicts);
  const summary = summarizeVerdicts(verdicts);
  const verdictsDocument = {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    runId,
    taskId: run.taskId,
    requirementSet: {
      taskId: run.taskId,
      version: snapshot.version,
      contentHash: run.requirementSet.contentHash,
      approvedAt: snapshot.approvedAt,
    },
    planHash,
    generatedAt: completedAt,
    overallResult,
    summary,
    verdicts,
  };
  await writeJsonExclusive(cwd, runVerdictsPath(cwd, runId), verdictsDocument);

  let coverage = null;
  const completedRunView = { ...run, status: VERIFICATION_RUN_STATUS.COMPLETED };
  try {
    const proposalResult = await readProposalDocument({
      cwd,
      runId,
      run: completedRunView,
      snapshot,
      plan,
      persist: false,
      now: () => new Date(completedAt),
    });
    coverage = computeCoverage({
      run: completedRunView,
      plan,
      snapshot,
      proposalDocument: proposalResult.doc,
      generatedAt: completedAt,
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    coverage = computeCoverage({
      run: completedRunView,
      plan,
      snapshot,
      proposalDocument: null,
      proposalError: error?.message ?? "Proposal data could not be read.",
      generatedAt: completedAt,
    });
  }
  const reportPaths = {
    json: runReportPath(cwd, runId, "json"),
    markdown: runReportPath(cwd, runId, "md"),
  };
  await ensureSafeDirectory(cwd, reportsDirectory(cwd));
  const { report, markdown } = buildVerificationReport({
    run,
    snapshot,
    plan,
    verdictsDocument,
    evidenceBundle,
    planHash,
    context: safeContext,
    contextHash,
    coverage,
    generatedAt: completedAt,
  });
  await writeTextExclusive(cwd, reportPaths.json, serializeJson(report));
  await writeTextExclusive(cwd, reportPaths.markdown, `${markdown}\n`);

  const completedRun = {
    ...run,
    updatedAt: completedAt,
    completedAt,
    status: VERIFICATION_RUN_STATUS.COMPLETED,
    planHash,
    contextFile: RUN_CONTEXT_FILE,
    contextHash,
    evidenceIndexHash,
    verdictsFile: RUN_VERDICTS_FILE,
    evidenceIndexFile: `.agent-qa/evidence/${runId}/index.json`,
    reports: {
      json: `.agent-qa/reports/${runId}.json`,
      markdown: `.agent-qa/reports/${runId}.md`,
    },
    overallResult,
    summary,
  };
  await writeFileAtomic(cwd, runFilePath(cwd, runId), serializeJson(completedRun));

  return {
    run: completedRun,
    verdicts: verdictsDocument,
    evidenceIndex,
    report,
    markdown,
    reportPaths,
    context: safeContext,
    runDirectory: runDirectory(cwd, runId),
  };
}
