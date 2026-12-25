import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// __SAFE_STORAGE_RUNTIME_START__
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_LOCK_WAIT_MS = 6000;
const DEFAULT_LOCK_STALE_MS = 5000;
const DEFAULT_LOCK_POLL_MS = 25;
const LOCK_RECORD_VERSION = 2;
const activeLockContext = new AsyncLocalStorage();

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function storageFailure(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function relativeInsideRoot(root, target) {
  const rel = relative(root, target);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
}

function normalizeComparablePath(pathValue) {
  let value = resolve(pathValue);
  if (process.platform === "win32") {
    value = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/i, "");
    value = value.toLowerCase();
  }
  return value;
}

async function resolveProjectPath(cwd) {
  const requested = resolve(cwd);
  let resolvedPath = requested;
  try {
    resolvedPath = await realpath(requested);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return resolvedPath;
}

async function canonicalProjectRoot(cwd) {
  return normalizeComparablePath(await resolveProjectPath(cwd));
}

function rootIdentityKey(info) {
  if (!info?.isDirectory()) return null;
  if (info.dev === 0n || info.ino === 0n) return null;
  return `filesystem-identity:${info.dev}:${info.ino}`;
}

// Use filesystem identity when the project root exists. This makes symlink
// aliases and case variants on case-insensitive volumes share one lock key.
// Distinct directories on case-sensitive volumes keep distinct keys. Fall back
// to the canonical path when the root is missing or exposes no usable identity.
async function canonicalStorageLockKey(cwd) {
  const resolvedPath = await resolveProjectPath(cwd);
  try {
    const info = await lstat(resolvedPath, { bigint: true });
    const identityKey = rootIdentityKey(info);
    if (identityKey) return identityKey;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  return normalizeComparablePath(resolvedPath);
}

async function storageLockPath(cwd) {
  const canonical = await canonicalStorageLockKey(cwd);
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return join(tmpdir(), `agent-qa-task-${key}.lock`);
}

function identityOf(info) {
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(info, expected) {
  if (!info || !expected) return false;
  const currentIno = info.ino;
  const expectedIno = expected.ino;
  if (
    currentIno !== undefined &&
    currentIno !== null &&
    expectedIno !== undefined &&
    expectedIno !== null &&
    Number(currentIno) !== 0 &&
    Number(expectedIno) !== 0
  ) {
    return (
      String(info.dev) === String(expected.dev) && String(info.ino) === String(expected.ino)
    );
  }
  return true;
}

function noFollowFlags(baseFlags) {
  if (process.platform !== "win32" && fsConstants.O_NOFOLLOW !== undefined) {
    return baseFlags | fsConstants.O_NOFOLLOW;
  }
  return baseFlags;
}

async function assertActiveLockOwnership() {
  const leases = activeLockContext.getStore();
  if (!Array.isArray(leases) || leases.length === 0) return;
  for (const lease of leases) {
    await verifyLeaseOwnership(lease);
  }
}

async function resolveSafeRoot(root) {
  if (typeof root !== "string" || !root.trim()) {
    throw storageFailure("STORAGE_ROOT_INVALID", "Storage root must be a non-empty path.");
  }
  const requestedRoot = resolve(root);
  let realRoot;
  try {
    realRoot = await realpath(requestedRoot);
  } catch (error) {
    throw storageFailure(
      "STORAGE_ROOT_UNAVAILABLE",
      `Could not resolve storage root ${requestedRoot}: ${error.message}`,
      error,
    );
  }
  let info;
  try {
    info = await lstat(realRoot);
  } catch (error) {
    throw storageFailure(
      "STORAGE_ROOT_UNAVAILABLE",
      `Could not inspect storage root ${requestedRoot}: ${error.message}`,
      error,
    );
  }
  if (!info.isDirectory()) {
    throw storageFailure("STORAGE_ROOT_INVALID", `Storage root is not a directory: ${requestedRoot}`);
  }
  return { requestedRoot, realRoot };
}

function resolveBoundary(rootInfo, boundaryPath) {
  if (typeof boundaryPath !== "string" || !boundaryPath.trim()) return null;
  const absolute = isAbsolute(boundaryPath)
    ? resolve(boundaryPath)
    : resolve(rootInfo.requestedRoot, boundaryPath);
  if (relativeInsideRoot(rootInfo.requestedRoot, absolute) === null) {
    throw storageFailure("STORAGE_PATH_ESCAPE", "Storage boundary is outside the project directory.");
  }
  return absolute;
}

function resolveSafeTarget(rootInfo, targetPath, boundaryPath = null) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw storageFailure("STORAGE_PATH_INVALID", "Storage target must be a non-empty path.");
  }
  let absolute;
  if (isAbsolute(targetPath)) {
    absolute = resolve(targetPath);
  } else {
    const fromProcess = resolve(targetPath);
    absolute =
      relativeInsideRoot(rootInfo.requestedRoot, fromProcess) === null
        ? resolve(rootInfo.requestedRoot, targetPath)
        : fromProcess;
  }
  const rel = relativeInsideRoot(rootInfo.requestedRoot, absolute);
  if (rel === null) {
    throw storageFailure("STORAGE_PATH_ESCAPE", "Storage path is outside the project directory.");
  }
  const boundaryAbsolute = resolveBoundary(rootInfo, boundaryPath);
  if (boundaryAbsolute !== null) {
    const boundaryRel = relativeInsideRoot(boundaryAbsolute, absolute);
    if (boundaryRel === null || boundaryRel === "") {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        "Storage path is outside the allowed storage directory.",
      );
    }
  }
  return { targetAbs: absolute, rel };
}

