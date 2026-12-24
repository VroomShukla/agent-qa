import { RequirementsError } from "../requirements/errors.js";
import {
  isStorageSafetyError,
  readStorageFile,
} from "../storage/safe-storage.js";
import { buildRequirementScopeItems } from "../requirements/scope.js";
import {
  computeRequirementSetHash,
  getLatestApprovedRequirementSet,
  readRequirementSetVersion,
  verifyRequirementApproval,
} from "../requirements/store.js";
import { validateRequirementSet } from "../requirements/validate.js";
import { readTask } from "../tasks/store.js";
import {
  VERIFICATION_METHODS,
  VERIFICATION_RUN_STATUS,
  VERIFICATION_SCHEMA_VERSION,
  VERDICTS,
} from "./constants.js";
import { VerificationError } from "./errors.js";
import { verifyEvidenceIntegrity } from "./evidence.js";
import { validatePlan } from "./planner.js";
import { redactDeep } from "./redact.js";
import {
  RUN_CONTEXT_FILE,
  listStoredRuns,
  readRunPlan,
  readRunVerdicts,
  runContextPath,
  runEvidenceIndexPath,
  runSnapshotPath,
} from "./store.js";
import { overallResultFromVerdicts, summarizeVerdicts } from "./verdicts.js";
import {
  WORKSPACE_FINGERPRINT_ALGORITHM,
  collectWorkspaceState,
  workspaceStatesEqualAndComplete,
  workspaceStatesMatch,
} from "./workspace/snapshot.js";

const RESULT = Object.freeze({
  COMPLETE: "COMPLETE",
  INCOMPLETE: "INCOMPLETE",
  NEEDS_REVIEW: "NEEDS REVIEW",
  NOT_TESTED: "NOT TESTED",
});

const PASS_EVIDENCE_RESULTS = Object.freeze({
  [VERIFICATION_METHODS.FILE_INSPECTION]: new Set(["exists", "found"]),
  [VERIFICATION_METHODS.PROJECT_TESTS]: new Set(["all-tests-passed"]),
  [VERIFICATION_METHODS.BROWSER]: new Set(["all-assertions-passed"]),
});

const WORKSPACE_STATUS_PRIORITY = Object.freeze([
  "missing",
  "invalid",
  "incomplete",
  "unstable",
  "unavailable",
  "stale",
  "current",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function errorSummary(error) {
  if (typeof error?.code === "string" && error.code) return `${error.code}`;
  return error?.message ? String(error.message).slice(0, 240) : "unknown error";
}

function summarizeState(state) {
  if (!isPlainObject(state)) return null;
  return {
    algorithm: state.algorithm ?? null,
    complete: state.complete === true,
    fingerprint: state.fingerprint ?? null,
    files: Number.isInteger(state.files) ? state.files : null,
    bytesHashed: Number.isInteger(state.bytesHashed) ? state.bytesHashed : null,
    limits: state.limits ?? null,
    excluded: state.excluded ?? null,
    incompleteReasons: Array.isArray(state.incompleteReasons) ? [...state.incompleteReasons] : [],
  };
}

function buildSourcePrompts(task) {
  const prompts = [];
  const original = task?.originalPrompt;
  if (isPlainObject(original)) {
    prompts.push({
      type: "original-prompt",
      followUpIndex: null,
      promptId: typeof original.id === "string" ? original.id : null,
      agentPromptId: typeof original.promptId === "string" ? original.promptId : null,
      timestamp: typeof original.timestamp === "string" ? original.timestamp : null,
      text: typeof original.text === "string" ? original.text : "",
    });
  }
  const followUps = Array.isArray(task?.followUps) ? task.followUps : [];
  followUps.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    prompts.push({
      type: "follow-up",
      followUpIndex: index + 1,
      promptId: typeof item.id === "string" ? item.id : null,
      agentPromptId: typeof item.promptId === "string" ? item.promptId : null,
      timestamp: typeof item.timestamp === "string" ? item.timestamp : null,
      text: typeof item.text === "string" ? item.text : "",
    });
  });
  return prompts;
}

