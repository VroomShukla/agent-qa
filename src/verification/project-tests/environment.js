import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join, posix as pathPosix, win32 as pathWin32 } from "node:path";
import { redactSecrets } from "../redact.js";

const SAFE_ENVIRONMENT_KEYS = new Set([
  "path",
  "pathext",
  "home",
  "userprofile",
  "tmp",
  "temp",
  "tmpdir",
  "systemroot",
  "windir",
  "comspec",
  "lang",
  "lc_all",
  "lc_ctype",
  "tz",
  "node_env",
]);

const SENSITIVE_ENVIRONMENT_PATTERN =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|password|passwd|credential)/i;

function getEnvironmentEntry(env, name) {
  if (!env || typeof env !== "object" || typeof name !== "string") return null;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return { key, value };
  }
  return null;
}

export function getEnvironmentValue(env, name) {
  return getEnvironmentEntry(env, name)?.value;
}

export function isSensitiveEnvironmentName(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (SAFE_ENVIRONMENT_KEYS.has(name.toLowerCase())) return false;
  return SENSITIVE_ENVIRONMENT_PATTERN.test(name);
}

export function buildTestEnvironment({ env = process.env, additionalEnv = [] } = {}) {
  const parent = env && typeof env === "object" ? env : {};
  const childEnv = {};
  const passedKeys = new Set();
  const addedKeys = new Set();

  for (const [key, value] of Object.entries(parent)) {
    if (typeof value !== "string") continue;
    const lower = key.toLowerCase();
    if (!SAFE_ENVIRONMENT_KEYS.has(lower) || addedKeys.has(lower)) continue;
    childEnv[key] = value;
    passedKeys.add(key);
    addedKeys.add(lower);
  }

  const additionalApproved = [];
  const missingAdditional = [];
  const seenAdditional = new Set();
  for (const requestedName of Array.isArray(additionalEnv) ? additionalEnv : []) {
    if (typeof requestedName !== "string" || requestedName.length === 0) continue;
    const normalized = requestedName.toLowerCase();
    if (seenAdditional.has(normalized)) continue;
    seenAdditional.add(normalized);
    const entry = getEnvironmentEntry(parent, requestedName);
    if (!entry || typeof entry.value !== "string") {
      missingAdditional.push(requestedName);
      continue;
    }
    const entryLower = entry.key.toLowerCase();
    if (!addedKeys.has(entryLower)) {
      childEnv[entry.key] = entry.value;
      passedKeys.add(entry.key);
      addedKeys.add(entryLower);
    }
    additionalApproved.push(requestedName);
  }

  return {
    env: childEnv,
    passedNames: [...passedKeys].sort((left, right) => left.localeCompare(right)),
    additionalApproved: [...new Set(additionalApproved)],
    missingAdditional: [...new Set(missingAdditional)],
  };
}

export function collectSensitiveEnvironmentValues(env = process.env, additionalEnv = []) {
  const values = new Set();
  if (env && typeof env === "object") {
    for (const [name, value] of Object.entries(env)) {
      if (
        typeof value === "string" &&
        value.length >= 6 &&
        isSensitiveEnvironmentName(name)
      ) {
        values.add(value);
      }
    }
  }
  for (const name of Array.isArray(additionalEnv) ? additionalEnv : []) {
    const value = getEnvironmentValue(env, name);
    if (typeof value === "string" && value.length >= 4) values.add(value);
  }
  return [...values].sort((left, right) => right.length - left.length);
}

export function redactCapturedText(
  text,
  { env = process.env, additionalEnv = [], extraSecrets = [] } = {},
) {
  if (typeof text !== "string" || text.length === 0) return typeof text === "string" ? text : "";
  let result = text;
  const secrets = new Set([
    ...collectSensitiveEnvironmentValues(env, additionalEnv),
    ...(Array.isArray(extraSecrets) ? extraSecrets : []),
  ]);
  const ordered = [...secrets]
    .filter((secret) => typeof secret === "string" && secret.length >= 4)
    .sort((left, right) => right.length - left.length);
  for (const secret of ordered) {
    result = result.split(secret).join("[REDACTED]");
  }
  return redactSecrets(result);
}

function platformPath(platform) {
  return platform === "win32" ? pathWin32 : pathPosix;
}

export async function resolveExecutableOnPath(
  command,
  { platform = process.platform, env = process.env } = {},
) {
  if (typeof command !== "string" || !/^[A-Za-z0-9._-]+$/.test(command)) return null;
  const pathValue = getEnvironmentValue(env, "PATH");
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;
  const pathTools = platformPath(platform);
  const separator = platform === "win32" ? ";" : ":";
  const directories = pathValue
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0 && pathTools.isAbsolute(entry));

  const supportedWindowsExtensions = new Set([".com", ".exe", ".bat", ".cmd"]);
  const extensions =
    platform === "win32" && !pathTools.extname(command)
      ? (getEnvironmentValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((entry) => entry.trim())
          .filter((entry) => supportedWindowsExtensions.has(entry.toLowerCase()))
      : [""];
  if (extensions.length === 0) extensions.push(".COM", ".EXE", ".BAT", ".CMD");
  const names = [];
  for (const extension of extensions) {
    for (const candidateExt of new Set([extension, extension.toLowerCase()])) {
      const name = `${command}${candidateExt}`;
      if (!names.includes(name)) names.push(name);
    }
  }

  for (const directory of directories) {
    for (const name of names) {
      const candidate = pathTools.join(directory, name);
      let info;
      try {
        info = await stat(candidate);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      if (platform !== "win32") {
        try {
          await access(candidate, fsConstants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return null;
}

export async function resolvePackageManagerExecutable(
  packageManager,
  options = {},
) {
  return resolveExecutableOnPath(packageManager, options);
}

function quoteWindowsCommandArgument(value) {
  if (typeof value !== "string" || /[\r\n"]/.test(value)) {
    throw new Error("Unsafe argument for the Windows command wrapper.");
  }
  if (/^[A-Za-z0-9:._/-]+$/.test(value)) return value;
  if (/[&|<>^%!()]/.test(value)) {
    throw new Error("Unsafe argument for the Windows command wrapper.");
  }
  return `"${value}"`;
}

function quoteWindowsExecutablePath(value) {
  if (typeof value !== "string" || value.includes('"') || /[\r\n]/.test(value)) {
    throw new Error("Unsafe executable path for the Windows command wrapper.");
  }
  return /[\s&()^|<>]/.test(value) ? `"${value}"` : value;
}

export function buildSpawnInvocation({
  targetPath,
  args,
  platform = process.platform,
  env = process.env,
}) {
  if (typeof targetPath !== "string" || targetPath.length === 0) {
    throw new Error("A test executable path is required.");
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("Test command arguments must be strings.");
  }

  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(targetPath)) {
    const systemRoot = getEnvironmentValue(env, "SystemRoot") || getEnvironmentValue(env, "windir");
    const comspec =
      getEnvironmentValue(env, "ComSpec") ||
      (typeof systemRoot === "string" && systemRoot.length > 0
        ? pathWin32.join(systemRoot, "System32", "cmd.exe")
        : "cmd.exe");
    const commandLine = [
      quoteWindowsExecutablePath(targetPath),
      ...args.map(quoteWindowsCommandArgument),
    ].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
      wrapper: "cmd.exe",
      targetPath,
    };
  }

  return {
    command: targetPath,
    args: [...args],
    shell: false,
    windowsVerbatimArguments: false,
    wrapper: null,
    targetPath,
  };
}