async function lstatOptional(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function setPrivateDirectoryMode(directoryPath, expectedIdentity) {
  if (process.platform === "win32") return;
  const flags = noFollowFlags(fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
  let handle = null;
  try {
    handle = await open(directoryPath, flags);
    const info = await handle.stat();
    if (!info.isDirectory()) {
      throw storageFailure(
        "STORAGE_UNSAFE_TARGET",
        `Storage parent is not a directory: ${directoryPath}`,
      );
    }
    if (expectedIdentity && !sameIdentity(info, expectedIdentity)) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${directoryPath}`,
      );
    }
    await handle.chmod(PRIVATE_DIR_MODE);
  } catch (error) {
    if (error.code === "ELOOP" || error.code === "EMLINK") {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${directoryPath}`,
        error,
      );
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function validateDirectoryPrefix(rootInfo, segments, expectedIdentities = []) {
  let current = rootInfo.requestedRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
    current = join(current, segment);
    const info = await lstatOptional(current);
    if (!info) {
      const error = new Error(`Parent directory does not exist: ${current}`);
      error.code = "ENOENT";
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${current}`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure("STORAGE_UNSAFE_TARGET", `Storage parent is not a directory: ${current}`);
    }
    const expected = expectedIdentities[index];
    if (expected && !sameIdentity(info, expected)) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${current}`,
      );
    }
    let resolvedCurrent;
    try {
      resolvedCurrent = await realpath(current);
    } catch (error) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Could not resolve storage directory ${current}: ${error.message}`,
        error,
      );
    }
    if (relativeInsideRoot(rootInfo.realRoot, resolvedCurrent) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage directory resolves outside the project: ${current}`,
      );
    }
    const afterInfo = await lstatOptional(current);
    if (
      !afterInfo ||
      afterInfo.isSymbolicLink() ||
      !afterInfo.isDirectory() ||
      !sameIdentity(afterInfo, identityOf(info))
    ) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${current}`,
      );
    }
  }
}

async function validateParentSegments(
  rootInfo,
  targetAbs,
  rel,
  { createParents, expectedIdentities = null, hooks = null },
) {
  const segments = rel === "" ? [] : rel.split(sep);
  const parentSegments = segments.slice(0, -1);
  const identities = [];
  let current = rootInfo.requestedRoot;

  for (let index = 0; index < parentSegments.length; index += 1) {
    const segment = parentSegments[index];
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
    current = join(current, segment);
    let info = await lstatOptional(current);
    let created = false;
    if (!info) {
      if (!createParents) {
        const error = new Error(`Parent directory does not exist: ${current}`);
        error.code = "ENOENT";
        throw error;
      }
      await hooks?.beforeMkdir?.({ path: current });
      await validateDirectoryPrefix(rootInfo, parentSegments.slice(0, index), identities);
      await assertActiveLockOwnership();
      try {
        await mkdir(current, { mode: PRIVATE_DIR_MODE });
        created = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${current}`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure("STORAGE_UNSAFE_TARGET", `Storage parent is not a directory: ${current}`);
    }
    const expected = expectedIdentities?.[index];
    if (expected && !sameIdentity(info, expected)) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage parent changed during the operation: ${current}`,
      );
    }
    const identity = identityOf(info);
    if (created) {
      await setPrivateDirectoryMode(current, identity);
    }
    let resolvedCurrent;
    try {
      resolvedCurrent = await realpath(current);
    } catch (error) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Could not resolve storage directory ${current}: ${error.message}`,
        error,
      );
    }
    if (relativeInsideRoot(rootInfo.realRoot, resolvedCurrent) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage directory resolves outside the project: ${current}`,
      );
    }
    const afterInfo = await lstatOptional(current);
    if (
      !afterInfo ||
      afterInfo.isSymbolicLink() ||
      !afterInfo.isDirectory() ||
      !sameIdentity(afterInfo, identity)
    ) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage parent changed during the operation: ${current}`,
      );
    }
    identities.push(identity);
  }
  return { parentAbs: dirname(targetAbs), identities };
}

async function isTemporaryCommitLink(parentAbs, targetAbs, targetInfo) {
  const prefix = `.${basename(targetAbs)}.`;
  let entries;
  try {
    entries = await readdir(parentAbs);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".tmp")) continue;
    const info = await lstatOptional(join(parentAbs, entry));
    if (!info || !info.isFile()) continue;
    if (
      targetInfo.ino !== undefined &&
      targetInfo.ino !== null &&
      Number(targetInfo.ino) !== 0 &&
      String(info.dev) === String(targetInfo.dev) &&
      String(info.ino) === String(targetInfo.ino)
    ) {
      return true;
    }
  }
  return false;
}

async function prepareTarget(
  root,
  targetPath,
  { createParents = true, allowExisting = true, boundaryPath = null, hooks = null } = {},
) {
  const rootInfo = await resolveSafeRoot(root);
  const { targetAbs, rel } = resolveSafeTarget(rootInfo, targetPath, boundaryPath);
  if (rel === "") {
    throw storageFailure("STORAGE_UNSAFE_TARGET", "Storage target cannot be the project root.");
  }
  const validation = await validateParentSegments(rootInfo, targetAbs, rel, {
    createParents,
    hooks,
  });
  const info = await lstatOptional(targetAbs);
  let existed = false;
  let mode = null;
  if (info) {
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to write through symbolic link: ${targetAbs}`,
      );
    }
    if (!info.isFile()) {
      throw storageFailure(
        "STORAGE_UNSAFE_TARGET",
        `Storage target is not a regular file: ${targetAbs}`,
      );
    }
    if (Number(info.nlink) > 1) {
      if (
        !allowExisting &&
        (await isTemporaryCommitLink(validation.parentAbs, targetAbs, info))
      ) {
        const error = new Error(`File already exists: ${targetAbs}`);
        error.code = "EEXIST";
        throw error;
      }
      throw storageFailure(
        "STORAGE_HARDLINK_BLOCKED",
        `Refusing to write storage file with more than one hard link: ${targetAbs}`,
      );
    }
    existed = true;
    mode = info.mode;
    if (!allowExisting) {
      const error = new Error(`File already exists: ${targetAbs}`);
      error.code = "EEXIST";
      throw error;
    }
    let resolvedTarget;
    try {
      resolvedTarget = await realpath(targetAbs);
    } catch (error) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Could not resolve storage target ${targetAbs}: ${error.message}`,
        error,
      );
    }
    if (relativeInsideRoot(rootInfo.realRoot, resolvedTarget) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage target resolves outside the project: ${targetAbs}`,
      );
    }
  }
  return {
    ...rootInfo,
    targetAbs,
    parentAbs: validation.parentAbs,
    parentIdentities: validation.identities,
    rel,
    existed,
    mode,
  };
}

async function revalidateParentsOnly(prepared) {
  const rootInfo = {
    requestedRoot: prepared.requestedRoot,
    realRoot: prepared.realRoot,
  };
  await validateParentSegments(rootInfo, prepared.targetAbs, prepared.rel, {
    createParents: false,
    expectedIdentities: prepared.parentIdentities,
  });
}

async function revalidateBeforeCommit(prepared, { allowExisting }) {
  const rootInfo = {
    requestedRoot: prepared.requestedRoot,
    realRoot: prepared.realRoot,
  };
  await validateParentSegments(rootInfo, prepared.targetAbs, prepared.rel, {
    createParents: false,
    expectedIdentities: prepared.parentIdentities,
  });
  const info = await lstatOptional(prepared.targetAbs);
  if (!info) return;
  if (info.isSymbolicLink()) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Refusing to write through symbolic link: ${prepared.targetAbs}`,
    );
  }
  if (!info.isFile()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Storage target is not a regular file: ${prepared.targetAbs}`,
    );
  }
  if (!allowExisting) {
    const error = new Error(`File already exists: ${prepared.targetAbs}`);
    error.code = "EEXIST";
    throw error;
  }
  if (Number(info.nlink) > 1) {
    throw storageFailure(
      "STORAGE_HARDLINK_BLOCKED",
      `Refusing to write storage file with more than one hard link: ${prepared.targetAbs}`,
    );
  }
  let resolvedTarget;
  try {
    resolvedTarget = await realpath(prepared.targetAbs);
  } catch (error) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Could not resolve storage target ${prepared.targetAbs}: ${error.message}`,
      error,
    );
  }
  if (relativeInsideRoot(prepared.realRoot, resolvedTarget) === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      `Storage target resolves outside the project: ${prepared.targetAbs}`,
    );
  }
}

