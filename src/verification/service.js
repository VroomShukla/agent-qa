import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readProjectConfig } from "../config.js";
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
import { getVerificationMethod } from "./methods/index.js";
import { buildPlan, validatePlan } from "./planner.js";
import { buildVerificationReport } from "./report.js";
import {
  RUN_PLAN_FILE,
  RUN_SNAPSHOT_FILE,
  RUN_VERDICTS_FILE,
  createRunDirectory,
  loadApprovedRequirementSnapshot,
  newRunId,
  readRunPlan,
  readVerificationRun,
  reportsDirectory,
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

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function requireInitialized(cwd) {
  const config = await readProjectConfig(cwd);
  if (!config) {
    throw new VerificationError(
      "Agent QA is not initialized in this project. Run 'agent-qa init' first.",
      "NOT_INITIALIZED",
    );
  }
  return config;
}

export async function createVerificationPlan({
  cwd,
  taskId,
  config = null,
  now = () => new Date(),
}) {
  const projectConfig = config ?? (await requireInitialized(cwd));
  if (!projectConfig) {
    throw new VerificationError(
      "Agent QA is not initialized in this project. Run 'agent-qa init' first.",
      "NOT_INITIALIZED",
    );
  }
  const snapshot = await loadApprovedRequirementSnapshot({ cwd, taskId });
  const runId = newRunId();
  const createdAt = toIso(now);
  const plan = buildPlan({
    runId,
    taskId,
    set: snapshot.set,
    contentHash: snapshot.contentHash,
    generatedAt: createdAt,
  });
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
    await writeTextExclusive(runSnapshotPath(cwd, runId), snapshot.rawText);
    await writeJsonExclusive(runPlanPath(cwd, runId), plan);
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
      planFile: RUN_PLAN_FILE,
      planHash: null,
      verdictsFile: null,
      evidenceIndexFile: null,
      reports: null,
      overallResult: null,
      summary: null,
    };
    await writeJsonExclusive(runFilePath(cwd, runId), run);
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
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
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
      `The approved requirement set changed after this plan was created. Create a new verification plan with 'agent-qa verify plan ${run.taskId}'.`,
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

export async function executeVerificationRun({
  cwd,
  runId,
  now = () => new Date(),
}) {
  await requireInitialized(cwd);
  const run = await readVerificationRun(cwd, runId);
  if (run.status === VERIFICATION_RUN_STATUS.COMPLETED) {
    throw new VerificationError(
      `Verification run ${runId} is already completed. It was not run again. No evidence, verdicts, reports, or timestamps were changed. Create a new plan with 'agent-qa verify plan ${run.taskId}'.`,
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
    evidenceDirectory(cwd, runId),
    runEvidenceIndexPath(cwd, runId),
    runVerdictsPath(cwd, runId),
    runReportPath(cwd, runId, "json"),
    runReportPath(cwd, runId, "md"),
  ];
  for (const path of priorOutputs) {
    if (await pathExists(path)) {
      throw new VerificationError(
        `Verification run ${runId} already has verification outputs. It was not run again. No evidence, verdicts, reports, or timestamps were changed. Create a new plan with 'agent-qa verify plan ${run.taskId}'.`,
        "RUN_ALREADY_COMPLETED",
      );
    }
  }

  let snapshotText;
  try {
    snapshotText = await readFile(runSnapshotPath(cwd, runId), "utf8");
  } catch (error) {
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

  const evidenceStore = await createEvidenceStore({ cwd, runId, now });
  const verdicts = [];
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

    verdicts.push(evaluateRequirement({ requirement, planRequirement, criteriaResults }));
  }

  const evidenceIndex = await evidenceStore.writeIndex();
  const evidenceBundle = { ...evidenceStore.bundle(), index: evidenceIndex };
  const completedAt = toIso(now);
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
  await writeJsonExclusive(runVerdictsPath(cwd, runId), verdictsDocument);

  const reportPaths = {
    json: runReportPath(cwd, runId, "json"),
    markdown: runReportPath(cwd, runId, "md"),
  };
  await mkdir(reportsDirectory(cwd), { recursive: true });
  const { report, markdown } = buildVerificationReport({
    run,
    snapshot,
    plan,
    verdictsDocument,
    evidenceBundle,
    planHash,
    generatedAt: completedAt,
  });
  await writeTextExclusive(reportPaths.json, serializeJson(report));
  await writeTextExclusive(reportPaths.markdown, `${markdown}\n`);

  const completedRun = {
    ...run,
    updatedAt: completedAt,
    completedAt,
    status: VERIFICATION_RUN_STATUS.COMPLETED,
    planHash,
    verdictsFile: RUN_VERDICTS_FILE,
    evidenceIndexFile: `.agent-qa/evidence/${runId}/index.json`,
    reports: {
      json: `.agent-qa/reports/${runId}.json`,
      markdown: `.agent-qa/reports/${runId}.md`,
    },
    overallResult,
    summary,
  };
  await writeFile(runFilePath(cwd, runId), serializeJson(completedRun), "utf8");

  return {
    run: completedRun,
    verdicts: verdictsDocument,
    evidenceIndex,
    report,
    markdown,
    reportPaths,
    runDirectory: runDirectory(cwd, runId),
  };
}
