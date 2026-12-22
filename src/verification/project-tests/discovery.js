import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { VERIFICATION_METHODS } from "../constants.js";
import {
  checkProjectPathPolicy,
  validateRelativeProjectPath,
} from "../methods/file-inspection.js";
import { resolvePackageManagerExecutable } from "./environment.js";

export const SUPPORTED_PACKAGE_MANAGERS = Object.freeze(["npm", "pnpm", "yarn", "bun"]);

export const PROJECT_TEST_TIMEOUT_MS = Object.freeze({
  min: 1000,
  max: 600000,
  nodeTestFile: 60000,
  packageScript: 120000,
});

export const MAX_ADDITIONAL_ENV_VARS = 20;

const MAX_TEST_FILES = 200;
const MAX_SCANNED_FILES = 5000;
const MAX_SCAN_DEPTH = 8;
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".agent-qa",
  "coverage",
  "dist",
  "build",
  "out",
  "vendor",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  ".parcel-cache",
]);

const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i;
const NODE_TEST_FILE_PATTERN = /\.(?:c|m)?js$/i;
const TEST_DIRECTORY_NAMES = new Set(["test", "tests", "__tests__"]);

export function isSupportedPackageManager(value) {
  return typeof value === "string" && SUPPORTED_PACKAGE_MANAGERS.includes(value);
}

export function packageManagerArgs(packageManager, script) {
  if (!isSupportedPackageManager(packageManager)) return null;
  if (packageManager === "npm") return ["run", script, "--ignore-scripts"];
  return ["run", script];
}

export function isSafeScriptName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 100 &&
    /^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(name)
  );
}

export function isTestScriptName(name) {
  return (
    typeof name === "string" &&
    /^(?:test|tests|unit|integration|e2e)(?:[:._-][A-Za-z0-9:_-]+)?$/i.test(name)
  );
}

export function isValidEnvironmentVariableName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 128 &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
  );
}

export function validateTestFileReference(value) {
  const validated = validateRelativeProjectPath(value);
  if (!validated.valid) return { valid: false, error: validated.error };
  if (!NODE_TEST_FILE_PATTERN.test(validated.normalized)) {
    return {
      valid: false,
      error: "Direct project tests must be JavaScript files (.js, .mjs, or .cjs).",
    };
  }
  if (validated.segments.some((segment) => segment.toLowerCase() === "node_modules")) {
    return { valid: false, error: "Test files inside node_modules are not run directly." };
  }
  const policy = checkProjectPathPolicy(validated.normalized);
  if (!policy.allowed) return { valid: false, error: policy.message };
  return { valid: true, normalized: validated.normalized };
}

async function exists(path) {
  try {
    const info = await stat(path);
    return info.isFile() || info.isDirectory();
  } catch (error) {
    return error.code !== "ENOENT" && error.code !== "ENOTDIR";
  }
}

async function readPackageJson(cwd) {
  let text;
  try {
    text = await readFile(join(cwd, "package.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, data: null, warning: null };
    return {
      exists: true,
      data: null,
      warning: `Could not read package.json: ${error.code ?? "read error"}.`,
    };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { exists: true, data: null, warning: "package.json must contain a JSON object." };
    }
    return { exists: true, data, warning: null };
  } catch {
    return { exists: true, data: null, warning: "package.json is not valid JSON." };
  }
}

async function detectPackageManager(cwd, packageJson, warnings) {
  const declared =
    typeof packageJson?.packageManager === "string"
      ? packageJson.packageManager.split("@")[0].trim().toLowerCase()
      : null;
  if (declared && isSupportedPackageManager(declared)) {
    return { name: declared, source: "package.json packageManager field" };
  }
  if (declared) {
    warnings.push(
      `The packageManager field uses unsupported manager "${declared}". Agent QA supports ${SUPPORTED_PACKAGE_MANAGERS.join(", ")}.`,
    );
  }

  const lockfiles = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
    ["npm-shrinkwrap.json", "npm"],
  ];
  for (const [file, manager] of lockfiles) {
    if (await exists(join(cwd, file))) {
      return { name: manager, source: file };
    }
  }
  if (packageJson) return { name: "npm", source: "default for Node.js projects" };
  return { name: null, source: "no Node.js package manifest found" };
}

