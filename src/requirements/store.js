import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidTaskId } from "../tasks/store.js";
import { RequirementsError } from "./errors.js";
import { validateRequirementSet } from "./validate.js";

export const REQUIREMENTS_SCHEMA_VERSION = 1;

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

async function listVersions(cwd, taskId) {
  if (!isValidTaskId(taskId)) return [];
  let files;
  try {
    files = await readdir(requirementsDirectory(cwd));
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

async function readVersionFile(cwd, taskId, version) {
  const path = requirementSetPath(cwd, taskId, version);
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new RequirementsError(
      `Could not read requirement set for task ${taskId} (version ${version}): ${error.message}`,
      "REQUIREMENT_SET_READ_FAILED",
    );
  }
  try {
    const set = JSON.parse(text);
    return set && typeof set === "object" ? set : null;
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
  return readVersionFile(cwd, taskId, selected);
}

export async function listRequirementSets(cwd) {
  const directory = requirementsDirectory(cwd);
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const sets = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const set = JSON.parse(await readFile(join(directory, file), "utf8"));
      if (
        set &&
        typeof set === "object" &&
        typeof set.taskId === "string" &&
        Number.isInteger(set.version) &&
        set.version >= 1
      ) {
        sets.push(set);
      }
    } catch {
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
  await mkdir(requirementsDirectory(cwd), { recursive: true });
  const path = requirementSetPath(cwd, set.taskId, set.version);
  try {
    await writeFile(path, `${JSON.stringify(set, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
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
  await writeFile(
    requirementSetPath(cwd, set.taskId, set.version),
    `${JSON.stringify(set, null, 2)}\n`,
    "utf8",
  );
}

export async function approveRequirementSet(cwd, taskId, { task = null, now = () => new Date() } = {}) {
  const set = await readRequirementSet(cwd, taskId);
  if (!set) {
    throw new RequirementsError(
      `No requirement set found for task ${taskId}. Run 'agent-qa requirements generate ${taskId}' first.`,
      "REQUIREMENT_SET_NOT_FOUND",
    );
  }

  const validation = validateRequirementSet(set, { task });
  if (!validation.valid) {
    return { approved: false, alreadyApproved: false, validation, set };
  }
  if (set.status === REQUIREMENT_SET_STATUS.APPROVED) {
    return { approved: true, alreadyApproved: true, validation, set };
  }

  const approved = {
    ...set,
    status: REQUIREMENT_SET_STATUS.APPROVED,
    approvedAt: now().toISOString(),
  };
  await updateRequirementSet(cwd, approved);
  return { approved: true, alreadyApproved: false, validation, set: approved };
}