async function writeDataToHandle(handle, data, encoding) {
  if (typeof data === "string") {
    await handle.writeFile(data, { encoding: encoding ?? "utf8" });
  } else if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    await handle.writeFile(data);
  } else {
    throw storageFailure("STORAGE_INVALID_DATA", "Storage data must be a string or buffer.");
  }
}

const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set([
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EBADF",
  "EISDIR",
  "EPERM",
]);

function durabilityWarning(targetPath, error) {
  return {
    code: "STORAGE_DURABILITY_WARNING",
    message: `Committed ${targetPath}, but its parent directory could not be synced. The file is in place, but it may not survive a system crash or power loss.`,
    cause: error,
  };
}

async function syncCommittedDirectory(prepared, hooks) {
  try {
    await hooks?.beforeDirectorySync?.({
      parentPath: prepared.parentAbs,
      targetPath: prepared.targetAbs,
    });
  } catch (error) {
    return durabilityWarning(prepared.targetAbs, error);
  }
  if (process.platform === "win32") return null;
  let handle = null;
  try {
    handle = await open(prepared.parentAbs, noFollowFlags(fsConstants.O_RDONLY));
    await handle.sync();
    return null;
  } catch (error) {
    if (DIRECTORY_SYNC_UNSUPPORTED_CODES.has(error.code)) return null;
    return durabilityWarning(prepared.targetAbs, error);
  } finally {
    await handle?.close().catch(() => {});
  }
}

function committedWriteResult(targetPath, warning) {
  return { path: targetPath, committed: true, warning: warning ?? null };
}