async function discoverTestFiles(cwd) {
  const files = [];
  let scanned = 0;
  let truncated = false;

  async function walk(directory, relativeDirectory, depth) {
    if (files.length >= MAX_TEST_FILES || truncated) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (files.length >= MAX_TEST_FILES) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;

      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
        if (depth >= MAX_SCAN_DEPTH) {
          truncated = true;
          continue;
        }
        await walk(join(directory, entry.name), relativePath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      scanned += 1;
      if (scanned > MAX_SCANNED_FILES) {
        truncated = true;
        return;
      }

      const inTestDirectory = relativePath
        .split("/")
        .slice(0, -1)
        .some((segment) => TEST_DIRECTORY_NAMES.has(segment.toLowerCase()));
      const matchesTestName = TEST_FILE_PATTERN.test(entry.name);
      const isJavaScript = NODE_TEST_FILE_PATTERN.test(entry.name);
      if (!matchesTestName && !(inTestDirectory && isJavaScript)) continue;

      const runnable = isJavaScript;
      files.push({
        path: relativePath,
        runner: runnable ? "node-test" : "unsupported",
        runnable,
        ...(runnable
          ? {}
          : {
              reason:
                "Node's built-in test runner can run JavaScript test files directly. Use a project test script for other runners.",
            }),
      });
    }
  }

  await walk(cwd, "", 0);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, scanned, truncated };
}

function scriptPriority(name) {
  const lower = name.toLowerCase();
  if (lower === "test") return 0;
  if (lower === "tests") return 1;
  if (lower.startsWith("test")) return 2;
  if (lower.startsWith("unit")) return 3;
  if (lower.startsWith("integration")) return 4;
  return 5;
}

export async function discoverProjectTests({
  cwd,
  processExecutable = process.execPath,
  env = process.env,
  platform = process.platform,
} = {}) {
  const projectRoot = resolve(cwd);
  const warnings = [];
  const packageManifest = await readPackageJson(projectRoot);
  if (packageManifest.warning) warnings.push(packageManifest.warning);

  const manager = await detectPackageManager(projectRoot, packageManifest.data, warnings);
  let resolvedExecutable = null;
  if (manager.name) {
    resolvedExecutable = await resolvePackageManagerExecutable(manager.name, {
      env,
      platform,
    });
  }

  const scripts = [];
  const candidates = [];
  let candidateNumber = 0;
  const nextCandidateId = () => {
    candidateNumber += 1;
    return `TEST-${String(candidateNumber).padStart(4, "0")}`;
  };

  const declaredScripts =
    packageManifest.data?.scripts &&
    typeof packageManifest.data.scripts === "object" &&
    !Array.isArray(packageManifest.data.scripts)
      ? packageManifest.data.scripts
      : {};
  const scriptNames = Object.keys(declaredScripts)
    .filter((name) => isTestScriptName(name))
    .sort(
      (left, right) =>
        scriptPriority(left) - scriptPriority(right) || left.localeCompare(right),
    );

  for (const name of scriptNames) {
    const value = declaredScripts[name];
    const lifecycleHooks = [`pre${name}`, `post${name}`].filter((hook) =>
      Object.prototype.hasOwnProperty.call(declaredScripts, hook),
    );
    let runnable = true;
    let reason = null;
    if (typeof value !== "string" || value.trim().length === 0) {
      runnable = false;
      reason = "The script value is empty or is not a string.";
    } else if (!manager.name || !isSupportedPackageManager(manager.name)) {
      runnable = false;
      reason = "No supported package manager was found.";
    } else if (!isSafeScriptName(name)) {
      runnable = false;
      reason = "The script name contains characters that are not safe.";
    } else if (lifecycleHooks.length > 0 && manager.name !== "npm") {
      runnable = false;
      reason =
        "This script has pre/post lifecycle hooks. Agent QA can disable those hooks only for npm, so this script is not offered for automatic execution.";
    }

    scripts.push({
      name,
      packageManager: manager.name,
      lifecycleHooks,
      runnable,
      ...(reason ? { reason } : {}),
    });
    if (!runnable) continue;

    candidates.push({
      id: nextCandidateId(),
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      kind: "package-script",
      label: `${manager.name} run ${name}`,
      packageManager: manager.name,
      script: name,
      ...(lifecycleHooks.length > 0
        ? { skippedLifecycleHooks: lifecycleHooks }
        : {}),
      command: {
        executable: manager.name,
        args: packageManagerArgs(manager.name, name),
        cwd: ".",
        timeoutMs: PROJECT_TEST_TIMEOUT_MS.packageScript,
      },
    });
  }

  const testScan = await discoverTestFiles(projectRoot);
  if (testScan.truncated) {
    warnings.push("Test file discovery reached its scan limit. Some test files may be missing.");
  }
  for (const file of testScan.files) {
    if (!file.runnable) continue;
    candidates.push({
      id: nextCandidateId(),
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      kind: "node-test-file",
      label: `node --test ${file.path}`,
      testFile: file.path,
      command: {
        executable: processExecutable,
        args: ["--test", "--test-reporter=tap", file.path],
        cwd: ".",
        timeoutMs: PROJECT_TEST_TIMEOUT_MS.nodeTestFile,
      },
    });
  }

  return {
    packageManager: {
      name: manager.name,
      source: manager.source,
      resolvedExecutable,
    },
    scripts,
    testFiles: testScan.files,
    candidates,
    warnings,
    truncated: testScan.truncated,
  };
}