function timeValue(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortRunsLatestFirst(runs) {
  return [...runs].sort(
    (left, right) =>
      timeValue(right.completedAt ?? right.createdAt) -
        timeValue(left.completedAt ?? left.createdAt) ||
      timeValue(right.createdAt) - timeValue(left.createdAt) ||
      String(left.id ?? "").localeCompare(String(right.id ?? "")),
  );
}

function buildRequirementTrace(snapshot, verdictsDocument) {
  const requirements = Array.isArray(snapshot?.requirements) ? snapshot.requirements : [];
  const verdictList = Array.isArray(verdictsDocument?.verdicts)
    ? verdictsDocument.verdicts
    : [];
  const verdictById = new Map(
    verdictList
      .filter((entry) => isPlainObject(entry) && typeof entry.requirementId === "string")
      .map((entry) => [entry.requirementId, entry]),
  );
  return requirements.map((requirement) => {
    const verdict = verdictById.get(requirement.id) ?? null;
    const criteria = Array.isArray(verdict?.criteria)
      ? verdict.criteria.map((criterion) => ({
          index: criterion.index,
          criterion: criterion.criterion,
          method: criterion.method ?? null,
          outcome: criterion.outcome ?? "unknown",
          summary: criterion.summary ?? null,
          evidenceIds: Array.isArray(criterion.evidenceIds)
            ? [...criterion.evidenceIds]
            : [],
        }))
      : requirement.acceptanceCriteria.map((criterion, index) => ({
          index,
          criterion,
          method: null,
          outcome: "unknown",
          summary: null,
          evidenceIds: [],
        }));
    return {
      requirementId: requirement.id,
      description: requirement.description,
      classification: requirement.classification ?? null,
      priority: requirement.priority ?? null,
      source: requirement.source ?? null,
      verdict: verdict?.verdict ?? null,
      method: verdict?.method ?? null,
      explanation: verdict?.explanation ?? null,
      evidenceIds: Array.isArray(verdict?.evidenceIds) ? [...verdict.evidenceIds] : [],
      criteria,
    };
  });
}

function validateVerdictsAgainstContext({
  verdictsDocument,
  snapshot,
  plan,
  integrity,
  issues,
}) {
  if (!isPlainObject(verdictsDocument)) return;
  const verdictList = verdictsDocument.verdicts;
  if (!Array.isArray(verdictList)) {
    issues.push("Verdicts document does not contain a verdicts array.");
    return;
  }
  if (
    verdictsDocument.overallResult &&
    !Object.values(VERDICTS).includes(verdictsDocument.overallResult)
  ) {
    issues.push("Verdicts document has an unknown overall result.");
  }
  const computedSummary = summarizeVerdicts(verdictList);
  if (JSON.stringify(computedSummary) !== JSON.stringify(verdictsDocument.summary)) {
    issues.push("Verdict summary does not match the requirement verdicts.");
  }
  if (overallResultFromVerdicts(verdictList) !== verdictsDocument.overallResult) {
    issues.push("Overall result does not match the requirement verdicts.");
  }
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.requirements)) return;

  const snapshotById = new Map(snapshot.requirements.map((requirement) => [requirement.id, requirement]));
  const planById = new Map(
    (Array.isArray(plan?.requirements) ? plan.requirements : [])
      .filter((entry) => isPlainObject(entry))
      .map((entry) => [entry.requirementId, entry]),
  );
  const evidenceIndexById = new Map(
    (Array.isArray(integrity?.index?.items) ? integrity.index.items : [])
      .filter((item) => isPlainObject(item) && typeof item.id === "string")
      .map((item) => [item.id, item]),
  );
  const seen = new Set();
  for (const verdict of verdictList) {
    if (!isPlainObject(verdict) || typeof verdict.requirementId !== "string") {
      issues.push("Verdict entry is missing a requirement ID.");
      continue;
    }
    if (seen.has(verdict.requirementId)) {
      issues.push(`Verdict for ${verdict.requirementId} is duplicated.`);
      continue;
    }
    seen.add(verdict.requirementId);
    const requirement = snapshotById.get(verdict.requirementId);
    if (!requirement) {
      issues.push(`Verdict references requirement ${verdict.requirementId} that is not in the approved snapshot.`);
      continue;
    }
    if (verdict.description !== requirement.description) {
      issues.push(`Verdict description for ${requirement.id} does not match the approved requirement.`);
    }
    if (!Object.values(VERDICTS).includes(verdict.verdict)) {
      issues.push(`Verdict for ${requirement.id} has an unknown result.`);
    }
    if (!Array.isArray(verdict.criteria) || verdict.criteria.length !== requirement.acceptanceCriteria.length) {
      issues.push(`Verdict criteria for ${requirement.id} do not match the approved criteria.`);
    } else {
      const planRequirement = planById.get(requirement.id);
      verdict.criteria.forEach((criterion, index) => {
        if (!isPlainObject(criterion)) {
          issues.push(`Criterion ${index + 1} for ${requirement.id} is invalid.`);
          return;
        }
        if (criterion.index !== index) {
          issues.push(`Criterion index for ${requirement.id} is out of order.`);
        }
        if (criterion.criterion !== requirement.acceptanceCriteria[index]) {
          issues.push(`Criterion ${index + 1} text for ${requirement.id} does not match the approved criterion.`);
        }
        const planCriterion = Array.isArray(planRequirement?.criteria)
          ? planRequirement.criteria[index]
          : null;
        if (planCriterion && criterion.method !== planCriterion.method) {
          issues.push(`Criterion ${index + 1} method for ${requirement.id} does not match the verified plan.`);
        }
        if (!Array.isArray(criterion.evidenceIds) || criterion.evidenceIds.length === 0) {
          issues.push(`Criterion ${index + 1} for ${requirement.id} has no evidence reference.`);
          return;
        }
        for (const evidenceId of criterion.evidenceIds) {
          if (typeof evidenceId !== "string" || !evidenceIndexById.has(evidenceId)) {
            issues.push(`Criterion ${index + 1} for ${requirement.id} references missing evidence ${String(evidenceId)}.`);
            continue;
          }
          const payload = integrity?.payloads?.[evidenceId];
          if (!payload) continue;
          if (
            Array.isArray(payload.requirementIds) &&
            !payload.requirementIds.includes(requirement.id)
          ) {
            issues.push(`Evidence ${evidenceId} does not belong to requirement ${requirement.id}.`);
          }
          if (criterion.outcome === "pass") {
            const allowed = PASS_EVIDENCE_RESULTS[criterion.method];
            if (allowed) {
              const result = payload.data?.result;
              if (!allowed.has(result)) {
                issues.push(
                  `Evidence ${evidenceId} does not support the passing outcome for ${requirement.id} criterion ${index + 1}.`,
                );
              }
            }
          }
        }
      });
    }
    if (verdict.verdict === VERDICTS.PASS) {
      const materialScope = buildRequirementScopeItems(snapshot, requirement).filter(
        (item) => item.material,
      );
      if (materialScope.length > 0) {
        issues.push(`Requirement ${requirement.id} has unresolved material scope questions but is marked PASS.`);
      }
    }
    if (Array.isArray(verdict.evidenceIds)) {
      for (const evidenceId of verdict.evidenceIds) {
        if (typeof evidenceId !== "string" || !evidenceIndexById.has(evidenceId)) {
          issues.push(`Verdict for ${requirement.id} references missing evidence ${String(evidenceId)}.`);
        }
      }
    } else {
      issues.push(`Verdict for ${requirement.id} has no evidence reference list.`);
    }
  }
  for (const requirement of snapshot.requirements) {
    if (!seen.has(requirement.id)) {
      issues.push(`Requirement ${requirement.id} has no verdict in the latest completed run.`);
    }
  }
}