async function writeTemporaryFile({
  parentAbs,
  targetAbs,
  data,
  encoding,
  mode,
  validateOpenedParent,
}) {
  const tmpName = `.${basename(targetAbs)}.${process.pid}.${randomUUID()}.tmp`;
  const tmpPath = join(parentAbs, tmpName);
  let handle = null;
  try {
    await assertActiveLockOwnership();
    const openFlags =
      process.platform === "win32"
        ? "wx"
        : noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
    handle = await open(tmpPath, openFlags, mode);
    const openedInfo = await handle.stat();
    if (!openedInfo.isFile()) {
      throw storageFailure("STORAGE_UNSAFE_TARGET", `Temporary target is not a regular file: ${tmpPath}`);
    }
    await validateOpenedParent();
    await assertActiveLockOwnership();
    await writeDataToHandle(handle, data, encoding);
    await handle.sync();
    if (process.platform !== "win32") {
      await handle.chmod(mode);
    }
    await handle.close();
    handle = null;
    return tmpPath;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function writeAtomically(root, targetPath, data, options = {}) {
  const {
    encoding = null,
    mode = PRIVATE_FILE_MODE,
    preserveMode = true,
    hooks = null,
    boundaryPath = null,
  } = options;
  await assertActiveLockOwnership();
  const prepared = await prepareTarget(root, targetPath, {
    createParents: true,
    allowExisting: true,
    boundaryPath,
    hooks,
  });
  const finalMode =
    preserveMode && prepared.existed && prepared.mode !== null
      ? prepared.mode & 0o7777
      : mode & 0o7777;
  await hooks?.beforeWrite?.({ targetPath: prepared.targetAbs });
  await revalidateParentsOnly(prepared);
  const tmpPath = await writeTemporaryFile({
    parentAbs: prepared.parentAbs,
    targetAbs: prepared.targetAbs,
    data,
    encoding,
    mode: finalMode,
    validateOpenedParent: () => revalidateParentsOnly(prepared),
  });
  try {
    await hooks?.afterWrite?.({ tmpPath, targetPath: prepared.targetAbs });
    await hooks?.beforeRename?.({ tmpPath, targetPath: prepared.targetAbs });
    await revalidateBeforeCommit(prepared, { allowExisting: true });
    await assertActiveLockOwnership();
    await rename(tmpPath, prepared.targetAbs);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  const warning = await syncCommittedDirectory(prepared, hooks);
  return committedWriteResult(prepared.targetAbs, warning);
}

async function commitExclusiveFallback(prepared, tmpPath, hooks) {
  const runCommit = async () => {
    await revalidateBeforeCommit(prepared, { allowExisting: false });
    await assertActiveLockOwnership();
    await hooks?.beforeFallbackCommit?.({ tmpPath, targetPath: prepared.targetAbs });
    await revalidateBeforeCommit(prepared, { allowExisting: false });
    await assertActiveLockOwnership();
    await rename(tmpPath, prepared.targetAbs);
    return syncCommittedDirectory(prepared, hooks);
  };
  const activeLeases = activeLockContext.getStore() ?? [];
  const canonicalRoot = await canonicalStorageLockKey(prepared.realRoot);
  if (activeLeases.some((lease) => lease.rootKey === canonicalRoot && !lease.lost)) {
    return runCommit();
  }
  return withStorageLock(prepared.requestedRoot, runCommit);
}

async function writeExclusively(root, targetPath, data, options = {}) {
  const {
    encoding = null,
    mode = PRIVATE_FILE_MODE,
    hooks = null,
    boundaryPath = null,
  } = options;
  await assertActiveLockOwnership();
  const prepared = await prepareTarget(root, targetPath, {
    createParents: true,
    allowExisting: false,
    boundaryPath,
    hooks,
  });
  await hooks?.beforeWrite?.({ targetPath: prepared.targetAbs });
  await revalidateParentsOnly(prepared);
  const tmpPath = await writeTemporaryFile({
    parentAbs: prepared.parentAbs,
    targetAbs: prepared.targetAbs,
    data,
    encoding,
    mode: mode & 0o7777,
    validateOpenedParent: () => revalidateParentsOnly(prepared),
  });
  try {
    await hooks?.afterWrite?.({ tmpPath, targetPath: prepared.targetAbs });
    await hooks?.beforeRename?.({ tmpPath, targetPath: prepared.targetAbs });
    await revalidateBeforeCommit(prepared, { allowExisting: false });
    await assertActiveLockOwnership();
    let warning = null;
    let committedByFallback = false;
    try {
      await hooks?.beforeLink?.({ tmpPath, targetPath: prepared.targetAbs });
      await assertActiveLockOwnership();
      await link(tmpPath, prepared.targetAbs);
      await unlink(tmpPath).catch(() => {});
    } catch (error) {
      if (error.code === "EEXIST") throw error;
      const fallbackCodes = new Set(["EPERM", "ENOSYS", "EOPNOTSUPP", "EXDEV", "ENOTSUP"]);
      if (!fallbackCodes.has(error.code)) throw error;
      warning = await commitExclusiveFallback(prepared, tmpPath, hooks);
      committedByFallback = true;
    }
    if (!committedByFallback) {
      warning = await syncCommittedDirectory(prepared, hooks);
    }
    return committedWriteResult(prepared.targetAbs, warning);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function createDirectoryExclusive(root, directoryPath, options = {}) {
  const { hooks = null, boundaryPath = null } = options;
  await assertActiveLockOwnership();
  const rootInfo = await resolveSafeRoot(root);
  const { targetAbs, rel } = resolveSafeTarget(rootInfo, directoryPath, boundaryPath);
  if (rel === "") {
    throw storageFailure("STORAGE_UNSAFE_TARGET", "Storage directory cannot be the project root.");
  }
  const validation = await validateParentSegments(rootInfo, targetAbs, rel, {
    createParents: true,
    hooks,
  });
  let info = await lstatOptional(targetAbs);
  if (info) {
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${targetAbs}`,
      );
    }
    const error = new Error(`Directory already exists: ${targetAbs}`);
    error.code = "EEXIST";
    throw error;
  }
  const segments = rel.split(sep);
  await hooks?.beforeMkdir?.({ path: targetAbs });
  await validateDirectoryPrefix(rootInfo, segments.slice(0, -1), validation.identities);
  await assertActiveLockOwnership();
  try {
    await mkdir(targetAbs, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if (error.code === "EEXIST") {
      const existing = await lstatOptional(targetAbs);
      if (existing?.isSymbolicLink()) {
        throw storageFailure(
          "STORAGE_SYMLINK_BLOCKED",
          `Refusing to follow symbolic link in storage path: ${targetAbs}`,
        );
      }
    }
    throw error;
  }
  const createdInfo = await lstatOptional(targetAbs);
  if (!createdInfo || createdInfo.isSymbolicLink() || !createdInfo.isDirectory()) {
    throw storageFailure(
      "STORAGE_PATH_CHANGED",
      `Storage directory changed during creation: ${targetAbs}`,
    );
  }
  const identity = identityOf(createdInfo);
  await setPrivateDirectoryMode(targetAbs, identity);
  let resolved;
  try {
    resolved = await realpath(targetAbs);
  } catch (error) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Could not resolve storage directory ${targetAbs}: ${error.message}`,
      error,
    );
  }
  if (relativeInsideRoot(rootInfo.realRoot, resolved) === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      `Storage directory resolves outside the project: ${targetAbs}`,
    );
  }
  const afterInfo = await lstatOptional(targetAbs);
  if (!afterInfo || !afterInfo.isDirectory() || !sameIdentity(afterInfo, identity)) {
    throw storageFailure(
      "STORAGE_PATH_CHANGED",
      `Storage directory changed during creation: ${targetAbs}`,
    );
  }
  return targetAbs;
}

async function ensureDirectory(root, directoryPath, options = {}) {
  const { hooks = null, boundaryPath = null } = options;
  await assertActiveLockOwnership();
  const rootInfo = await resolveSafeRoot(root);
  const { targetAbs, rel } = resolveSafeTarget(rootInfo, directoryPath, boundaryPath);
  if (rel === "") return targetAbs;
  const segments = rel.split(sep);
  const identities = [];
  let current = rootInfo.requestedRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
    current = join(current, segment);
    let info = await lstatOptional(current);
    let created = false;
    if (!info) {
      await hooks?.beforeMkdir?.({ path: current });
      await validateDirectoryPrefix(rootInfo, segments.slice(0, index), identities);
      await assertActiveLockOwnership();
      try {
        await mkdir(current, { mode: PRIVATE_DIR_MODE });
        created = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${current}`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure("STORAGE_UNSAFE_TARGET", `Storage path is not a directory: ${current}`);
    }
    const identity = identityOf(info);
    if (created) {
      await setPrivateDirectoryMode(current, identity);
    }
    const resolvedCurrent = await realpath(current);
    if (relativeInsideRoot(rootInfo.realRoot, resolvedCurrent) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage directory resolves outside the project: ${current}`,
      );
    }
    const afterInfo = await lstatOptional(current);
    if (
      !afterInfo ||
      afterInfo.isSymbolicLink() ||
      !afterInfo.isDirectory() ||
      !sameIdentity(afterInfo, identity)
    ) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${current}`,
      );
    }
    identities.push(identity);
  }
  await validateDirectoryPrefix(rootInfo, segments, identities);
  return targetAbs;
}

async function validateExistingParents(rootInfo, targetAbs, rel) {
  const segments = rel === "" ? [] : rel.split(sep);
  const parentSegments = segments.slice(0, -1);
  const identities = [];
  let current = rootInfo.requestedRoot;
  for (let index = 0; index < parentSegments.length; index += 1) {
    const segment = parentSegments[index];
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
    current = join(current, segment);
    const info = await lstatOptional(current);
    if (!info) return { exists: false };
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to follow symbolic link in storage path: ${current}`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure("STORAGE_UNSAFE_TARGET", `Storage parent is not a directory: ${current}`);
    }
    const resolvedCurrent = await realpath(current);
    if (relativeInsideRoot(rootInfo.realRoot, resolvedCurrent) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage directory resolves outside the project: ${current}`,
      );
    }
    identities.push(identityOf(info));
  }
  return { exists: true, identities };
}

function isStorageSafetyError(error) {
  return typeof error?.code === "string" && error.code.startsWith("STORAGE_");
}

function missingStorageError(label) {
  const error = new Error(`Storage path does not exist: ${label}`);
  error.code = "ENOENT";
  return error;
}

async function resolveStorageReadRoot(root) {
  if (typeof root !== "string" || !root.trim()) {
    throw storageFailure("STORAGE_ROOT_INVALID", "Storage root must be a non-empty path.");
  }
  const requestedRoot = resolve(root);
  let realRoot;
  try {
    realRoot = await realpath(requestedRoot);
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    throw storageFailure(
      "STORAGE_ROOT_UNAVAILABLE",
      "Could not resolve the project root for storage access.",
      error,
    );
  }
  const agentQaPath = join(requestedRoot, ".agent-qa");
  let info;
  try {
    info = await lstat(agentQaPath);
  } catch (error) {
    if (error.code === "ENOENT") throw missingStorageError(".agent-qa");
    throw storageFailure(
      "STORAGE_READ_FAILED",
      `Could not inspect storage path .agent-qa (${error.code ?? "read error"}).`,
      error,
    );
  }
  if (info.isSymbolicLink()) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      "Refusing to read storage through a symbolic link or junction: .agent-qa.",
    );
  }
  if (!info.isDirectory()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      "Refusing to read storage path because it is not a directory: .agent-qa.",
    );
  }
  let agentQaReal;
  try {
    agentQaReal = await realpath(agentQaPath);
  } catch (error) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      "Could not resolve storage directory: .agent-qa.",
      error,
    );
  }
  if (relativeInsideRoot(realRoot, agentQaReal) === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      "Refusing to read storage path that resolves outside the project: .agent-qa.",
    );
  }
  const after = await lstatOptional(agentQaPath);
  if (
    !after ||
    after.isSymbolicLink() ||
    !after.isDirectory() ||
    !sameIdentity(after, identityOf(info))
  ) {
    throw storageFailure(
      "STORAGE_PATH_CHANGED",
      "Storage directory changed during the operation: .agent-qa.",
    );
  }
  return { requestedRoot, realRoot };
}

function resolveStorageReadTarget(rootInfo, targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw storageFailure("STORAGE_PATH_INVALID", "Storage target must be a non-empty path.");
  }
  let absolute;
  if (isAbsolute(targetPath)) {
    absolute = resolve(targetPath);
  } else {
    const fromProcess = resolve(targetPath);
    absolute =
      relativeInsideRoot(rootInfo.requestedRoot, fromProcess) === null
        ? resolve(rootInfo.requestedRoot, targetPath)
        : fromProcess;
  }
  const rel = relativeInsideRoot(rootInfo.requestedRoot, absolute);
  if (rel === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      "Refusing to read storage outside the project directory.",
    );
  }
  const segments = rel.split(sep);
  const first = segments[0] ?? "";
  const matchesStorageRoot =
    process.platform === "win32"
      ? first.toLowerCase() === ".agent-qa"
      : first === ".agent-qa";
  if (!matchesStorageRoot) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      "Refusing to read path outside .agent-qa storage.",
    );
  }
  return {
    targetAbs: absolute,
    rel,
    segments,
    label: segments.join("/"),
  };
}

async function validateReadDirectoryChain(rootInfo, segments) {
  const identities = [];
  let current = rootInfo.requestedRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
    current = join(current, segment);
    const label = segments.slice(0, index + 1).join("/");
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") throw missingStorageError(label);
      throw storageFailure(
        "STORAGE_READ_FAILED",
        `Could not inspect storage path ${label} (${error.code ?? "read error"}).`,
        error,
      );
    }
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to read storage through a symbolic link or junction: ${label}.`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure(
        "STORAGE_UNSAFE_TARGET",
        `Storage path is not a directory: ${label}.`,
      );
    }
    let resolvedCurrent;
    try {
      resolvedCurrent = await realpath(current);
    } catch (error) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Could not resolve storage directory: ${label}.`,
        error,
      );
    }
    if (relativeInsideRoot(rootInfo.realRoot, resolvedCurrent) === null) {
      throw storageFailure(
        "STORAGE_PATH_ESCAPE",
        `Storage directory resolves outside the project: ${label}.`,
      );
    }
    const after = await lstatOptional(current);
    if (
      !after ||
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      !sameIdentity(after, identityOf(info))
    ) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${label}.`,
      );
    }
    identities.push(identityOf(info));
  }
  return identities;
}

