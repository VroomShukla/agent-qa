import { randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import {
  createDirectoryExclusive,
  isStorageSafetyError,
  readStorageDirectory,
  readStorageFile,
  writeFileExclusive,
} from "../storage/safe-storage.js";
import {
  getLatestApprovedRequirementSet,
  readRequirementSet,
  readRequirementSetVersion,
  verifyRequirementApproval,
} from "../requirements/store.js";
import { RequirementsError } from "../requirements/errors.js";
import { validateRequirementSet } from "../requirements/validate.js";
import { isValidTaskId, readTask } from "../tasks/store.js";
import { VERIFICATION_RUN_STATUS, VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { VerificationError } from "./errors.js";

export const RUN_SNAPSHOT_FILE = "requirements.snapshot.json";
export const RUN_PLAN_FILE = "plan.json";
export const RUN_VERDICTS_FILE = "verdicts.json";
export const RUN_CONTEXT_FILE = "context.json";
export const RUN_FILE = "run.json";

export function verificationRunsDirectory(cwd) {
  return join(cwd, ".agent-qa", "verification-runs");
}

export function evidenceBaseDirectory(cwd) {
  return join(cwd, ".agent-qa", "evidence");
}

export function reportsDirectory(cwd) {
  return join(cwd, ".agent-qa", "reports");
}

export function isValidRunId(runId) {
  return typeof runId === "string" && /^run-[A-Za-z0-9-]+$/.test(runId) && !runId.includes("..");
}

export function newRunId() {
  return `run-${randomUUID()}`;
}

export function runDirectory(cwd, runId) {
  return join(verificationRunsDirectory(cwd), runId);
}

export function runFilePath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_FILE);
}

export function runSnapshotPath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_SNAPSHOT_FILE);
}

export function runPlanPath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_PLAN_FILE);
}

export function runVerdictsPath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_VERDICTS_FILE);
}

export function runContextPath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_CONTEXT_FILE);
}

export function runEvidenceIndexPath(cwd, runId) {
  return join(evidenceBaseDirectory(cwd), runId, "index.json");
}

export function runReportPath(cwd, runId, extension) {
  return join(reportsDirectory(cwd), `${runId}.${extension}`);
}

export function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function writeTextExclusive(cwd, path, text) {
  await writeFileExclusive(cwd, path, text);
}

export async function writeJsonExclusive(cwd, path, value) {
  await writeTextExclusive(cwd, path, serializeJson(value));
}

export async function createRunDirectory(cwd, runId) {
  if (!isValidRunId(runId)) {
    throw new VerificationError(`Invalid verification run ID: ${runId}`, "INVALID_RUN_ID");
  }
  const directory = runDirectory(cwd, runId);
  try {
    await createDirectoryExclusive(cwd, directory);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new VerificationError(
        `Verification run already exists: ${runId}. Verification runs are never overwritten.`,
        "RUN_EXISTS",
      );
    }
    throw error;
  }
  return directory;
}

async function readJsonFile(cwd, path, notFoundMessage, invalidMessage) {
  let text;
  try {
    text = await readStorageFile(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") throw new VerificationError(notFoundMessage, "RUN_NOT_FOUND");
    if (isStorageSafetyError(error)) {
      throw new VerificationError(error.message, error.code);
    }
    throw new VerificationError(`${invalidMessage}: ${error.message}`, "RUN_READ_FAILED");
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("the file does not contain a JSON object");
    }
    return { text, data };
  } catch (error) {
    throw new VerificationError(`${invalidMessage}: ${error.message}`, "RUN_INVALID");
  }
}

export async function readVerificationRun(cwd, runId) {
  if (!isValidRunId(runId)) {
    throw new VerificationError(`Invalid verification run ID: ${runId}`, "INVALID_RUN_ID");
  }
  const { data } = await readJsonFile(
    cwd,
    runFilePath(cwd, runId),
    `Verification run not found: ${runId}`,
    `Could not read verification run ${runId}`,
  );
  if (data.id !== runId || data.schemaVersion !== VERIFICATION_SCHEMA_VERSION) {
    throw new VerificationError(
      `Verification run file for ${runId} does not match the requested run.`,
      "RUN_INVALID",
    );
  }
  return data;
}

export async function readRunPlan(cwd, runId) {
  return readJsonFile(
    cwd,
    runPlanPath(cwd, runId),
    `Plan not found for verification run: ${runId}`,
    `Could not read the plan for verification run ${runId}`,
  );
}

export async function readRunVerdicts(cwd, runId) {
  return readJsonFile(
    cwd,
    runVerdictsPath(cwd, runId),
    `Verdicts not found for verification run: ${runId}. The run may not be completed.`,
    `Could not read verdicts for verification run ${runId}`,
  );
}

export async function readRunContext(cwd, runId) {
  const path = runContextPath(cwd, runId);
  let text;
  try {
    text = await readStorageFile(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (isStorageSafetyError(error)) {
      throw new VerificationError(error.message, error.code);
    }
    throw new VerificationError(
      `Could not read workspace context for verification run ${runId}: ${error.message}`,
      "RUN_CONTEXT_READ_FAILED",
    );
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("the file does not contain a JSON object");
    }
    return { text, data };
  } catch (error) {
    throw new VerificationError(
      `Could not read workspace context for verification run ${runId}: ${error.message}`,
      "RUN_CONTEXT_INVALID",
    );
  }
}