export function validateTestCatalogEntry(
  entry,
  { processExecutable = process.execPath } = {},
) {
  const errors = [];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return ["must be an object."];
  }
  if (
    typeof entry.id !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.id) ||
    entry.id.length > 80
  ) {
    errors.push("id must contain only letters, numbers, dots, underscores, or hyphens.");
  }
  if (entry.method !== VERIFICATION_METHODS.PROJECT_TESTS) {
    errors.push(`method must be "${VERIFICATION_METHODS.PROJECT_TESTS}".`);
  }
  if (typeof entry.label !== "string" || entry.label.trim().length === 0) {
    errors.push("label must be a non-empty string.");
  }
  if (!entry.command || typeof entry.command !== "object" || Array.isArray(entry.command)) {
    errors.push("command must be an object.");
    return errors;
  }
  if (entry.command.cwd !== ".") {
    errors.push('command.cwd must be "." (the initialized project directory).');
  }
  if (
    !Number.isInteger(entry.command.timeoutMs) ||
    entry.command.timeoutMs < PROJECT_TEST_TIMEOUT_MS.min ||
    entry.command.timeoutMs > PROJECT_TEST_TIMEOUT_MS.max
  ) {
    errors.push(
      `command.timeoutMs must be an integer from ${PROJECT_TEST_TIMEOUT_MS.min} to ${PROJECT_TEST_TIMEOUT_MS.max}.`,
    );
  }
  if (!Array.isArray(entry.command.args) || entry.command.args.some((arg) => typeof arg !== "string")) {
    errors.push("command.args must be an array of strings.");
    return errors;
  }

  if (entry.kind === "node-test-file") {
    const pathValidation = validateTestFileReference(entry.testFile);
    if (!pathValidation.valid) {
      errors.push(`testFile is not safe: ${pathValidation.error}`);
    } else if (pathValidation.normalized !== entry.testFile) {
      errors.push(`testFile must use the normalized relative path "${pathValidation.normalized}".`);
    }
    if (entry.command.executable !== processExecutable) {
      errors.push("command.executable must be the current Node.js executable.");
    }
    const expectedArgs = [
      "--test",
      "--test-reporter=tap",
      pathValidation.valid ? pathValidation.normalized : entry.testFile,
    ];
    if (JSON.stringify(entry.command.args) !== JSON.stringify(expectedArgs)) {
      errors.push(
        `command.args must be exactly ${JSON.stringify(expectedArgs)}. Arbitrary test runner arguments are not allowed.`,
      );
    }
    return errors;
  }

  if (entry.kind === "package-script") {
    if (!isSupportedPackageManager(entry.packageManager)) {
      errors.push(
        `packageManager must be one of ${SUPPORTED_PACKAGE_MANAGERS.join(", ")}.`,
      );
    }
    if (!isSafeScriptName(entry.script) || !isTestScriptName(entry.script)) {
      errors.push("script must be a safe test script name from package.json.");
    }
    if (entry.command.executable !== entry.packageManager) {
      errors.push("command.executable must match the package manager name.");
    }
    const expectedArgs =
      isSupportedPackageManager(entry.packageManager) && isSafeScriptName(entry.script)
        ? packageManagerArgs(entry.packageManager, entry.script)
        : null;
    if (!expectedArgs || JSON.stringify(entry.command.args) !== JSON.stringify(expectedArgs)) {
      errors.push(
        `command.args must match the safe package manager test command${expectedArgs ? ` ${JSON.stringify(expectedArgs)}` : ""}. Arbitrary commands are not allowed.`,
      );
    }
    return errors;
  }

  errors.push('kind must be "node-test-file" or "package-script".');
  return errors;
}
