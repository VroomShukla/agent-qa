import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  isStorageSafetyError,
  readStorageDirectory,
  readStorageFile,
  writeFileAtomic,
  writeFileExclusive,
} from "../storage/safe-storage.js";
import { isValidTaskId } from "../tasks/store.js";
import { RequirementsError } from "./errors.js";
import { validateRequirementSet } from "./validate.js";

export const REQUIREMENTS_SCHEMA_VERSION = 1;
export const APPROVAL_RECORD_SCHEMA_VERSION = 1;

export const REQUIREMENT_SET_STATUS = Object.freeze({
  DRAFT: "draft",
  APPROVED: "approved",
});

export function requirementsDirectory(cwd) {
  return join(cwd, ".agent-qa", "requirements");
}

export function requirementSetPath(cwd, taskId, version) {
  return join(requirementsDirectory(cwd), `${taskId}.v${version}.json`);
}

export function approvalRecordPath(cwd, taskId, version) {
  return join(requirementsDirectory(cwd), `${taskId}.v${version}.approval.json`);
}

export function computeRequirementSetHash(content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  return createHash("sha256").update(buffer).digest("hex");
}

function serializeRequirementSet(set) {
  return `${JSON.stringify(set, null, 2)}\n`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value) {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

async function listVersions(cwd, taskId) {
  if (!isValidTaskId(taskId)) return [];
  let files;
  try {
    files = await readStorageDirectory(cwd, requirementsDirectory(cwd));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const prefix = `${taskId}.v`;
  const versions = [];
  for (const file of files) {
    if (!file.startsWith(prefix) || !file.endsWith(".json")) continue;
    const middle = file.slice(prefix.length, -".json".length);
    if (/^[1-9]\d*$/.test(middle)) versions.push(Number(middle));
  }
  return versions.sort((left, right) => left - right);
}

export async function getLatestVersion(cwd, taskId) {
  const versions = await listVersions(cwd, taskId);
  return versions.length > 0 ? versions.at(-1) : null;
}

export async function getNextVersion(cwd, taskId) {
  const latest = await getLatestVersion(cwd, taskId);
  return latest === null ? 1 : latest + 1;
}

export async function readRequirementSetVersion(cwd, taskId, version) {
  if (!isValidTaskId(taskId) || !Number.isInteger(version) || version < 1) return null;
  const path = requirementSetPath(cwd, taskId, version);
  let text;
  try {
    text = await readStorageFile(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (isStorageSafetyError(error)) {
      throw new RequirementsError(error.message, error.code);
    }
    throw new RequirementsError(
      `Could not read requirement set for task ${taskId} (version ${version}): ${error.message}`,
      "REQUIREMENT_SET_READ_FAILED",
    );
  }
  try {
    const set = JSON.parse(text);
    if (!set || typeof set !== "object" || Array.isArray(set)) return null;
    return { text, set, path };
  } catch {
    throw new RequirementsError(
      `Could not read requirement set for task ${taskId} (version ${version}): the file is not valid JSON.`,
      "REQUIREMENT_SET_INVALID",
    );
  }
}

export async function readRequirementSet(cwd, taskId, version = null) {
  if (!isValidTaskId(taskId)) return null;
  const selected = version === null ? await getLatestVersion(cwd, taskId) : version;
  if (!Number.isInteger(selected) || selected < 1) return null;
  return (await readRequirementSetVersion(cwd, taskId, selected))?.set ?? null;
}

export async function listRequirementSets(cwd) {
  const directory = requirementsDirectory(cwd);
  let files;
  try {
    files = await readStorageDirectory(cwd, directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const sets = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".") || file.endsWith(".approval.json")) continue;
    try {
      const set = JSON.parse(
        await readStorageFile(cwd, join(directory, file), { encoding: "utf8" }),
      );
      if (
        set &&
        typeof set === "object" &&
        typeof set.taskId === "string" &&
        Number.isInteger(set.version) &&
        set.version >= 1
      ) {
        sets.push(set);
      }
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
      // Skip unreadable files so one bad file does not break the list.
    }
  }
  return sets.sort(
    (left, right) =>
      String(left.taskId).localeCompare(String(right.taskId)) || left.version - right.version,
  );
}

export async function getLatestApprovedRequirementSet(cwd, taskId) {
  const sets = (await listRequirementSets(cwd))
    .filter((set) => set.taskId === taskId && set.status === REQUIREMENT_SET_STATUS.APPROVED)
    .sort((left, right) => right.version - left.version);
  return sets[0] ?? null;
}

export async function saveRequirementSet(cwd, set) {
  const path = requirementSetPath(cwd, set.taskId, set.version);
  try {
    await writeFileExclusive(cwd, path, `${JSON.stringify(set, null, 2)}\n`);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new RequirementsError(
        `Requirement set version ${set.version} for task ${set.taskId} already exists. It was not overwritten.`,
        "REQUIREMENT_SET_EXISTS",
      );
    }
    throw error;
  }
  return path;
}

async function updateRequirementSet(cwd, set) {
  const text = serializeRequirementSet(set);
  await writeFileAtomic(cwd, requirementSetPath(cwd, set.taskId, set.version), text);
  return text;
}

export async function readApprovalRecord(cwd, taskId, version) {
  if (!isValidTaskId(taskId) || !Number.isInteger(version) || version < 1) return null;
  let text;
  try {
    text = await readStorageFile(cwd, approvalRecordPath(cwd, taskId, version), {
      encoding: "utf8",
    });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (isStorageSafetyError(error)) {
      throw new RequirementsError(error.message, error.code);
    }
    throw new RequirementsError(
      `Could not read the approval record for task ${taskId} (version ${version}): ${error.message}`,
      "APPROVAL_RECORD_READ_FAILED",
    );
  }
  try {
    const record = JSON.parse(text);
    return isPlainObject(record) ? record : null;
  } catch {
    return null;
  }
}

async function writeApprovalRecord(cwd, record) {
  await writeFileAtomic(
    cwd,
    approvalRecordPath(cwd, record.taskId, record.version),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return record;
}

function approvalFailure(code, message, details = {}) {
  return { ok: false, code, message, ...details };
}

export async function verifyRequirementApproval(
  cwd,
  taskId,
  version,
  { text = null, set = null } = {},
) {
  let loaded;
  if (typeof text === "string" && isPlainObject(set)) {
    loaded = { text, set };
  } else {
    loaded = await readRequirementSetVersion(cwd, taskId, version);
  }
  if (!loaded) {
    return approvalFailure(
      "REQUIREMENT_SET_NOT_FOUND",
      `No requirement set found for task ${taskId} (version ${version}).`,
      { actualHash: null },
    );
  }
  const { text: contentText, set: contentSet } = loaded;
  const actualHash = computeRequirementSetHash(contentText);
  if (contentSet.status !== REQUIREMENT_SET_STATUS.APPROVED) {
    return approvalFailure(
      "REQUIREMENT_SET_NOT_APPROVED",
      `Requirement set v${version} for task ${taskId} is not approved. Run 'veriqo requirements approve ${taskId}' first.`,
      { actualHash, set: contentSet },
    );
  }

  const reapproveHint = `Run 'veriqo requirements approve ${taskId}' again.`;
  let recordText;
  try {
    recordText = await readStorageFile(cwd, approvalRecordPath(cwd, taskId, version), {
      encoding: "utf8",
    });
  } catch (error) {
    if (error.code === "ENOENT") {
      return approvalFailure(
        "APPROVAL_RECORD_MISSING",
        `Approved requirement set v${version} for task ${taskId} has no approval record. ${reapproveHint}`,
        { actualHash, set: contentSet },
      );
    }
    if (isStorageSafetyError(error)) throw error;
    return approvalFailure(
      "APPROVAL_RECORD_INVALID",
      `Could not read the approval record for task ${taskId} (version ${version}). ${reapproveHint}`,
      { actualHash, set: contentSet },
    );
  }

  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    return approvalFailure(
      "APPROVAL_RECORD_INVALID",
      `The approval record for task ${taskId} (version ${version}) is not valid JSON. ${reapproveHint}`,
      { actualHash, set: contentSet },
    );
  }
  if (
    !isPlainObject(record) ||
    record.schemaVersion !== APPROVAL_RECORD_SCHEMA_VERSION ||
    record.taskId !== taskId ||
    record.version !== version ||
    record.version !== contentSet.version ||
    !isTimestamp(record.approvedAt) ||
    typeof record.contentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.contentHash)
  ) {
    return approvalFailure(
      "APPROVAL_RECORD_INVALID",
      `The approval record for task ${taskId} (version ${version}) is invalid. ${reapproveHint}`,
      { actualHash, set: contentSet },
    );
  }
  if (record.approvedAt !== contentSet.approvedAt) {
    return approvalFailure(
      "APPROVAL_RECORD_MISMATCH",
      `The approval record timestamp does not match approved requirement set v${version} for task ${taskId}. ${reapproveHint}`,
      { actualHash, record, set: contentSet },
    );
  }
  if (record.contentHash !== actualHash) {
    return approvalFailure(
      "APPROVAL_HASH_MISMATCH",
      `Approved requirement set v${version} for task ${taskId} was changed after approval. The approval record does not match the current content. ${reapproveHint}`,
      { actualHash, record, set: contentSet },
    );
  }
  return { ok: true, record, actualHash, set: contentSet };
}