async function revalidateReadDirectoryChain(rootInfo, segments, identities) {
  let current = rootInfo.requestedRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const label = segments.slice(0, index + 1).join("/");
    current = join(current, segments[index]);
    const info = await lstatOptional(current);
    if (!info) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${label}.`,
      );
    }
    if (info.isSymbolicLink()) {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to read storage through a symbolic link or junction: ${label}.`,
      );
    }
    if (!info.isDirectory()) {
      throw storageFailure(
        "STORAGE_UNSAFE_TARGET",
        `Storage path is not a directory: ${label}.`,
      );
    }
    if (!sameIdentity(info, identities[index])) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage directory changed during the operation: ${label}.`,
      );
    }
  }
}

async function readValidatedProjectFileBuffer(rootInfo, target, hooks = null) {
  const parentSegments = target.segments.slice(0, -1);
  const parentIdentities = await validateReadDirectoryChain(rootInfo, parentSegments);
  let info;
  try {
    info = await lstat(target.targetAbs);
  } catch (error) {
    if (error.code === "ENOENT") throw missingStorageError(target.label);
    throw storageFailure(
      "STORAGE_READ_FAILED",
      `Could not inspect storage file ${target.label} (${error.code ?? "read error"}).`,
      error,
    );
  }
  if (info.isSymbolicLink()) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Refusing to read storage file through symbolic link or junction: ${target.label}.`,
    );
  }
  if (!info.isFile()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Storage target is not a regular file: ${target.label}.`,
    );
  }
  if (Number(info.nlink) > 1) {
    throw storageFailure(
      "STORAGE_HARDLINK_BLOCKED",
      `Refusing to read storage file with more than one hard link: ${target.label}.`,
    );
  }
  const expectedIdentity = identityOf(info);
  let resolvedTarget;
  try {
    resolvedTarget = await realpath(target.targetAbs);
  } catch (error) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Could not resolve storage file: ${target.label}.`,
      error,
    );
  }
  if (relativeInsideRoot(rootInfo.realRoot, resolvedTarget) === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      `Storage file resolves outside the project: ${target.label}.`,
    );
  }
  await revalidateReadDirectoryChain(rootInfo, parentSegments, parentIdentities);
  const openFlags = noFollowFlags(fsConstants.O_RDONLY);
  await hooks?.beforeOpen?.({ targetPath: target.targetAbs, flags: openFlags });
  let handle;
  try {
    handle = await open(target.targetAbs, openFlags);
  } catch (error) {
    if (error.code === "ELOOP") {
      throw storageFailure(
        "STORAGE_SYMLINK_BLOCKED",
        `Refusing to read storage file through symbolic link or junction: ${target.label}.`,
        error,
      );
    }
    if (error.code === "ENOENT") throw missingStorageError(target.label);
    throw storageFailure(
      "STORAGE_READ_FAILED",
      `Could not open storage file ${target.label} (${error.code ?? "read error"}).`,
      error,
    );
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      throw storageFailure(
        "STORAGE_UNSAFE_TARGET",
        `Storage target is not a regular file: ${target.label}.`,
      );
    }
    if (Number(opened.nlink) > 1) {
      throw storageFailure(
        "STORAGE_HARDLINK_BLOCKED",
        `Refusing to read storage file with more than one hard link: ${target.label}.`,
      );
    }
    if (!sameIdentity(opened, expectedIdentity)) {
      throw storageFailure(
        "STORAGE_PATH_CHANGED",
        `Storage file changed during the operation: ${target.label}.`,
      );
    }
    await revalidateReadDirectoryChain(rootInfo, parentSegments, parentIdentities);
    const buffer = await handle.readFile();
    await revalidateReadDirectoryChain(rootInfo, parentSegments, parentIdentities);
    return buffer;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readStorageFileBuffer(root, targetPath, hooks = null) {
  const rootInfo = await resolveStorageReadRoot(root);
  const target = resolveStorageReadTarget(rootInfo, targetPath);
  if (target.segments.length < 2) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      "Storage target must be a file inside .agent-qa.",
    );
  }
  return readValidatedProjectFileBuffer(rootInfo, target, hooks);
}

async function resolveProjectReadRoot(root) {
  if (typeof root !== "string" || !root.trim()) {
    throw storageFailure("STORAGE_ROOT_INVALID", "Storage root must be a non-empty path.");
  }
  const requestedRoot = resolve(root);
  let realRoot;
  try {
    realRoot = await realpath(requestedRoot);
  } catch (error) {
    if (error.code === "ENOENT") throw error;
    throw storageFailure(
      "STORAGE_ROOT_UNAVAILABLE",
      "Could not resolve the project root for storage access.",
      error,
    );
  }
  return { requestedRoot, realRoot };
}

