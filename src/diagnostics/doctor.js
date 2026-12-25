import { constants as fsConstants, readFileSync } from "node:fs";
import { access, lstat, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseCommandArgs } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import { safeEndpointDisplay } from "../cli/endpoints.js";
import { writeJson } from "../cli/errors.js";
import { doctorHelpText, getUsage } from "../cli/help.js";
import { isPromptCaptureEnabled, readProjectConfig } from "../config.js";
import { projectDirectories } from "../init.js";
import { readStorageFile } from "../storage/safe-storage.js";
import { collectIntegrationDoctorResult } from "../integrations/doctor.js";
import { getProvider } from "../requirements/providers/index.js";

const packageJsonUrl = new URL("../../package.json", import.meta.url);
const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8"));

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MAX_SCAN_FILES = 2000;
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_LISTED_PROBLEMS = 10;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeComparablePath(value) {
  let result = resolve(value);
  if (process.platform === "win32") {
    result = result.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/i, "");
    result = result.toLowerCase();
  }
  return result;
}

function relativeLabel(root, path) {
  const rel = relative(root, path);
  if (!rel) return ".";
  return rel.split(sep).join("/");
}

function insideRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function endpointProblem(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return "Endpoint is not a valid URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "Endpoint must start with http:// or https://.";
  }
  if (url.username || url.password) {
    return "Endpoint URL contains credentials. Credentials are not stored in project configuration.";
  }
  if (url.search || url.hash) {
    return "Endpoint URL contains a query string or fragment.";
  }
  return null;
}

function summarizeProblems(problems) {
  const listed = problems.slice(0, MAX_LISTED_PROBLEMS).join(", ");
  const more = problems.length > MAX_LISTED_PROBLEMS ? `, and ${problems.length - MAX_LISTED_PROBLEMS} more` : "";
  return `${listed}${more}`;
}