export async function approveRequirementSet(cwd, taskId, { task = null, now = () => new Date() } = {}) {
  const set = await readRequirementSet(cwd, taskId);
  if (!set) {
    throw new RequirementsError(
      `No requirement set found for task ${taskId}. Run 'veriqo requirements generate ${taskId}' first.`,
      "REQUIREMENT_SET_NOT_FOUND",
    );
  }

  const validation = validateRequirementSet(set, { task });
  if (!validation.valid) {
    return { approved: false, alreadyApproved: false, validation, set };
  }
  if (set.status === REQUIREMENT_SET_STATUS.APPROVED) {
    const integrity = await verifyRequirementApproval(cwd, taskId, set.version, { set });
    if (integrity.ok) {
      return {
        approved: true,
        alreadyApproved: true,
        reapproved: false,
        validation,
        set,
        approvalRecord: integrity.record,
      };
    }
  }

  const current = typeof now === "function" ? now() : new Date();
  const approvedAt = (current instanceof Date ? current : new Date(current)).toISOString();
  const approved = {
    ...set,
    status: REQUIREMENT_SET_STATUS.APPROVED,
    approvedAt,
  };
  const approvedText = await updateRequirementSet(cwd, approved);
  const record = await writeApprovalRecord(cwd, {
    schemaVersion: APPROVAL_RECORD_SCHEMA_VERSION,
    taskId,
    version: approved.version,
    approvedAt,
    contentHash: computeRequirementSetHash(approvedText),
  });
  return {
    approved: true,
    alreadyApproved: false,
    reapproved: set.status === REQUIREMENT_SET_STATUS.APPROVED,
    validation,
    set: approved,
    approvalRecord: record,
  };
}