function resolveProjectReadTarget(rootInfo, targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw storageFailure("STORAGE_PATH_INVALID", "Storage target must be a non-empty path.");
  }
  let absolute;
  if (isAbsolute(targetPath)) {
    absolute = resolve(targetPath);
  } else {
    const fromProcess = resolve(targetPath);
    absolute =
      relativeInsideRoot(rootInfo.requestedRoot, fromProcess) === null
        ? resolve(rootInfo.requestedRoot, targetPath)
        : fromProcess;
  }
  const rel = relativeInsideRoot(rootInfo.requestedRoot, absolute);
  if (rel === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      "Refusing to read storage outside the project directory.",
    );
  }
  if (rel === "") {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      "Project read target cannot be the project root.",
    );
  }
  const segments = rel.split(sep);
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw storageFailure("STORAGE_PATH_INVALID", "Storage path contains an invalid segment.");
    }
  }
  return {
    targetAbs: absolute,
    rel,
    segments,
    label: segments.join("/"),
  };
}

async function readProjectFileBuffer(root, targetPath) {
  const rootInfo = await resolveProjectReadRoot(root);
  const target = resolveProjectReadTarget(rootInfo, targetPath);
  return readValidatedProjectFileBuffer(rootInfo, target);
}

async function readProjectFileSafe(root, targetPath, { encoding = null } = {}) {
  const buffer = await readProjectFileBuffer(root, targetPath);
  return encoding ? buffer.toString(encoding) : buffer;
}

async function readStorageFile(root, targetPath, { encoding = null, hooks = null } = {}) {
  const buffer = await readStorageFileBuffer(root, targetPath, hooks);
  return encoding ? buffer.toString(encoding) : buffer;
}

async function readStorageDirectory(root, directoryPath, { withFileTypes = false } = {}) {
  const rootInfo = await resolveStorageReadRoot(root);
  const target = resolveStorageReadTarget(rootInfo, directoryPath);
  const identities = await validateReadDirectoryChain(rootInfo, target.segments);
  let entries;
  try {
    entries = withFileTypes
      ? await readdir(target.targetAbs, { withFileTypes: true })
      : await readdir(target.targetAbs);
  } catch (error) {
    if (error.code === "ENOENT") throw missingStorageError(target.label);
    throw storageFailure(
      "STORAGE_READ_FAILED",
      `Could not read storage directory ${target.label} (${error.code ?? "read error"}).`,
      error,
    );
  }
  await revalidateReadDirectoryChain(rootInfo, target.segments, identities);
  return entries;
}