async function inspectStorageDirectory({
  root,
  rootReal,
  directoryPath,
  id,
  label,
  missingLevel,
}) {
  let info;
  try {
    info = await lstat(directoryPath);
  } catch (error) {
    const missingTarget = label ? `.agent-qa/${label}` : ".agent-qa";
    if (error.code === "ENOENT") {
      return {
        id,
        ok: false,
        level: missingLevel,
        message: `Storage directory is missing: ${missingTarget}`,
        hint: "Run 'veriqo init' or 'veriqo setup' to create missing storage directories.",
        details: { path: missingTarget, exists: false },
      };
    }
    return {
      id,
      ok: false,
      level: "error",
      message: `Could not inspect storage directory ${missingTarget}: ${error.code ?? "read error"}`,
      details: { path: missingTarget },
    };
  }
  const target = label ? `.agent-qa/${label}` : ".agent-qa";
  if (info.isSymbolicLink()) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Storage path is a symbolic link or junction: ${target}`,
      hint: "Veriqo storage must stay inside the project as real directories. Replace the link with a local directory.",
      details: { path: target, symlink: true },
    };
  }
  if (!info.isDirectory()) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Storage path is not a directory: ${target}`,
      hint: "Remove or rename the conflicting file, then run 'veriqo init' or 'veriqo setup'.",
      details: { path: target },
    };
  }
  let targetReal;
  try {
    targetReal = await realpath(directoryPath);
  } catch (error) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Could not resolve storage path ${target}: ${error.code ?? "read error"}`,
      details: { path: target },
    };
  }
  if (!insideRoot(rootReal, targetReal)) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Storage path resolves outside the project: ${target}`,
      hint: "Veriqo storage must stay inside the project directory.",
      details: { path: target },
    };
  }
  let writable = true;
  try {
    await access(directoryPath, fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    writable = false;
  }
  if (!writable) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Storage directory is not readable and writable: ${target}`,
      hint: "Check directory permissions for the current user.",
      details: { path: target, writable: false },
    };
  }
  return {
    id,
    ok: true,
    level: "info",
    message: `Storage directory is available and read-write: ${target}`,
    details: { path: target, writable: true },
  };
}

async function inspectStorageFile({ rootReal, filePath, label }) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, ok: false };
    return { exists: true, ok: false, reason: "unreadable", errorCode: error.code ?? "read error" };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { exists: true, ok: false, reason: info.isSymbolicLink() ? "link" : "not-file" };
  }
  if (Number(info.nlink) > 1) {
    return { exists: true, ok: false, reason: "hard-link" };
  }
  let targetReal;
  try {
    targetReal = await realpath(filePath);
  } catch (error) {
    return { exists: true, ok: false, reason: "unreadable", errorCode: error.code ?? "read error" };
  }
  if (!insideRoot(rootReal, targetReal)) {
    return { exists: true, ok: false, reason: "outside" };
  }
  return { exists: true, ok: true, label };
}

function unsafeStorageReadError(storageRoot) {
  const details = storageRoot.details ?? {};
  if (details.symlink) {
    return "Could not read .agent-qa/config.json because .agent-qa is a symbolic link or junction.";
  }
  if (details.exists === false) return null;
  if (/outside the project/i.test(storageRoot.message)) {
    return "Could not read .agent-qa/config.json because .agent-qa resolves outside the project.";
  }
  if (/not a directory/i.test(storageRoot.message)) {
    return "Could not read .agent-qa/config.json because .agent-qa is not a directory.";
  }
  return "Could not read .agent-qa/config.json because .agent-qa is not a safe storage directory.";
}

function configFileReadError(file) {
  if (file.reason === "hard-link") {
    return "Could not read .agent-qa/config.json because it has more than one hard link.";
  }
  if (file.reason === "link" || file.reason === "not-file") {
    return "Could not read .agent-qa/config.json because it is not a regular file.";
  }
  if (file.reason === "outside") {
    return "Could not read .agent-qa/config.json because it resolves outside the project.";
  }
  return `Could not read .agent-qa/config.json (${file.errorCode ?? "read error"}).`;
}

function gitIgnoreFileReadError(file) {
  if (file.reason === "hard-link") {
    return ".agent-qa/.gitignore has more than one hard link.";
  }
  if (file.reason === "link" || file.reason === "not-file") {
    return ".agent-qa/.gitignore is not a regular file.";
  }
  if (file.reason === "outside") {
    return ".agent-qa/.gitignore resolves outside the project.";
  }
  return `Could not read .agent-qa/.gitignore: ${file.errorCode ?? "read error"}`;
}

async function scanAgentQaStorage(root) {
  const agentQaDir = join(root, ".agent-qa");
  const problems = {
    malformedJson: [],
    tempFiles: [],
    symlinks: [],
    hardLinks: [],
    unreadable: [],
    jsonFiles: 0,
    scannedFiles: 0,
    truncated: false,
    skipped: false,
  };
  let rootInfo;
  try {
    rootInfo = await lstat(agentQaDir);
  } catch {
    return { ...problems, skipped: true };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { ...problems, skipped: true };
  }
  const visitedDirectories = new Set();

  async function visit(directory) {
    if (visitedDirectories.has(directory)) return;
    visitedDirectories.add(directory);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      problems.unreadable.push(relativeLabel(root, directory));
      return;
    }
    for (const entry of entries) {
      if (problems.scannedFiles >= MAX_SCAN_FILES) {
        problems.truncated = true;
        return;
      }
      const fullPath = join(directory, entry.name);
      const rel = relativeLabel(root, fullPath);
      if (entry.isSymbolicLink()) {
        problems.symlinks.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      problems.scannedFiles += 1;
      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        problems.unreadable.push(rel);
        continue;
      }
      if (Number(info.nlink) > 1) {
        problems.hardLinks.push(rel);
        continue;
      }
      if (/\.tmp$/i.test(entry.name)) {
        problems.tempFiles.push(rel);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      if (rel === ".agent-qa/config.json") continue;
      problems.jsonFiles += 1;
      if (info.size > MAX_JSON_BYTES) continue;
      let text;
      try {
        text = await readStorageFile(root, fullPath, { encoding: "utf8" });
      } catch {
        problems.unreadable.push(rel);
        continue;
      }
      try {
        JSON.parse(text);
      } catch {
        problems.malformedJson.push(rel);
      }
    }
  }

  await visit(agentQaDir);
  return problems;
}

function providerCheck({ id, label, section, configureHint, env = process.env }) {
  if (!isPlainObject(section) || typeof section.provider !== "string" || !section.provider.trim()) {
    return {
      id,
      ok: false,
      level: "warning",
      message: `${label} AI provider is not configured.`,
      hint: `Run '${configureHint}' to configure it.`,
      details: { configured: false },
    };
  }
  const providerId = section.provider.trim().toLowerCase();
  const provider = getProvider(providerId);
  if (!provider) {
    return {
      id,
      ok: false,
      level: "error",
      message: `Unknown ${label} AI provider: ${providerId}.`,
      hint: `Run '${configureHint}' with a supported provider.`,
      details: { provider: providerId },
    };
  }
  const model = typeof section.model === "string" ? section.model.trim() : "";
  if (!model) {
    return {
      id,
      ok: false,
      level: "error",
      message: `${label} AI provider ${provider.name} has no model configured.`,
      hint: `Run '${configureHint}' to set a model.`,
      details: { provider: provider.id },
    };
  }
  const providers = isPlainObject(section.providers) ? section.providers : {};
  const providerConfig = isPlainObject(providers[providerId]) ? providers[providerId] : {};
  const endpoint =
    typeof providerConfig.endpoint === "string" && providerConfig.endpoint.trim()
      ? providerConfig.endpoint.trim()
      : provider.defaultEndpoint ?? null;
  if (endpoint !== null) {
    const problem = endpointProblem(endpoint);
    if (problem) {
      return {
        id,
        ok: false,
        level: "error",
        message: `${label} AI provider endpoint is not valid: ${problem}`,
        hint: `Run '${configureHint}' with a safe endpoint URL.`,
        details: { provider: provider.id, endpoint: safeEndpointDisplay(endpoint, { fallback: null }) },
      };
    }
  }
  const envName = provider.apiKeyEnvVar ?? null;
  const requiresKey = provider.requiresApiKey === true;
  const value = envName ? env?.[envName] : undefined;
  const keySet = typeof value === "string" && value.trim().length > 0;
  const safeEndpoint = safeEndpointDisplay(endpoint, { fallback: null });
  const details = {
    configured: true,
    provider: provider.id,
    model,
    endpoint: safeEndpoint,
    apiKey: envName ? { envVar: envName, set: keySet } : null,
  };
  if (requiresKey && envName && !keySet) {
    return {
      id,
      ok: false,
      level: "warning",
      message: `${label} AI provider is configured (${provider.name}, model ${model}), but ${envName} is not set.`,
      hint: `Set ${envName} in your environment before using ${label.toLowerCase()} AI features.`,
      details,
    };
  }
  if (!requiresKey && safeEndpoint) {
    try {
      const host = new URL(endpoint).hostname;
      if (!LOCAL_HOSTS.has(host)) {
        return {
          id,
          ok: false,
          level: "warning",
          message: `${label} AI provider endpoint is not a local address: ${safeEndpoint}`,
          hint: "Project context will be sent to this server. Use a local endpoint unless this is intentional.",
          details,
        };
      }
    } catch {
      // Endpoint validity was checked above.
    }
  }
  return {
    id,
    ok: true,
    level: "info",
    message: envName && requiresKey
      ? `${label} AI provider is configured (${provider.name}, model ${model}); ${envName} is set.`
      : `${label} AI provider is configured (${provider.name}, model ${model}).`,
    details,
  };
}

function gitCheck(cwd) {
  const result = spawnSync("git", ["--version"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    return {
      id: "git",
      ok: false,
      level: "warning",
      message: "Git is not available. Git change context will be unavailable.",
      hint: "Install Git and make it available on PATH for Git change context.",
      details: { available: false },
    };
  }
  const versionText = String(result.stdout ?? "").trim();
  const repo = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const inWorkTree = repo.status === 0 && String(repo.stdout ?? "").trim() === "true";
  return {
    id: "git",
    ok: true,
    level: "info",
    message: inWorkTree
      ? `Git is available: ${versionText}`
      : `Git is available (${versionText}), but this folder is not inside a Git work tree.`,
    ...(inWorkTree
      ? {}
      : { hint: "Git change context is optional and will be reported as unavailable." }),
    details: { available: true, insideWorkTree: inWorkTree },
  };
}

function playwrightCheck(cwd) {
  const attempts = [];
  try {
    const fromProject = createRequire(join(resolve(cwd), "package.json"));
    const resolved = fromProject.resolve("playwright");
    return {
      id: "playwright",
      ok: true,
      level: "info",
      message: "Playwright is available for browser checks.",
      details: { available: true, source: "project", resolvedPath: resolved },
    };
  } catch (error) {
    attempts.push(error?.code ?? "project-resolve-failed");
  }
  try {
    const fromCli = createRequire(import.meta.url);
    const resolved = fromCli.resolve("playwright");
    return {
      id: "playwright",
      ok: true,
      level: "info",
      message: "Playwright is available for browser checks.",
      details: { available: true, source: "runtime", resolvedPath: resolved },
    };
  } catch (error) {
    attempts.push(error?.code ?? "runtime-resolve-failed");
  }
  return {
    id: "playwright",
    ok: false,
    level: "warning",
    message: "Playwright is not installed. Browser checks are unavailable.",
    hint: "Install Playwright with its Chromium browser in this project to use browser checks.",
    details: { available: false },
  };
}

async function collectIntegrationChecks({ cwd, requestedAgent, config, configError }) {
  const integrationResult = await collectIntegrationDoctorResult({
    cwd,
    requestedAgent,
    config,
    configError,
  });
  const checks = [];
  for (const check of integrationResult.checks) {
    if (check.id === "configuration" || check.id === "prompt-capture") continue;
    let level = check.level;
    let ok = check.ok;
    let message = check.message;
    let hint = null;
    if (check.id === "dedicated-integration" && !check.ok) {
      const configuredName =
        typeof config?.codingAgent?.name === "string" ? config.codingAgent.name : null;
      const customConfiguredAgent = Boolean(configuredName && !integrationResult.integration);
      const customRequestedAgent = Boolean(requestedAgent && !integrationResult.integration);
      if (customConfiguredAgent || customRequestedAgent) {
        level = "warning";
        ok = false;
        message = `${message} Veriqo still works with custom or unknown agents.`;
        hint = "Use a dedicated integration when available, or continue with the custom agent.";
      }
    }
    if (check.id === "hooks-registered" || check.id === "hook-runtime-current" || check.id === "self-test") {
      if (!ok) hint = "Run 'veriqo integrations install' to install or repair the integration.";
    }
    if (check.id === "configured-agent" && !ok) {
      hint = "Use the saved agent, or run 'veriqo setup --agent <name>' to change it.";
    }
    checks.push({
      id: `integration-${check.id}`,
      ok: Boolean(ok),
      level,
      message,
      ...(hint ? { hint } : {}),
    });
  }
  return checks;
}

export async function collectDoctorResult({
  cwd = process.cwd(),
  requestedAgent = null,
  env = process.env,
  now = () => new Date(),
} = {}) {
  const root = resolve(cwd);
  let rootReal = root;
  try {
    rootReal = await realpath(root);
  } catch {
    // Configuration checks below report an inaccessible project root.
  }
  const nodeMajor = Number.parseInt(String(process.versions.node ?? "").split(".")[0], 10);
  const checks = [];
  const addCheck = (check) => {
    checks.push(check);
  };

  addCheck({
    id: "runtime",
    ok: Number.isFinite(nodeMajor) && nodeMajor >= 24,
    level: Number.isFinite(nodeMajor) && nodeMajor >= 24 ? "info" : "error",
    message:
      Number.isFinite(nodeMajor) && nodeMajor >= 24
        ? `Node.js ${process.version} is supported.`
        : `Node.js ${process.version} is not supported. Node.js 24 or newer is required.`,
    ...(Number.isFinite(nodeMajor) && nodeMajor >= 24
      ? {}
      : { hint: "Install Node.js 24 or newer and run Veriqo again." }),
    details: { nodeVersion: process.version, requiredMajor: 24 },
  });

  const agentQaDir = join(root, ".agent-qa");
  const storageRoot = await inspectStorageDirectory({
    root,
    rootReal,
    directoryPath: agentQaDir,
    id: "storage-root",
    label: "",
    missingLevel: "error",
  });

  let config = null;
  let configError = null;
  if (!storageRoot.ok) {
    configError = unsafeStorageReadError(storageRoot);
  } else {
    const configFile = await inspectStorageFile({
      rootReal,
      filePath: join(agentQaDir, "config.json"),
      label: ".agent-qa/config.json",
    });
    if (!configFile.exists) {
      config = null;
    } else if (!configFile.ok) {
      configError = configFileReadError(configFile);
    } else {
      try {
        config = await readProjectConfig(root);
      } catch (error) {
        const code =
          typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
        configError = code
          ? `Could not read .agent-qa/config.json (${code}).`
          : "Could not read .agent-qa/config.json. The file is not valid JSON.";
      }
    }
  }
  if (configError) {
    addCheck({
      id: "configuration",
      ok: false,
      level: "error",
      message: configError,
      hint: "Fix or remove the invalid configuration, then run 'veriqo init' or 'veriqo setup'.",
    });
  } else if (!config) {
    addCheck({
      id: "configuration",
      ok: false,
      level: "error",
      message: "Veriqo is not initialized in this project. .agent-qa/config.json was not found.",
      hint: "Run 'veriqo init' or 'veriqo setup --agent <name>' first.",
    });
  } else {
    addCheck({
      id: "configuration",
      ok: true,
      level: "info",
      message: "Veriqo configuration was read.",
    });
    const schemaValid = config.schemaVersion === 1;
    addCheck({
      id: "config-schema",
      ok: schemaValid,
      level: schemaValid ? "info" : "error",
      message: schemaValid
        ? "Configuration schema version is supported."
        : `Unsupported configuration schema version: ${String(config.schemaVersion ?? "missing")}.`,
      ...(schemaValid
        ? {}
        : { hint: "Use a configuration created by this version of Veriqo or update it manually." }),
      details: { schemaVersion: config.schemaVersion ?? null },
    });
    const structureValid =
      isPlainObject(config.project) &&
      isPlainObject(config.codingAgent) &&
      typeof config.codingAgent.name === "string" &&
      config.codingAgent.name.trim().length > 0;
    addCheck({
      id: "config-structure",
      ok: structureValid,
      level: structureValid ? "info" : "error",
      message: structureValid
        ? "Configuration project and coding agent fields are valid."
        : "Configuration is missing valid project or coding agent fields.",
      ...(structureValid
        ? {}
        : { hint: "Run 'veriqo setup --agent <name>' or edit .agent-qa/config.json." }),
    });
    const configuredRoot =
      typeof config.project?.root === "string" && config.project.root.trim()
        ? config.project.root
        : null;
    const rootMatches =
      configuredRoot !== null &&
      normalizeComparablePath(configuredRoot) === normalizeComparablePath(root);
    addCheck({
      id: "config-root",
      ok: rootMatches,
      level: rootMatches ? "info" : "warning",
      message: rootMatches
        ? "Configured project root matches the current directory."
        : configuredRoot
          ? "Configured project root does not match the current directory."
          : "Configuration does not record a project root.",
      ...(rootMatches
        ? {}
        : { hint: "Run Veriqo from the configured project root, or review .agent-qa/config.json." }),
      details: { configuredRoot, currentRoot: root },
    });
  }

  addCheck(storageRoot);
  for (const directory of projectDirectories) {
    if (storageRoot.ok) {
      addCheck(
        await inspectStorageDirectory({
          root,
          rootReal,
          directoryPath: join(agentQaDir, directory),
          id: `storage-${directory}`,
          label: directory,
          missingLevel: "error",
        }),
      );
    } else {
      const target = `.agent-qa/${directory}`;
      addCheck({
        id: `storage-${directory}`,
        ok: false,
        level: "error",
        message:
          storageRoot.details?.exists === false && !storageRoot.details?.symlink
            ? `Storage directory is missing: ${target}`
            : `Storage directory was not checked because .agent-qa is not a safe directory: ${target}`,
        hint:
          "Run 'veriqo init' or 'veriqo setup' to create safe storage directories inside the project.",
        details: {
          path: target,
          ...(storageRoot.details?.exists === false && !storageRoot.details?.symlink
            ? { exists: false }
            : { checked: false }),
        },
      });
    }
  }

  const missingGitIgnore = {
    id: "storage-gitignore",
    ok: false,
    level: "warning",
    message: ".agent-qa/.gitignore is missing.",
    hint: "Run 'veriqo init' or 'veriqo setup' to write the storage ignore file.",
  };
  let gitIgnoreCheck;
  if (!storageRoot.ok) {
    if (storageRoot.details?.symlink) {
      gitIgnoreCheck = {
        id: "storage-gitignore",
        ok: false,
        level: "error",
        message:
          ".agent-qa/.gitignore was not checked because .agent-qa is a symbolic link or junction.",
        hint: "Veriqo storage must stay inside the project as real directories.",
      };
    } else if (storageRoot.details?.exists === false) {
      gitIgnoreCheck = missingGitIgnore;
    } else {
      gitIgnoreCheck = {
        id: "storage-gitignore",
        ok: false,
        level: "error",
        message:
          ".agent-qa/.gitignore was not checked because .agent-qa is not a safe storage directory.",
        hint: "Fix .agent-qa inside the project, then run Veriqo again.",
      };
    }
  } else {
    const gitIgnorePath = join(agentQaDir, ".gitignore");
    const gitIgnoreFile = await inspectStorageFile({
      rootReal,
      filePath: gitIgnorePath,
      label: ".agent-qa/.gitignore",
    });
    if (!gitIgnoreFile.exists) {
      gitIgnoreCheck = missingGitIgnore;
    } else if (!gitIgnoreFile.ok) {
      gitIgnoreCheck = {
        id: "storage-gitignore",
        ok: false,
        level: "error",
        message: gitIgnoreFileReadError(gitIgnoreFile),
        hint: "Replace it with a regular .gitignore file inside .agent-qa that ignores local Veriqo state.",
      };
    } else {
      try {
        const text = await readStorageFile(root, gitIgnorePath, { encoding: "utf8" });
        const lines = text.split(/\r?\n/).map((line) => line.trim());
        const protectsState = lines.includes("*") && lines.includes("!.gitignore");
        gitIgnoreCheck = protectsState
          ? {
              id: "storage-gitignore",
              ok: true,
              level: "info",
              message: ".agent-qa/.gitignore keeps local Veriqo state out of version control.",
            }
          : {
              id: "storage-gitignore",
              ok: false,
              level: "warning",
              message: ".agent-qa/.gitignore does not ignore local Veriqo state.",
              hint: "Run 'veriqo init' or restore .agent-qa/.gitignore so private prompts and evidence stay untracked.",
            };
      } catch (error) {
        gitIgnoreCheck = {
          id: "storage-gitignore",
          ok: false,
          level: "error",
          message: `Could not read .agent-qa/.gitignore: ${error.code ?? "read error"}`,
        };
      }
    }
  }
  addCheck(gitIgnoreCheck);

  let scan = null;
  if (storageRoot.ok) {
    const scanned = await scanAgentQaStorage(root);
    if (!scanned.skipped) scan = scanned;
  }
  if (storageRoot.details?.symlink) {
    addCheck({
      id: "storage-links",
      ok: false,
      level: "error",
      message: "Storage path is a symbolic link or junction: .agent-qa",
      hint: "Veriqo storage must use real directories and files inside the project.",
      details: { paths: [".agent-qa"] },
    });
  } else if (!scan) {
    addCheck({
      id: "storage-links",
      ok: false,
      level: "error",
      message:
        storageRoot.details?.exists === false
          ? "Symbolic link check was skipped because .agent-qa is missing."
          : "Symbolic link check was skipped because .agent-qa is not a safe storage directory.",
      hint: "Create real storage directories inside the project, then run 'veriqo init' or 'veriqo setup'.",
      details: { skipped: true },
    });
  } else {
    addCheck({
      id: "storage-links",
      ok: scan.symlinks.length === 0,
      level: scan.symlinks.length === 0 ? "info" : "error",
      message:
        scan.symlinks.length === 0
          ? "No symbolic links or junctions were found inside .agent-qa."
          : `Symbolic links or junctions were found inside .agent-qa: ${summarizeProblems(scan.symlinks)}`,
      ...(scan.symlinks.length === 0
        ? {}
        : { hint: "Veriqo storage must use real directories and files inside the project." }),
      ...(scan.symlinks.length > 0
        ? { details: { paths: scan.symlinks.slice(0, MAX_LISTED_PROBLEMS) } }
        : {}),
    });
  }
  if (!scan) {
    addCheck({
      id: "storage-hard-links",
      ok: false,
      level: "error",
      message:
        storageRoot.details?.exists === false && !storageRoot.details?.symlink
          ? "Hard link check was skipped because .agent-qa is missing."
          : "Hard link check was skipped because .agent-qa is not a safe storage directory.",
      hint: "Create real storage files inside the project, then run 'veriqo init' or 'veriqo setup'.",
      details: { skipped: true },
    });
    addCheck({
      id: "storage-json",
      ok: false,
      level: "warning",
      message:
        "Stored metadata JSON files were not checked because .agent-qa is not a safe storage directory.",
      details: { skipped: true },
    });
    addCheck({
      id: "storage-temp-files",
      ok: false,
      level: "warning",
      message:
        "Temporary storage files were not checked because .agent-qa is not a safe storage directory.",
      details: { skipped: true },
    });
  } else {
    addCheck({
      id: "storage-hard-links",
      ok: scan.hardLinks.length === 0,
      level: scan.hardLinks.length === 0 ? "info" : "error",
      message:
        scan.hardLinks.length === 0
          ? "No hard-linked files were found inside .agent-qa."
          : `Hard-linked files were found inside .agent-qa: ${summarizeProblems(scan.hardLinks)}`,
      ...(scan.hardLinks.length === 0
        ? {}
        : {
            hint: "Veriqo storage files must be regular files with one hard link. Replace linked files with local copies.",
          }),
      ...(scan.hardLinks.length > 0
        ? { details: { paths: scan.hardLinks.slice(0, MAX_LISTED_PROBLEMS) } }
        : {}),
    });
    addCheck({
      id: "storage-json",
      ok: scan.malformedJson.length === 0,
      level: scan.malformedJson.length === 0 ? "info" : "warning",
      message:
        scan.malformedJson.length === 0
          ? `Stored metadata JSON files are readable (${scan.jsonFiles} checked${scan.truncated ? ", scan truncated" : ""}).`
          : `Malformed metadata JSON files were found: ${summarizeProblems(scan.malformedJson)}`,
      ...(scan.malformedJson.length === 0
        ? {}
        : { hint: "Inspect or remove the malformed file. Veriqo does not repair metadata automatically." }),
      ...(scan.malformedJson.length > 0
        ? {
            details: {
              paths: scan.malformedJson.slice(0, MAX_LISTED_PROBLEMS),
              truncated: scan.truncated,
            },
          }
        : {}),
    });
    addCheck({
      id: "storage-temp-files",
      ok: scan.tempFiles.length === 0,
      level: scan.tempFiles.length === 0 ? "info" : "warning",
      message:
        scan.tempFiles.length === 0
          ? "No temporary storage files were found."
          : `Temporary storage files were found: ${summarizeProblems(scan.tempFiles)}`,
      ...(scan.tempFiles.length === 0
        ? {}
        : { hint: "A previous write may have been interrupted. Review the files before removing them." }),
      ...(scan.tempFiles.length > 0
        ? { details: { paths: scan.tempFiles.slice(0, MAX_LISTED_PROBLEMS), truncated: scan.truncated } }
        : {}),
    });
  }
  if (scan && scan.unreadable.length > 0) {
    addCheck({
      id: "storage-scan",
      ok: false,
      level: "warning",
      message: `Some storage entries could not be scanned: ${summarizeProblems(scan.unreadable)}`,
      hint: "Check file permissions for the current user.",
      details: { paths: scan.unreadable.slice(0, MAX_LISTED_PROBLEMS), truncated: scan.truncated },
    });
  }

  const integrationChecks = await collectIntegrationChecks({
    cwd: root,
    requestedAgent,
    config,
    configError,
  });
  for (const check of integrationChecks) addCheck(check);

  if (!config) {
    addCheck({
      id: "prompt-capture",
      ok: false,
      level: "warning",
      message: "Prompt capture status is unknown because configuration is unavailable.",
    });
  } else if (isPromptCaptureEnabled(config)) {
    addCheck({
      id: "prompt-capture",
      ok: true,
      level: "info",
      message: "Prompt capture is enabled.",
      details: { enabled: true },
    });
  } else {
    addCheck({
      id: "prompt-capture",
      ok: false,
      level: "warning",
      message: "Prompt capture is disabled.",
      hint: "Run 'veriqo setup --enable-prompt-capture' or 'veriqo tasks enable' to capture prompts.",
      details: { enabled: false },
    });
  }

  addCheck(
    providerCheck({
      id: "requirements-provider",
      label: "Requirements",
      section: config?.requirementsExtraction,
      configureHint: "veriqo requirements configure --provider <provider> --model <model>",
      env,
    }),
  );
  addCheck(
    providerCheck({
      id: "authoring-provider",
      label: "Verification authoring",
      section: config?.verificationAuthoring,
      configureHint: "veriqo verify author configure --provider <provider> --model <model>",
      env,
    }),
  );

  addCheck(gitCheck(root));
  addCheck(playwrightCheck(root));

  const errors = checks.filter((check) => check.level === "error" && !check.ok).length;
  const warnings = checks.filter((check) => check.level === "warning" && !check.ok).length;
  const passed = checks.length - errors - warnings;
  const result = {
    ok: errors === 0,
    version,
    nodeVersion: process.version,
    platform: process.platform,
    checkedAt: now().toISOString(),
    project: {
      name:
        typeof config?.project?.name === "string" && config.project.name.trim()
          ? config.project.name
          : basename(root),
      root,
      initialized: Boolean(config),
    },
    summary: {
      total: checks.length,
      passed,
      warnings,
      errors,
    },
    checks,
  };
  return result;
}

export function formatDoctorResult(result) {
  const lines = [
    "Veriqo doctor (read-only)",
    `Version: ${result.version}`,
    `Node.js: ${result.nodeVersion}`,
    `Platform: ${result.platform}`,
    `Project: ${result.project?.name ?? "unknown"} (${result.project?.root ?? "unknown"})`,
    `Result: ${result.ok ? "OK" : "FAILED"}`,
    `Summary: ${result.summary.total} checks, ${result.summary.passed} passed, ${result.summary.warnings} warnings, ${result.summary.errors} errors`,
  ];
  for (const check of result.checks) {
    const label = check.ok ? "OK" : check.level === "warning" ? "WARN" : "FAIL";
    lines.push(`${label}: [${check.id}] ${check.message}`);
    if (check.hint) lines.push(`  Hint: ${check.hint}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function runDoctorCommand({ args = [], cwd = process.cwd(), output }) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS.doctor;
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("doctor"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(doctorHelpText);
    return 0;
  }
  const result = await collectDoctorResult({
    cwd,
    requestedAgent: parsed.options.agent ?? null,
  });
  if (parsed.options.json) writeJson(output, result);
  else output.write(formatDoctorResult(result));
  return result.ok ? 0 : 1;
}
