import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  checkProjectPathPolicy,
  validateRelativeProjectPath,
} from "../methods/file-inspection.js";

export const WORKSPACE_FINGERPRINT_ALGORITHM = "agent-qa-workspace-fingerprint-v1";

export const WORKSPACE_SNAPSHOT_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxDepth: 12,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
});

export const WORKSPACE_CHANGE_LIMITS = Object.freeze({
  maxListedPaths: 100,
});

export const WORKSPACE_EXCLUDED_DIRECTORIES = Object.freeze([
  ".agent-qa",
  ".git",
  "node_modules",
  "bower_components",
  "vendor",
  "coverage",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".cache",
  ".turbo",
  ".parcel-cache",
  ".pnpm-store",
  ".yarn",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
]);

const EXCLUDED_DIRECTORY_SET = new Set(
  WORKSPACE_EXCLUDED_DIRECTORIES.map((name) => name.toLowerCase()),
);

function normalizeLimits(limits = {}) {
  const normalized = {};
  for (const key of Object.keys(WORKSPACE_SNAPSHOT_LIMITS)) {
    const value = limits?.[key];
    normalized[key] =
      Number.isInteger(value) && value > 0 ? value : WORKSPACE_SNAPSHOT_LIMITS[key];
  }
  return normalized;
}