async function removeFile(root, targetPath, options = {}) {
  const { force = true, hooks = null, boundaryPath = null } = options;
  await assertActiveLockOwnership();
  const rootInfo = await resolveSafeRoot(root);
  const { targetAbs, rel } = resolveSafeTarget(rootInfo, targetPath, boundaryPath);
  if (rel === "") {
    throw storageFailure("STORAGE_UNSAFE_TARGET", "Storage target cannot be the project root.");
  }
  const parentCheck = await validateExistingParents(rootInfo, targetAbs, rel);
  if (!parentCheck.exists) {
    if (force) return false;
    const error = new Error(`File does not exist: ${targetAbs}`);
    error.code = "ENOENT";
    throw error;
  }
  const info = await lstatOptional(targetAbs);
  if (!info) {
    if (force) return false;
    const error = new Error(`File does not exist: ${targetAbs}`);
    error.code = "ENOENT";
    throw error;
  }
  if (info.isDirectory()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Refusing to remove a directory with removeFile: ${targetAbs}`,
    );
  }
  if (!info.isSymbolicLink() && !info.isFile()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Storage target is not a regular file: ${targetAbs}`,
    );
  }
  await hooks?.beforeRemove?.({ targetPath: targetAbs });
  await validateDirectoryPrefix(rootInfo, rel.split(sep).slice(0, -1), parentCheck.identities);
  const afterInfo = await lstatOptional(targetAbs);
  if (!afterInfo) {
    if (force) return false;
    const error = new Error(`File does not exist: ${targetAbs}`);
    error.code = "ENOENT";
    throw error;
  }
  if (afterInfo.isDirectory()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Refusing to remove a directory with removeFile: ${targetAbs}`,
    );
  }
  await assertActiveLockOwnership();
  await unlink(targetAbs);
  return true;
}

async function assertSafeDirectory(rootInfo, directory, expectedIdentity) {
  const info = await lstatOptional(directory);
  if (!info) return null;
  if (info.isSymbolicLink()) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Refusing to follow symbolic link in storage path: ${directory}`,
    );
  }
  if (!info.isDirectory()) {
    throw storageFailure("STORAGE_UNSAFE_TARGET", `Storage path is not a directory: ${directory}`);
  }
  if (!sameIdentity(info, expectedIdentity)) {
    throw storageFailure(
      "STORAGE_PATH_CHANGED",
      `Storage directory changed during the operation: ${directory}`,
    );
  }
  let resolved;
  try {
    resolved = await realpath(directory);
  } catch (error) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Could not resolve storage directory ${directory}: ${error.message}`,
      error,
    );
  }
  if (relativeInsideRoot(rootInfo.realRoot, resolved) === null) {
    throw storageFailure(
      "STORAGE_PATH_ESCAPE",
      `Storage directory resolves outside the project: ${directory}`,
    );
  }
  return info;
}

async function removeDirectoryContents(rootInfo, directory, expectedIdentity, hooks = null) {
  const currentInfo = await assertSafeDirectory(rootInfo, directory, expectedIdentity);
  if (!currentInfo) return;
  const entries = await readdir(directory);
  await assertSafeDirectory(rootInfo, directory, expectedIdentity);
  for (const entry of entries) {
    await assertSafeDirectory(rootInfo, directory, expectedIdentity);
    const entryPath = join(directory, entry);
    await hooks?.beforeRemoveEntry?.({ directory, entry, path: entryPath });
    await assertSafeDirectory(rootInfo, directory, expectedIdentity);
    const info = await lstatOptional(entryPath);
    if (!info) continue;
    await assertActiveLockOwnership();
    if (info.isSymbolicLink()) {
      await unlink(entryPath).catch(() => {});
      continue;
    }
    if (info.isDirectory()) {
      const entryIdentity = identityOf(info);
      await removeDirectoryContents(rootInfo, entryPath, entryIdentity, hooks);
      await assertSafeDirectory(rootInfo, directory, expectedIdentity);
      const entryAfter = await lstatOptional(entryPath);
      if (
        !entryAfter ||
        entryAfter.isSymbolicLink() ||
        !entryAfter.isDirectory() ||
        !sameIdentity(entryAfter, entryIdentity)
      ) {
        throw storageFailure(
          "STORAGE_PATH_CHANGED",
          `Storage directory changed during removal: ${entryPath}`,
        );
      }
      await rmdir(entryPath);
    } else {
      await unlink(entryPath);
    }
  }
}

async function removeDirectory(root, targetPath, options = {}) {
  const { force = true, hooks = null, boundaryPath = null } = options;
  await assertActiveLockOwnership();
  const rootInfo = await resolveSafeRoot(root);
  const { targetAbs, rel } = resolveSafeTarget(rootInfo, targetPath, boundaryPath);
  if (rel === "") {
    throw storageFailure("STORAGE_UNSAFE_TARGET", "Storage target cannot be the project root.");
  }
  const parentCheck = await validateExistingParents(rootInfo, targetAbs, rel);
  if (!parentCheck.exists) {
    if (force) return false;
    const error = new Error(`Directory does not exist: ${targetAbs}`);
    error.code = "ENOENT";
    throw error;
  }
  const info = await lstatOptional(targetAbs);
  if (!info) {
    if (force) return false;
    const error = new Error(`Directory does not exist: ${targetAbs}`);
    error.code = "ENOENT";
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw storageFailure(
      "STORAGE_SYMLINK_BLOCKED",
      `Refusing to remove a directory through symbolic link: ${targetAbs}`,
    );
  }
  if (!info.isDirectory()) {
    throw storageFailure(
      "STORAGE_UNSAFE_TARGET",
      `Storage target is not a directory: ${targetAbs}`,
    );
  }
  const identity = identityOf(info);
  await hooks?.beforeRemoveDirectory?.({ targetPath: targetAbs });
  await validateDirectoryPrefix(rootInfo, rel.split(sep).slice(0, -1), parentCheck.identities);
  await assertSafeDirectory(rootInfo, targetAbs, identity);
  await removeDirectoryContents(rootInfo, targetAbs, identity, hooks);
  await assertSafeDirectory(rootInfo, targetAbs, identity);
  await assertActiveLockOwnership();
  await rmdir(targetAbs);
  return true;
}

function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readLockRecord(lockPath) {
  return (async () => {
    let info;
    try {
      info = await lstat(lockPath);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      return { info, meta: null, unsafe: true };
    }
    let text = null;
    try {
      text = await readFile(lockPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      text = null;
    }
    let meta = null;
    if (typeof text === "string") {
      const trimmed = text.trim();
      if (/^\d+$/.test(trimmed)) {
        meta = {
          legacy: true,
          pid: Number(trimmed),
          hostname: hostname(),
        };
      } else if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed;
          }
        } catch {
          meta = null;
        }
      }
    }
    return { info, meta, unsafe: false };
  })();
}

function lockIsStale(record, staleMs, now = Date.now()) {
  if (!record) return true;
  if (record.unsafe) return true;
  const age = now - record.info.mtimeMs;
  const meta = record.meta;
  if (!meta || typeof meta !== "object") {
    return age > staleMs;
  }
  const recordHost =
    typeof meta.hostname === "string" ? meta.hostname : typeof meta.host === "string" ? meta.host : null;
  const sameHost = recordHost === null || recordHost === hostname();
  if (sameHost && Number.isInteger(meta.pid) && meta.pid > 0) {
    return !lockOwnerAlive(meta.pid);
  }
  if (age > staleMs) return true;
  return false;
}

function lockBaseParts(lockPath) {
  const directory = dirname(lockPath);
  const base = basename(lockPath);
  return {
    directory,
    base,
    ticketPrefix: `${base}.ticket-`,
    choosingPrefix: `${base}.choosing-`,
  };
}

async function loadLockContenders(lockPath, staleMs) {
  const { directory, ticketPrefix, choosingPrefix } = lockBaseParts(lockPath);
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const contenders = [];
  for (const file of files) {
    let kind = null;
    let prefix = null;
    if (file.startsWith(ticketPrefix)) {
      kind = "ticket";
      prefix = ticketPrefix;
    } else if (file.startsWith(choosingPrefix)) {
      kind = "choosing";
      prefix = choosingPrefix;
    } else {
      continue;
    }
    const recordPath = join(directory, file);
    let record = null;
    try {
      record = await readLockRecord(recordPath);
    } catch {
      record = null;
    }
    if (!record) continue;
    if (lockIsStale(record, staleMs)) {
      await unlink(recordPath).catch(() => {});
      continue;
    }
    const token = file.slice(prefix.length);
    const meta = record.meta && typeof record.meta === "object" ? record.meta : null;
    const validMeta = Boolean(meta && meta.token === token);
    contenders.push({
      kind,
      path: recordPath,
      token,
      validMeta,
      ticket:
        validMeta && Number.isSafeInteger(meta.ticket) && meta.ticket > 0 ? meta.ticket : null,
    });
  }
  return contenders;
}

async function writeUniqueLockRecord(recordPath, meta) {
  const handle = await open(recordPath, "wx", PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(JSON.stringify(meta), "utf8");
    await handle.sync();
    if (process.platform !== "win32") await handle.chmod(PRIVATE_FILE_MODE);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(recordPath).catch(() => {});
    throw error;
  }
}

async function verifyLeaseOwnership(lease) {
  if (!lease || lease.lost) {
    throw storageFailure(
      "STORAGE_LOCK_LOST",
      "Storage lock ownership was lost; the operation was stopped.",
    );
  }
  for (const lockFile of [lease.ticketPath, lease.lockPath]) {
    let record = null;
    try {
      record = await readLockRecord(lockFile);
    } catch {
      record = null;
    }
    if (!record || record.unsafe || record.meta?.token !== lease.token) {
      lease.lost = true;
      throw storageFailure(
        "STORAGE_LOCK_LOST",
        "Storage lock ownership was lost; the operation was stopped.",
      );
    }
  }
}

async function tryCreateMarker(lockPath, meta, staleMs) {
  try {
    const handle = await open(lockPath, "wx", PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(JSON.stringify(meta), "utf8");
      await handle.sync();
      if (process.platform !== "win32") await handle.chmod(PRIVATE_FILE_MODE);
      return handle;
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw error;
    }
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  let record = null;
  try {
    record = await readLockRecord(lockPath);
  } catch {
    record = null;
  }
  if (record && lockIsStale(record, staleMs)) {
    await unlink(lockPath).catch(() => {});
  }
  return null;
}

async function acquireStorageLease({ lockPath, waitMs, staleMs, pollMs, rootKey, message }) {
  const token = randomUUID();
  const { directory, ticketPrefix, choosingPrefix } = lockBaseParts(lockPath);
  const ticketPath = join(directory, `${ticketPrefix}${token}`);
  const choosingPath = join(directory, `${choosingPrefix}${token}`);
  const deadline = Date.now() + waitMs;
  const timeoutError = () => {
    const error = new Error(
      typeof message === "string" && message
        ? message
        : "Timed out waiting to update task storage.",
    );
    error.code = "STORAGE_LOCK_TIMEOUT";
    return error;
  };
  let ticketHandle = null;
  let choosingHandle = null;
  let markerHandle = null;
  let choosingExists = false;
  let ticketExists = false;

  try {
    const choosingMeta = {
      version: LOCK_RECORD_VERSION,
      kind: "choosing",
      token,
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    choosingHandle = await writeUniqueLockRecord(choosingPath, choosingMeta);
    choosingExists = true;
    await choosingHandle.close();
    choosingHandle = null;

    const initialContenders = await loadLockContenders(lockPath, staleMs);
    let maxTicket = 0;
    for (const contender of initialContenders) {
      if (contender.kind === "ticket" && contender.ticket !== null && contender.ticket > maxTicket) {
        maxTicket = contender.ticket;
      }
    }
    const ticketNumber = maxTicket + 1;
    const ticketMeta = {
      version: LOCK_RECORD_VERSION,
      kind: "ticket",
      token,
      ticket: ticketNumber,
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    ticketHandle = await writeUniqueLockRecord(ticketPath, ticketMeta);
    ticketExists = true;
    await unlink(choosingPath).catch(() => {});
    choosingExists = false;

    while (true) {
      const contenders = await loadLockContenders(lockPath, staleMs);
      const ownTicket = contenders.find(
        (contender) => contender.kind === "ticket" && contender.token === token,
      );
      if (!ownTicket || !ownTicket.validMeta) {
        throw storageFailure(
          "STORAGE_LOCK_LOST",
          "Storage lock ownership was lost before the operation started.",
        );
      }
      const choosingBlocked = contenders.some(
        (contender) => contender.kind === "choosing" && contender.token !== token,
      );
      const ticketBlocked = contenders.some((contender) => {
        if (contender.kind !== "ticket" || contender.token === token) return false;
        if (!contender.validMeta || contender.ticket === null) return true;
        return (
          contender.ticket < ticketNumber ||
          (contender.ticket === ticketNumber && contender.token < token)
        );
      });
      if (!choosingBlocked && !ticketBlocked) break;
      if (Date.now() >= deadline) throw timeoutError();
      await sleep(pollMs);
    }

    const markerMeta = {
      version: LOCK_RECORD_VERSION,
      kind: "marker",
      token,
      ticket: ticketNumber,
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    while (!markerHandle) {
      markerHandle = await tryCreateMarker(lockPath, markerMeta, staleMs);
      if (markerHandle) break;
      const ticketRecord = await readLockRecord(ticketPath).catch(() => null);
      if (!ticketRecord || ticketRecord.meta?.token !== token) {
        throw storageFailure(
          "STORAGE_LOCK_LOST",
          "Storage lock ownership was lost before the operation started.",
        );
      }
      if (Date.now() >= deadline) throw timeoutError();
      await sleep(pollMs);
    }

    const lease = {
      version: LOCK_RECORD_VERSION,
      token,
      lockPath,
      ticketPath,
      rootKey,
      lost: false,
      heartbeat: null,
    };
    const heartbeatMs = Math.max(
      50,
      Math.min(1000, Math.floor(Math.max(staleMs, 150) / 3)),
    );
    let heartbeatBusy = false;
    lease.heartbeat = setInterval(() => {
      if (lease.lost || heartbeatBusy) return;
      heartbeatBusy = true;
      (async () => {
        try {
          await verifyLeaseOwnership(lease);
          const now = new Date();
          await Promise.all([ticketHandle.utimes(now, now), markerHandle.utimes(now, now)]);
        } catch {
          lease.lost = true;
        } finally {
          heartbeatBusy = false;
        }
      })();
    }, heartbeatMs);
    lease.heartbeat.unref?.();
    return { lease, ticketHandle, markerHandle };
  } catch (error) {
    if (choosingHandle) await choosingHandle.close().catch(() => {});
    if (choosingExists) await unlink(choosingPath).catch(() => {});
    if (markerHandle) {
      await markerHandle.close().catch(() => {});
      const markerRecord = await readLockRecord(lockPath).catch(() => null);
      if (markerRecord?.meta?.token === token) {
        await unlink(lockPath).catch(() => {});
      }
    }
    if (ticketHandle) await ticketHandle.close().catch(() => {});
    if (ticketExists) await unlink(ticketPath).catch(() => {});
    throw error;
  }
}

async function releaseStorageLease(lease, ticketHandle, markerHandle) {
  if (lease?.heartbeat) clearInterval(lease.heartbeat);
  await ticketHandle?.close().catch(() => {});
  await markerHandle?.close().catch(() => {});
  if (!lease) return;
  try {
    const markerRecord = await readLockRecord(lease.lockPath);
    if (
      markerRecord &&
      !markerRecord.unsafe &&
      markerRecord.meta &&
      markerRecord.meta.token === lease.token
    ) {
      await unlink(lease.lockPath).catch(() => {});
    }
  } catch {
    // Never remove a marker that cannot be verified as this lease.
  }
  await unlink(lease.ticketPath).catch(() => {});
}

async function withStorageLock(cwd, action, options = {}) {
  const waitMs = Number.isFinite(options.waitMs)
    ? options.waitMs
    : Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : Number.isFinite(options.waitTimeoutMs)
        ? options.waitTimeoutMs
        : DEFAULT_LOCK_WAIT_MS;
  const staleMs = Number.isFinite(options.staleMs)
    ? options.staleMs
    : Number.isFinite(options.staleTimeoutMs)
      ? options.staleTimeoutMs
      : DEFAULT_LOCK_STALE_MS;
  const pollMs =
    Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : DEFAULT_LOCK_POLL_MS;
  const requestedRoot = resolve(cwd);
  const rootKey = await canonicalStorageLockKey(requestedRoot);
  const lockPath = options.lockPath
    ? resolve(options.lockPath)
    : await storageLockPathFromCanonical(rootKey);
  const { lease, ticketHandle, markerHandle } = await acquireStorageLease({
    lockPath,
    waitMs,
    staleMs,
    pollMs,
    rootKey,
    message: options.message,
  });
  const parentLeases = activeLockContext.getStore() ?? [];
  try {
    return await activeLockContext.run([...parentLeases, lease], action);
  } finally {
    await releaseStorageLease(lease, ticketHandle, markerHandle);
  }
}

async function storageLockPathFromCanonical(canonical) {
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return join(tmpdir(), `agent-qa-task-${key}.lock`);
}
const writeFileAtomic = writeAtomically;
const writeFileExclusive = writeExclusively;
const ensureSafeDirectory = ensureDirectory;
const removeFileSafe = removeFile;
const removeDirectorySafe = removeDirectory;
// __SAFE_STORAGE_RUNTIME_END__

export {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  DEFAULT_LOCK_WAIT_MS,
  DEFAULT_LOCK_STALE_MS,
  canonicalProjectRoot,
  createDirectoryExclusive,
  ensureSafeDirectory,
  isStorageSafetyError,
  readProjectFileSafe,
  readStorageDirectory,
  readStorageFile,
  removeFileSafe,
  removeDirectorySafe,
  storageLockPath,
  withStorageLock,
  writeFileAtomic,
  writeFileExclusive,
};