function buildResult({
  task,
  taskId,
  result,
  reasons,
  explanation,
  latestRun,
  latestApprovedInfo,
  integrity,
  contextHashValid,
  workspaceFreshness,
  context,
  snapshot,
  verdictsDocument,
  assessedAt,
}) {
  const trace = {
    sourcePrompts: buildSourcePrompts(task),
    requirements: buildRequirementTrace(snapshot, verdictsDocument),
    gitChanges: context?.gitChanges ?? null,
  };
  return redactDeep({
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    result,
    taskId,
    assessedAt,
    explanation,
    reasons,
    task: {
      id: task.id,
      agent: task.agent ?? null,
      agentName: task.agentName ?? null,
      status: task.status ?? null,
      project: task.project ?? null,
    },
    latestCompletedRun: latestRun
      ? {
          id: latestRun.id,
          status: latestRun.status,
          createdAt: latestRun.createdAt ?? null,
          completedAt: latestRun.completedAt ?? null,
          overallResult: latestRun.overallResult ?? null,
          requirementSet: latestRun.requirementSet ?? null,
          planHash: latestRun.planHash ?? null,
          contextFile: latestRun.contextFile ?? null,
          contextHash: latestRun.contextHash ?? null,
        }
      : null,
    latestApprovedRequirementSet: latestApprovedInfo,
    evidence: {
      valid: integrity?.valid === true,
      errors: Array.isArray(integrity?.errors) ? integrity.errors : [],
      items: Array.isArray(integrity?.index?.items) ? integrity.index.items.length : 0,
      contextHashValid: contextHashValid === true,
    },
    workspaceFreshness,
    trace,
  });
}