function comparePaths(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function formatFingerprint(algorithm, entries) {
  const sorted = [...entries].sort((left, right) => comparePaths(left.path, right.path));
  const hash = createHash("sha256");
  hash.update(`${algorithm}\n`, "utf8");
  for (const entry of sorted) {
    hash.update(
      `${entry.path}\0${entry.size}\0${entry.sha256 ?? "unhashed"}\n`,
      "utf8",
    );
  }
  return hash.digest("hex");
}

function makeState({
  algorithm = WORKSPACE_FINGERPRINT_ALGORITHM,
  entries,
  limits,
  totalBytes,
  excluded,
  incompleteReasons,
}) {
  const reasons = [...new Set(incompleteReasons)].sort(comparePaths);
  const sortedEntries = [...entries].sort((left, right) => comparePaths(left.path, right.path));
  return {
    algorithm,
    complete: reasons.length === 0,
    fingerprint: formatFingerprint(algorithm, sortedEntries),
    files: sortedEntries.length,
    bytesHashed: totalBytes,
    limits,
    excluded,
    incompleteReasons: reasons,
    inventory: sortedEntries.map((entry) => ({
      path: entry.path,
      size: entry.size,
      sha256: entry.sha256 ?? null,
    })),
  };
}

/**
 * Build a deterministic metadata-only fingerprint of the project workspace.
 * File contents are hashed and discarded. No file contents are returned or stored.
 */
export async function collectWorkspaceState({
  cwd,
  limits = {},
  algorithm = WORKSPACE_FINGERPRINT_ALGORITHM,
} = {}) {
  const root = resolve(cwd);
  const effectiveLimits = normalizeLimits(limits);
  const entries = [];
  const incompleteReasons = [];
  const excluded = {
    directories: 0,
    symlinks: 0,
    secretPaths: 0,
    oversizedFiles: 0,
    unreadableEntries: 0,
  };
  let totalBytes = 0;
  let stopped = false;

  function addIncomplete(reason) {
    if (!incompleteReasons.includes(reason)) incompleteReasons.push(reason);
  }

  async function walk(directory, relativeDirectory, depth) {
    if (stopped) return;
    let directoryEntries;
    try {
      directoryEntries = await readdir(directory, { withFileTypes: true });
    } catch {
      addIncomplete(depth === 0 ? "root-unreadable" : "directory-unreadable");
      excluded.unreadableEntries += 1;
      return;
    }
    directoryEntries.sort((left, right) => comparePaths(left.name, right.name));

    for (const entry of directoryEntries) {
      if (stopped) return;
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;

      if (entry.isSymbolicLink()) {
        excluded.symlinks += 1;
        continue;
      }

      if (entry.isDirectory()) {
        if (EXCLUDED_DIRECTORY_SET.has(entry.name.toLowerCase())) {
          excluded.directories += 1;
          continue;
        }
        const validated = validateRelativeProjectPath(relativePath);
        if (!validated.valid) {
          excluded.secretPaths += 1;
          continue;
        }
        const policy = checkProjectPathPolicy(validated.normalized);
        if (!policy.allowed) {
          excluded.secretPaths += 1;
          continue;
        }
        if (depth >= effectiveLimits.maxDepth) {
          addIncomplete("depth-limit");
          excluded.directories += 1;
          continue;
        }
        await walk(join(directory, entry.name), relativePath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      const validated = validateRelativeProjectPath(relativePath);
      if (!validated.valid) {
        excluded.secretPaths += 1;
        continue;
      }
      const policy = checkProjectPathPolicy(validated.normalized);
      if (!policy.allowed) {
        excluded.secretPaths += 1;
        continue;
      }

      if (entries.length >= effectiveLimits.maxFiles) {
        addIncomplete("file-count-limit");
        stopped = true;
        return;
      }

      const fullPath = join(directory, entry.name);
      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        addIncomplete("file-unreadable");
        excluded.unreadableEntries += 1;
        continue;
      }
      if (info.isSymbolicLink()) {
        excluded.symlinks += 1;
        continue;
      }
      if (!info.isFile()) continue;

      if (info.size > effectiveLimits.maxFileBytes) {
        addIncomplete("file-size-limit");
        excluded.oversizedFiles += 1;
        entries.push({ path: validated.normalized, size: info.size, sha256: null });
        continue;
      }
      if (totalBytes + info.size > effectiveLimits.maxTotalBytes) {
        addIncomplete("total-bytes-limit");
        entries.push({ path: validated.normalized, size: info.size, sha256: null });
        continue;
      }

      let buffer;
      try {
        buffer = await readFile(fullPath);
      } catch {
        addIncomplete("file-unreadable");
        excluded.unreadableEntries += 1;
        entries.push({ path: validated.normalized, size: info.size, sha256: null });
        continue;
      }
      if (buffer.length > effectiveLimits.maxFileBytes) {
        addIncomplete("file-size-limit");
        excluded.oversizedFiles += 1;
        entries.push({ path: validated.normalized, size: buffer.length, sha256: null });
        continue;
      }
      if (totalBytes + buffer.length > effectiveLimits.maxTotalBytes) {
        addIncomplete("total-bytes-limit");
        entries.push({ path: validated.normalized, size: buffer.length, sha256: null });
        continue;
      }
      const fileHash = createHash("sha256").update(buffer).digest("hex");
      entries.push({
        path: validated.normalized,
        size: buffer.length,
        sha256: fileHash,
      });
      totalBytes += buffer.length;
    }
  }

  await walk(root, "", 0);

  return makeState({
    algorithm,
    entries,
    limits: effectiveLimits,
    totalBytes,
    excluded,
    incompleteReasons,
  });
}

export function workspaceStatesMatch(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  return (
    left.algorithm === right.algorithm &&
    left.complete === right.complete &&
    left.fingerprint === right.fingerprint &&
    left.files === right.files &&
    left.bytesHashed === right.bytesHashed &&
    JSON.stringify(left.limits ?? null) === JSON.stringify(right.limits ?? null) &&
    JSON.stringify(left.incompleteReasons ?? []) === JSON.stringify(right.incompleteReasons ?? [])
  );
}

export function workspaceStatesEqualAndComplete(left, right) {
  return (
    Boolean(left?.complete) &&
    Boolean(right?.complete) &&
    workspaceStatesMatch(left, right)
  );
}

function normalizeInventory(value) {
  if (!Array.isArray(value)) return null;
  const byPath = new Map();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (typeof entry.path !== "string" || entry.path.length === 0) return null;
    if (!Number.isInteger(entry.size) || entry.size < 0) return null;
    const hashValid =
      entry.sha256 === null ||
      (typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256));
    if (!hashValid) return null;
    if (byPath.has(entry.path)) return null;
    byPath.set(entry.path, {
      path: entry.path,
      size: entry.size,
      sha256: entry.sha256,
    });
  }
  return byPath;
}