export async function listStoredRuns(cwd) {
  let entries;
  try {
    entries = await readStorageDirectory(cwd, verificationRunsDirectory(cwd), {
      withFileTypes: true,
    });
  } catch (error) {
    if (error.code === "ENOENT") return { runs: [], unreadableRunIds: [] };
    if (isStorageSafetyError(error)) {
      throw new VerificationError(error.message, error.code);
    }
    throw new VerificationError(
      `Could not read verification runs: ${error.message}`,
      "RUN_LIST_FAILED",
    );
  }
  for (const entry of entries) {
    if (isValidRunId(entry.name) && entry.isSymbolicLink()) {
      throw new VerificationError(
        `Refusing to read storage through a symbolic link or junction: .agent-qa/verification-runs/${entry.name}.`,
        "STORAGE_SYMLINK_BLOCKED",
      );
    }
  }
  const directoryNames = entries
    .filter((entry) => entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const runs = [];
  const unreadableRunIds = [];
  for (const runId of directoryNames) {
    try {
      const text = await readStorageFile(cwd, runFilePath(cwd, runId), {
        encoding: "utf8",
      });
      const data = JSON.parse(text);
      if (
        data &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        data.id === runId &&
        data.schemaVersion === VERIFICATION_SCHEMA_VERSION
      ) {
        runs.push(data);
      } else {
        unreadableRunIds.push(runId);
      }
    } catch (error) {
      if (isStorageSafetyError(error)) {
        throw new VerificationError(error.message, error.code);
      }
      unreadableRunIds.push(runId);
    }
  }
  return { runs, unreadableRunIds };
}

export async function loadApprovedRequirementSnapshot({ cwd, taskId }) {
  if (!isValidTaskId(taskId)) {
    throw new VerificationError(`Invalid task ID: ${taskId}`, "INVALID_TASK_ID");
  }
  try {
    const task = await readTask(cwd, taskId);
    if (!task) {
      throw new VerificationError(`Task not found: ${taskId}`, "TASK_NOT_FOUND");
    }

    const latestApproved = await getLatestApprovedRequirementSet(cwd, taskId);
    if (!latestApproved) {
      let latest = null;
      try {
        latest = await readRequirementSet(cwd, taskId);
      } catch (error) {
        if (error instanceof RequirementsError) {
          throw new VerificationError(error.message, error.code);
        }
        throw error;
      }
      if (latest && latest.status !== "approved") {
        throw new VerificationError(
          `Requirement set v${latest.version} for task ${taskId} is a draft. Verification needs an approved requirement set. Run 'veriqo requirements approve ${taskId}' first.`,
          "REQUIREMENT_SET_NOT_APPROVED",
        );
      }
      throw new VerificationError(
        `No approved requirement set found for task ${taskId}. Generate and approve requirements first.`,
        "REQUIREMENT_SET_NOT_FOUND",
      );
    }

    const loaded = await readRequirementSetVersion(cwd, taskId, latestApproved.version);
    if (!loaded) {
      throw new VerificationError(
        `Approved requirement set v${latestApproved.version} for task ${taskId} could not be read.`,
        "REQUIREMENT_SET_NOT_FOUND",
      );
    }

    const validation = validateRequirementSet(loaded.set, { task });
    if (!validation.valid) {
      throw new VerificationError(
        `Requirement set v${loaded.set.version} for task ${taskId} is not valid: ${validation.errors
          .slice(0, 5)
          .join(" ")}${validation.errors.length > 5 ? ` (${validation.errors.length - 5} more errors)` : ""}`,
        "REQUIREMENT_SET_INVALID",
      );
    }

    const approval = await verifyRequirementApproval(cwd, taskId, loaded.set.version, {
      text: loaded.text,
      set: loaded.set,
    });
    if (!approval.ok) {
      throw new VerificationError(approval.message, approval.code);
    }

    return {
      task,
      set: loaded.set,
      rawText: loaded.text,
      path: loaded.path,
      version: loaded.set.version,
      contentHash: approval.actualHash,
      approvedAt: loaded.set.approvedAt,
      approvalRecord: approval.record,
      project: {
        name:
          typeof loaded.set.project?.name === "string" && loaded.set.project.name.trim()
            ? loaded.set.project.name
            : typeof task.project?.name === "string" && task.project.name.trim()
              ? task.project.name
              : basename(resolve(cwd)),
        directory: resolve(cwd),
      },
    };
  } catch (error) {
    if (error instanceof RequirementsError) {
      throw new VerificationError(error.message, error.code);
    }
    throw error;
  }
}

export function currentRunStatus(run) {
  return run?.status === VERIFICATION_RUN_STATUS.COMPLETED
    ? VERIFICATION_RUN_STATUS.COMPLETED
    : VERIFICATION_RUN_STATUS.PLANNED;
}