export async function evaluateTaskCompletion({
  cwd,
  taskId,
  now = () => new Date(),
} = {}) {
  const task = await readTask(cwd, taskId);
  if (!task) {
    throw new VerificationError(`Task not found: ${taskId}`, "TASK_NOT_FOUND");
  }
  const assessedAt = toIso(now);
  const issues = [];
  const addIssue = (message) => {
    const text = String(message ?? "").trim();
    if (text && !issues.includes(text)) issues.push(text);
  };

  const stored = await listStoredRuns(cwd);
  const completedRuns = sortRunsLatestFirst(
    stored.runs.filter(
      (run) =>
        run.taskId === taskId && run.status === VERIFICATION_RUN_STATUS.COMPLETED,
    ),
  );
  const latestRun = completedRuns[0] ?? null;

  if (stored.unreadableRunIds.length > 0) {
    addIssue(
      "One or more verification run files could not be read, so the latest completed run cannot be determined.",
    );
  }

  if (!latestRun) {
    const hasUnreadable = stored.unreadableRunIds.length > 0;
    const result = hasUnreadable ? RESULT.NEEDS_REVIEW : RESULT.NOT_TESTED;
    const reasons = hasUnreadable
      ? [...issues]
      : ["No completed verification run exists for this task."];
    const explanation = hasUnreadable
      ? "Task completion needs review because verification run records could not be read."
      : "The task is not tested because no completed verification run exists for it.";
    return buildResult({
      task,
      taskId,
      result,
      reasons,
      explanation,
      latestRun: null,
      latestApprovedInfo: null,
      integrity: null,
      contextHashValid: false,
      workspaceFreshness: {
        status: "missing",
        matches: null,
        before: null,
        after: null,
        current: null,
        stable: false,
        changedDuringRun: null,
      },
      context: null,
      snapshot: null,
      verdictsDocument: null,
      assessedAt,
    });
  }

  const runId = latestRun.id;
  const runRequirementSet = isPlainObject(latestRun.requirementSet)
    ? latestRun.requirementSet
    : null;
  if (!runRequirementSet) {
    addIssue("The latest completed run has no requirement set record.");
  }

  let snapshot = null;
  let snapshotText = null;
  try {
    snapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, runId), {
      encoding: "utf8",
    });
    if (
      runRequirementSet &&
      computeRequirementSetHash(snapshotText) !== runRequirementSet.contentHash
    ) {
      addIssue("Requirement snapshot hash does not match the run record.");
    }
    try {
      snapshot = JSON.parse(snapshotText);
      const validation = validateRequirementSet(snapshot, { task });
      if (!validation.valid) {
        addIssue(
          `Requirement snapshot is not valid: ${validation.errors
            .slice(0, 3)
            .join(" ")}`,
        );
        snapshot = null;
      } else if (
        runRequirementSet &&
        (snapshot.version !== runRequirementSet.version ||
          snapshot.taskId !== runRequirementSet.taskId ||
          snapshot.taskId !== taskId)
      ) {
        addIssue("Requirement snapshot does not match the requirement set recorded by the run.");
        snapshot = null;
      }
    } catch {
      addIssue("Requirement snapshot is not valid JSON.");
    }
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    addIssue(`Requirement snapshot could not be read (${errorSummary(error)}).`);
  }

  let latestApprovedInfo = null;
  try {
    const latestApproved = await getLatestApprovedRequirementSet(cwd, taskId);
    if (!latestApproved) {
      addIssue("No approved requirement set exists for this task.");
    } else {
      latestApprovedInfo = {
        version: latestApproved.version,
        approvedAt: latestApproved.approvedAt ?? null,
        contentHash: null,
      };
      const loaded = await readRequirementSetVersion(cwd, taskId, latestApproved.version);
      if (!loaded) {
        addIssue(`Approved requirement set v${latestApproved.version} could not be read.`);
      } else {
        const validation = validateRequirementSet(loaded.set, { task });
        if (!validation.valid) {
          addIssue(
            `Latest approved requirement set is not valid: ${validation.errors
              .slice(0, 3)
              .join(" ")}`,
          );
        }
        const approval = await verifyRequirementApproval(cwd, taskId, latestApproved.version, {
          text: loaded.text,
          set: loaded.set,
        });
        if (!approval.ok) {
          addIssue(approval.message);
        } else {
          latestApprovedInfo.contentHash = approval.actualHash;
          latestApprovedInfo.approvedAt = loaded.set.approvedAt ?? latestApprovedInfo.approvedAt;
          if (runRequirementSet && latestApproved.version !== runRequirementSet.version) {
            addIssue(
              `The latest approved requirement set is version ${latestApproved.version}, but the latest completed run used version ${runRequirementSet.version}. Create a new verification plan and run.`,
            );
          } else if (
            runRequirementSet &&
            approval.actualHash !== runRequirementSet.contentHash
          ) {
            addIssue(
              "The latest approved requirement set differs from the requirement set used by the latest completed run. Create a new verification plan and run.",
            );
          }
        }
      }
    }
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    addIssue(
      error instanceof RequirementsError
        ? error.message
        : `Approved requirements could not be read (${errorSummary(error)}).`,
    );
  }

  if (runRequirementSet) {
    try {
      const current = await readRequirementSetVersion(cwd, taskId, runRequirementSet.version);
      if (!current) {
        addIssue(`Approved requirement set v${runRequirementSet.version} used by the run is missing.`);
      } else {
        const validation = validateRequirementSet(current.set, { task });
        if (!validation.valid) {
          addIssue(
            `Requirement set v${runRequirementSet.version} used by the run is not valid anymore.`,
          );
        }
        const approval = await verifyRequirementApproval(cwd, taskId, runRequirementSet.version, {
          text: current.text,
          set: current.set,
        });
        if (!approval.ok) {
          addIssue(approval.message);
        } else if (approval.actualHash !== runRequirementSet.contentHash) {
          addIssue(
            "The approved requirement set used by the run changed after the run was planned. Create a new verification plan and run.",
          );
        } else if (
          typeof snapshotText === "string" &&
          current.text !== snapshotText
        ) {
          addIssue("Requirement snapshot differs from the approved requirement set used by the run.");
        }
      }
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
      addIssue(
        error instanceof RequirementsError
          ? error.message
          : `Requirement set used by the run could not be read (${errorSummary(error)}).`,
      );
    }
  }

  let plan = null;
  try {
    const planResult = await readRunPlan(cwd, runId);
    plan = planResult.data;
    if (latestRun.planHash && computeRequirementSetHash(planResult.text) !== latestRun.planHash) {
      addIssue("Plan file hash does not match the run record.");
    }
    if (snapshot && runRequirementSet) {
      const validation = validatePlan(plan, {
        runId,
        taskId,
        snapshot,
        contentHash: runRequirementSet.contentHash,
      });
      if (!validation.valid) {
        addIssue(
          `Plan validation failed: ${validation.errors.slice(0, 3).join(" ")}`,
        );
      }
    }
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    addIssue(`Plan file could not be read (${errorSummary(error)}).`);
  }

  let verdictsDocument = null;
  try {
    const verdictResult = await readRunVerdicts(cwd, runId);
    verdictsDocument = verdictResult.data;
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    addIssue(`Verdicts could not be read (${errorSummary(error)}).`);
  }

  if (isPlainObject(verdictsDocument)) {
    if (verdictsDocument.runId !== runId) {
      addIssue("Verdicts document run ID does not match the latest completed run.");
    }
    if (verdictsDocument.taskId !== taskId) {
      addIssue("Verdicts document task ID does not match the task.");
    }
    if (latestRun.planHash && verdictsDocument.planHash !== latestRun.planHash) {
      addIssue("Verdicts document plan hash does not match the run record.");
    }
    if (
      typeof latestRun.overallResult === "string" &&
      verdictsDocument.overallResult !== latestRun.overallResult
    ) {
      addIssue("Verdicts overall result does not match the run record.");
    }
    if (
      isPlainObject(latestRun.summary) &&
      JSON.stringify(verdictsDocument.summary) !== JSON.stringify(latestRun.summary)
    ) {
      addIssue("Verdicts summary does not match the run record.");
    }
    if (isPlainObject(verdictsDocument.requirementSet) && runRequirementSet) {
      if (
        verdictsDocument.requirementSet.taskId !== taskId ||
        verdictsDocument.requirementSet.version !== runRequirementSet.version ||
        verdictsDocument.requirementSet.contentHash !== runRequirementSet.contentHash
      ) {
        addIssue("Verdicts requirement set does not match the run record.");
      }
    } else {
      addIssue("Verdicts document has no valid requirement set record.");
    }
  }

  let integrity = null;
  try {
    integrity = await verifyEvidenceIntegrity(cwd, runId);
    if (!integrity.valid) {
      addIssue(
        `Evidence integrity check failed: ${integrity.errors.slice(0, 5).join(" ")}`,
      );
    }
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    addIssue(`Evidence integrity check could not run (${errorSummary(error)}).`);
  }

  validateVerdictsAgainstContext({
    verdictsDocument,
    snapshot,
    plan,
    integrity,
    issues,
  });

  let context = null;
  let contextHashValid = false;
  const workspaceFreshness = {
    status: "unknown",
    matches: null,
    before: null,
    after: null,
    current: null,
    stable: false,
    changedDuringRun: null,
  };
  const noteWorkspaceStatus = (status) => {
    const currentIndex = WORKSPACE_STATUS_PRIORITY.indexOf(workspaceFreshness.status);
    const nextIndex = WORKSPACE_STATUS_PRIORITY.indexOf(status);
    if (nextIndex >= 0 && (currentIndex < 0 || nextIndex < currentIndex)) {
      workspaceFreshness.status = status;
    }
  };

  const hasContextRecord =
    latestRun.contextFile === RUN_CONTEXT_FILE &&
    typeof latestRun.contextHash === "string" &&
    /^[a-f0-9]{64}$/.test(latestRun.contextHash);
  if (!hasContextRecord) {
    addIssue(
      "This completed run has no workspace fingerprint, so its evidence cannot be confirmed as current. Create a new verification plan and run.",
    );
    noteWorkspaceStatus("missing");
  } else {
    let contextText;
    try {
      contextText = await readStorageFile(cwd, runContextPath(cwd, runId), {
        encoding: "utf8",
      });
      if (computeRequirementSetHash(contextText) !== latestRun.contextHash) {
        addIssue("Workspace context file hash does not match the run record.");
        noteWorkspaceStatus("invalid");
      } else {
        contextHashValid = true;
        try {
          const parsed = JSON.parse(contextText);
          if (
            !isPlainObject(parsed) ||
            parsed.schemaVersion !== VERIFICATION_SCHEMA_VERSION ||
            parsed.runId !== runId ||
            parsed.taskId !== taskId
          ) {
            addIssue("Workspace context does not match the run or task.");
            noteWorkspaceStatus("invalid");
          } else {
            context = parsed;
          }
        } catch {
          addIssue("Workspace context is not valid JSON.");
          noteWorkspaceStatus("invalid");
        }
      }
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
      addIssue(`Workspace context file could not be read (${errorSummary(error)}).`);
      noteWorkspaceStatus("missing");
    }
  }

  if (hasContextRecord) {
    if (
      typeof latestRun.evidenceIndexHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(latestRun.evidenceIndexHash)
    ) {
      addIssue("The latest completed run has no valid evidence index hash.");
    } else {
      try {
        const indexText = await readStorageFile(cwd, runEvidenceIndexPath(cwd, runId), {
          encoding: "utf8",
        });
        if (computeRequirementSetHash(indexText) !== latestRun.evidenceIndexHash) {
          addIssue("Evidence index hash does not match the run record.");
        }
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        addIssue(`Evidence index could not be read (${errorSummary(error)}).`);
      }
    }
  }

  if (context) {
    const workspace = isPlainObject(context.workspace) ? context.workspace : null;
    if (!workspace || !isPlainObject(workspace.before) || !isPlainObject(workspace.after)) {
      addIssue("Workspace context does not contain before and after workspace states.");
      noteWorkspaceStatus("invalid");
    } else {
      const before = workspace.before;
      const after = workspace.after;
      workspaceFreshness.before = summarizeState(before);
      workspaceFreshness.after = summarizeState(after);
      const algorithmValid =
        before.algorithm === WORKSPACE_FINGERPRINT_ALGORITHM &&
        after.algorithm === WORKSPACE_FINGERPRINT_ALGORITHM;
      if (!algorithmValid) {
        addIssue("Workspace fingerprint algorithm is not supported or does not match.");
        noteWorkspaceStatus("invalid");
      }
      if (before.complete !== true || after.complete !== true) {
        const incompleteReasons = [
          ...new Set([
            ...(Array.isArray(before.incompleteReasons) ? before.incompleteReasons : []),
            ...(Array.isArray(after.incompleteReasons) ? after.incompleteReasons : []),
          ]),
        ];
        addIssue(
          `Workspace fingerprint is incomplete${
            incompleteReasons.length > 0 ? ` (${incompleteReasons.join(", ")})` : ""
          }, so task completion cannot be confirmed.`,
        );
        noteWorkspaceStatus("incomplete");
      }
      const stableDuringRun =
        algorithmValid && workspaceStatesEqualAndComplete(before, after);
      const contextSaysUnstable =
        workspace.stable === false || workspace.changedDuringRun === true;
      workspaceFreshness.stable = stableDuringRun && !contextSaysUnstable;
      workspaceFreshness.changedDuringRun = !stableDuringRun || contextSaysUnstable;
      if (!stableDuringRun || contextSaysUnstable) {
        addIssue(
          "The workspace changed during verification or the before and after workspace states do not match. Create a new verification plan and run.",
        );
        if (algorithmValid && before.complete === true && after.complete === true) {
          noteWorkspaceStatus("unstable");
        }
      } else if (workspaceFreshness.status === "unknown") {
        noteWorkspaceStatus("current");
      }

      try {
        const current = await collectWorkspaceState({ cwd });
        workspaceFreshness.current = summarizeState(current);
        if (current.complete !== true) {
          addIssue(
            `Current workspace fingerprint is incomplete${
              Array.isArray(current.incompleteReasons) && current.incompleteReasons.length > 0
                ? ` (${current.incompleteReasons.join(", ")})`
                : ""
            }, so task completion cannot be confirmed.`,
          );
          noteWorkspaceStatus("incomplete");
          workspaceFreshness.matches = false;
        } else if (!workspaceStatesMatch(after, current)) {
          addIssue(
            "The current workspace does not match the workspace verified by the latest run. Files changed after verification. Create a new verification plan and run.",
          );
          noteWorkspaceStatus("stale");
          workspaceFreshness.matches = false;
        } else {
          workspaceFreshness.matches = after.complete === true ? true : null;
        }
      } catch (error) {
        addIssue(`Current workspace fingerprint could not be collected (${errorSummary(error)}).`);
        noteWorkspaceStatus("unavailable");
        workspaceFreshness.matches = null;
      }
    }
  }

  const verdictList = Array.isArray(verdictsDocument?.verdicts)
    ? verdictsDocument.verdicts
    : [];
  let completionResult;
  let reasons;
  let explanation;

  if (issues.length > 0) {
    completionResult = RESULT.NEEDS_REVIEW;
    reasons = [...issues];
    explanation = `Task completion needs review. ${reasons.join(" ")}`.trim();
  } else if (
    verdictsDocument.overallResult === VERDICTS.FAIL ||
    verdictList.some((entry) => entry.verdict === VERDICTS.FAIL)
  ) {
    completionResult = RESULT.INCOMPLETE;
    const failed = verdictList.filter((entry) => entry.verdict === VERDICTS.FAIL);
    reasons = failed.map(
      (entry) =>
        `Requirement ${entry.requirementId} failed: ${entry.explanation ?? "direct evidence contradicts the requirement."}`,
    );
    if (reasons.length === 0) reasons = ["The latest completed run has overall result FAIL."];
    explanation = `The latest completed run failed one or more requirements: ${failed
      .map((entry) => entry.requirementId)
      .join(", ") || "overall result FAIL"}.`;
  } else if (
    verdictsDocument.overallResult === VERDICTS.NEEDS_REVIEW ||
    verdictList.some((entry) => entry.verdict === VERDICTS.NEEDS_REVIEW)
  ) {
    completionResult = RESULT.NEEDS_REVIEW;
    const review = verdictList.filter((entry) => entry.verdict === VERDICTS.NEEDS_REVIEW);
    reasons = review.map(
      (entry) =>
        `Requirement ${entry.requirementId} needs review: ${entry.explanation ?? "evidence is incomplete."}`,
    );
    if (reasons.length === 0) {
      reasons = ["The latest completed run has overall result NEEDS REVIEW."];
    }
    explanation = `Task completion needs review because the latest completed run has unresolved results: ${review
      .map((entry) => entry.requirementId)
      .join(", ") || "overall result NEEDS REVIEW"}.`;
  } else if (
    verdictsDocument.overallResult === VERDICTS.NOT_TESTED ||
    verdictList.some((entry) => entry.verdict === VERDICTS.NOT_TESTED)
  ) {
    completionResult = RESULT.NOT_TESTED;
    const blocked = verdictList.filter((entry) => entry.verdict === VERDICTS.NOT_TESTED);
    reasons = blocked.map(
      (entry) =>
        `Requirement ${entry.requirementId} was not tested: ${entry.explanation ?? "a prerequisite was missing."}`,
    );
    if (reasons.length === 0) {
      reasons = ["The latest completed run has overall result NOT TESTED."];
    }
    explanation = `The task is not tested because the latest completed run did not test every requirement: ${blocked
      .map((entry) => entry.requirementId)
      .join(", ") || "overall result NOT TESTED"}.`;
  } else {
    const completionIssues = [];
    for (const requirement of snapshot.requirements) {
      const verdict = verdictList.find((entry) => entry.requirementId === requirement.id);
      if (!verdict || verdict.verdict !== VERDICTS.PASS) {
        completionIssues.push(`Requirement ${requirement.id} is not PASS.`);
      }
      if (verdict?.method === VERIFICATION_METHODS.MANUAL_REVIEW) {
        completionIssues.push(`Requirement ${requirement.id} uses manual review.`);
      }
      if (verdict) {
        const criteria = Array.isArray(verdict.criteria) ? verdict.criteria : [];
        criteria.forEach((criterion, index) => {
          if (criterion.method === VERIFICATION_METHODS.MANUAL_REVIEW) {
            completionIssues.push(
              `Requirement ${requirement.id} criterion ${index + 1} uses manual review.`,
            );
          }
          if (criterion.outcome !== "pass") {
            completionIssues.push(
              `Requirement ${requirement.id} criterion ${index + 1} is not verified with a passing outcome.`,
            );
          }
        });
        if (
          isPlainObject(verdict.scope) &&
          (verdict.scope.allCriteriaVerified !== true ||
            (Array.isArray(verdict.scope.unresolvedScopeQuestions) &&
              verdict.scope.unresolvedScopeQuestions.length > 0))
        ) {
          completionIssues.push(
            `Requirement ${requirement.id} does not have complete verified scope in its verdict.`,
          );
        }
      }
      const materialScope = buildRequirementScopeItems(snapshot, requirement).filter(
        (item) => item.material,
      );
      if (materialScope.length > 0) {
        completionIssues.push(
          `Requirement ${requirement.id} has unresolved material ambiguity or missing information.`,
        );
      }
    }
    if (completionIssues.length > 0) {
      completionResult = RESULT.NEEDS_REVIEW;
      reasons = [...new Set(completionIssues)];
      explanation = `Task completion needs review. ${reasons.join(" ")}`.trim();
    } else {
      completionResult = RESULT.COMPLETE;
      reasons = [];
      explanation =
        "All approved requirements pass with verified criteria, valid evidence, and an unchanged, completely fingerprinted workspace.";
    }
  }

  if (workspaceFreshness.status === "unknown") {
    workspaceFreshness.status = "invalid";
  }

  return buildResult({
    task,
    taskId,
    result: completionResult,
    reasons,
    explanation,
    latestRun,
    latestApprovedInfo,
    integrity,
    contextHashValid,
    workspaceFreshness,
    context,
    snapshot,
    verdictsDocument,
    assessedAt,
  });
}

export { RESULT as COMPLETION_RESULTS };