function emptyChangeResult(status, reasons, extra = {}) {
  return {
    status,
    complete: status === "available",
    counts: { added: 0, modified: 0, removed: 0, unchanged: 0 },
    added: [],
    modified: [],
    removed: [],
    truncated: false,
    limits: { ...WORKSPACE_CHANGE_LIMITS },
    reasons: [...new Set(reasons)],
    sourceFiles: null,
    currentFiles: null,
    sourceFingerprint: null,
    currentFingerprint: null,
    ...extra,
  };
}

/**
 * Compare a verified workspace state with a current workspace state using only
 * stored metadata. Paths, sizes, and hashes are reported. File contents are not.
 */
export function unavailableWorkspaceChanges(reason) {
  return emptyChangeResult("unavailable", [reason]);
}

export function compareWorkspaceInventories(
  sourceState,
  currentState,
  { maxListedPaths = WORKSPACE_CHANGE_LIMITS.maxListedPaths } = {},
) {
  const limit =
    Number.isInteger(maxListedPaths) && maxListedPaths > 0
      ? maxListedPaths
      : WORKSPACE_CHANGE_LIMITS.maxListedPaths;
  if (!sourceState || typeof sourceState !== "object" || Array.isArray(sourceState)) {
    return emptyChangeResult("unavailable", ["The source run has no verified workspace state."]);
  }
  if (!currentState || typeof currentState !== "object" || Array.isArray(currentState)) {
    return emptyChangeResult("unavailable", ["The current workspace state is unavailable."]);
  }
  const sourceInventory = normalizeInventory(sourceState.inventory);
  const currentInventory = normalizeInventory(currentState.inventory);
  const common = {
    sourceFiles: Number.isInteger(sourceState.files) ? sourceState.files : null,
    currentFiles: Number.isInteger(currentState.files) ? currentState.files : null,
    sourceFingerprint: typeof sourceState.fingerprint === "string" ? sourceState.fingerprint : null,
    currentFingerprint:
      typeof currentState.fingerprint === "string" ? currentState.fingerprint : null,
  };
  if (!sourceInventory) {
    return emptyChangeResult(
      "unavailable",
      ["The source run has no file inventory. It may have been created by an older Agent QA version."],
      common,
    );
  }
  if (!currentInventory) {
    return emptyChangeResult(
      "unavailable",
      ["The current workspace file inventory is unavailable."],
      common,
    );
  }

  const reasons = [];
  const incomplete = sourceState.complete !== true || currentState.complete !== true;
  if (incomplete) {
    if (sourceState.complete !== true) {
      const items = Array.isArray(sourceState.incompleteReasons)
        ? sourceState.incompleteReasons
        : [];
      reasons.push(
        `The source verified workspace scan was incomplete${items.length > 0 ? ` (${items.join(", ")})` : ""}.`,
      );
    }
    if (currentState.complete !== true) {
      const items = Array.isArray(currentState.incompleteReasons)
        ? currentState.incompleteReasons
        : [];
      reasons.push(
        `The current workspace scan was incomplete${items.length > 0 ? ` (${items.join(", ")})` : ""}.`,
      );
    }
  }

  const addedPaths = [];
  const modifiedPaths = [];
  const removedPaths = [];
  let unchanged = 0;
  for (const path of [...sourceInventory.keys()].sort(comparePaths)) {
    const before = sourceInventory.get(path);
    const now = currentInventory.get(path);
    if (!now) {
      removedPaths.push(path);
      continue;
    }
    if (before.size !== now.size || before.sha256 !== now.sha256) {
      modifiedPaths.push(path);
    } else {
      unchanged += 1;
    }
  }
  for (const path of [...currentInventory.keys()].sort(comparePaths)) {
    if (!sourceInventory.has(path)) addedPaths.push(path);
  }

  const status = incomplete ? "incomplete" : "available";
  const truncate = (items) => items.slice(0, limit);
  const truncated =
    addedPaths.length > limit || modifiedPaths.length > limit || removedPaths.length > limit;
  return {
    status,
    complete: status === "available",
    counts: {
      added: addedPaths.length,
      modified: modifiedPaths.length,
      removed: removedPaths.length,
      unchanged,
    },
    added: truncate(addedPaths),
    modified: truncate(modifiedPaths),
    removed: truncate(removedPaths),
    truncated,
    limits: { maxListedPaths: limit },
    reasons,
    ...common,
  };
}
