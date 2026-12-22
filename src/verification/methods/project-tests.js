import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { VERIFICATION_METHODS } from "../constants.js";
import {
  isValidEnvironmentVariableName,
  isSafeScriptName,
  isTestScriptName,
  isSupportedPackageManager,
  MAX_ADDITIONAL_ENV_VARS,
  validateTestCatalogEntry,
  validateTestFileReference,
} from "../project-tests/discovery.js";
import {
  buildSpawnInvocation,
  buildTestEnvironment,
  redactCapturedText,
  resolvePackageManagerExecutable,
} from "../project-tests/environment.js";
import { parseTestResults } from "../project-tests/results.js";
import { DEFAULT_MAX_OUTPUT_BYTES, runTestProcess } from "../project-tests/runner.js";

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isWithinRoot(root, target) {
  const relation = relative(root, target);
  return (
    relation.length > 0 &&
    relation !== ".." &&
    !relation.startsWith(`..${sep}`) &&
    !isAbsolute(relation)
  );
}

async function resolveRuntimeTestFile(projectRoot, testFile) {
  const validation = validateTestFileReference(testFile);
  if (!validation.valid) {
    return {
      ok: false,
      rule: "unsafe-test-file",
      message: validation.error,
    };
  }
  let rootReal;
  try {
    rootReal = await realpath(resolve(projectRoot));
  } catch (error) {
    return {
      ok: false,
      rule: "project-read-error",
      message: `The project directory could not be read (${error.code ?? "read error"}).`,
    };
  }
  const rawPath = join(projectRoot, ...validation.normalized.split("/"));
  let targetReal;
  try {
    targetReal = await realpath(rawPath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return {
        ok: false,
        rule: "missing-test-file",
        message: `Test file was not found: ${validation.normalized}.`,
      };
    }
    if (error.code === "EACCES" || error.code === "EPERM") {
      return {
        ok: false,
        rule: "permission",
        message: `Access to test file was denied: ${validation.normalized}.`,
      };
    }
    return {
      ok: false,
      rule: "project-read-error",
      message: `Test file could not be read: ${validation.normalized} (${error.code ?? "read error"}).`,
    };
  }
  if (!isWithinRoot(rootReal, targetReal)) {
    return {
      ok: false,
      rule: "outside-project",
      message: `Test file must stay inside the project directory: ${validation.normalized}.`,
    };
  }
  let info;
  try {
    info = await lstat(targetReal);
  } catch (error) {
    return {
      ok: false,
      rule: "project-read-error",
      message: `Test file could not be checked: ${validation.normalized} (${error.code ?? "read error"}).`,
    };
  }
  if (!info.isFile()) {
    return {
      ok: false,
      rule: "not-a-file",
      message: `Test path is not a regular file: ${validation.normalized}.`,
    };
  }
  return { ok: true, path: validation.normalized, absolutePath: targetReal };
}

async function readManifest(projectRoot) {
  let text;
  try {
    text = await readFile(join(projectRoot, "package.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { ok: false, message: "package.json was not found." };
    }
    return {
      ok: false,
      message: `package.json could not be read (${error.code ?? "read error"}).`,
    };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, message: "package.json must contain a JSON object." };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, message: "package.json is not valid JSON." };
  }
}

function emptyTestResults() {
  return {
    supported: false,
    parser: "none",
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    tests: [],
  };
}

function testDetailsFor(candidate) {
  return {
    id: candidate.id,
    kind: candidate.kind,
    label: candidate.label,
    ...(candidate.kind === "node-test-file" ? { testFile: candidate.testFile } : {}),
    ...(candidate.kind === "package-script"
      ? {
          packageManager: candidate.packageManager,
          script: candidate.script,
        }
      : {}),
    ...(Array.isArray(candidate.skippedLifecycleHooks) && candidate.skippedLifecycleHooks.length > 0
      ? { skippedLifecycleHooks: candidate.skippedLifecycleHooks }
      : {}),
  };
}

function plannedCommandDetails(command, projectRoot) {
  return {
    executable: command.executable,
    resolvedExecutable: null,
    args: [...command.args],
    cwd: command.cwd,
    workingDirectory: projectRoot,
    timeoutMs: command.timeoutMs,
    shell: false,
    windowsWrapper: null,
  };
}

function coverageScopeFor(candidate) {
  if (candidate.kind === "node-test-file") {
    return { type: "test-file", testFile: candidate.testFile };
  }
  return {
    type: "package-script",
    packageManager: candidate.packageManager,
    script: candidate.script,
  };
}

function buildData({
  requirementId,
  criterionIndex,
  checkId,
  candidate,
  command,
  environment = {
    policy: "minimal-allowlist",
    passedNames: [],
    additionalApproved: [],
    missingAdditional: [],
    notBuilt: true,
  },
  permission,
  execution = null,
  stdout = "",
  stderr = "",
  testResults = emptyTestResults(),
  coverage,
  result,
  extra = {},
}) {
  return {
    requirementId,
    criterionIndex,
    checkId,
    test: testDetailsFor(candidate),
    command,
    environment,
    permission,
    execution,
    stdout,
    stderr,
    testResults,
    coverage,
    result,
    ...extra,
  };
}

function buildCoverage(candidate, requirementId, criterionIndex, { complete, result, message }) {
  return {
    requirementId,
    criterionIndex,
    testId: candidate.id,
    kind: candidate.kind,
    scope: coverageScopeFor(candidate),
    mappedBy: "plan-check",
    complete,
    result,
    message,
  };
}

function isFileLevelNodeResult(testResult, candidate, allTests) {
  const normalizedName = String(testResult?.name ?? "")
    .replace(/\\/g, "/")
    .trim();
  if (!normalizedName) return false;
  if (candidate.kind === "node-test-file" && typeof candidate.testFile === "string") {
    const normalizedFile = candidate.testFile.replace(/\\/g, "/");
    const baseName = normalizedFile.split("/").at(-1);
    if (
      normalizedName === normalizedFile ||
      normalizedName === baseName ||
      normalizedName.endsWith(`/${baseName}`)
    ) {
      return true;
    }
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalizedName)) return true;
  return (
    allTests.length === 1 &&
    !normalizedName.includes(" ") &&
    /\.(?:[cm]?js|[jt]sx?)$/i.test(normalizedName)
  );
}

function classifyExecution({ execution, testResults, candidate, label }) {
  const tests = Array.isArray(testResults.tests) ? testResults.tests : [];
  const failedTests = tests.filter((entry) => entry.status === "fail");
  const failedNonFileTests = failedTests.filter(
    (entry) => !isFileLevelNodeResult(entry, candidate, tests),
  );
  const onlyFileLevelResults =
    tests.length > 0 && tests.every((entry) => isFileLevelNodeResult(entry, candidate, tests));
  if (execution.spawnError) {
    const code = execution.spawnError.code;
    if (code === "ENOENT") {
      return {
        outcome: "blocked",
        kind: "project-test-blocked",
        summary: `Project test could not start because a prerequisite was missing (${code}): ${label}.`,
        result: "spawn-error",
        coverageResult: "missing-prerequisite",
        coverageMessage: "The test executable was not found.",
        complete: false,
      };
    }
    return {
      outcome: "inconclusive",
      kind: "project-test-inconclusive",
      summary: `Project test could not start (${code}): ${label}. The criterion needs review.`,
      result: "spawn-error",
      coverageResult: "runner-error",
      coverageMessage: `The test process could not start (${code}).`,
      complete: false,
    };
  }
  if (execution.timedOut) {
    return {
      outcome: "inconclusive",
      kind: "project-test-inconclusive",
      summary: `Project test timed out after ${execution.timeoutMs} ms and was stopped: ${label}. The criterion was not marked failed.`,
      result: "timeout",
      coverageResult: "timeout",
      coverageMessage: `The test process exceeded the ${execution.timeoutMs} ms timeout and was terminated.`,
      complete: false,
    };
  }
  if (execution.outputLimitExceeded) {
    return {
      outcome: "inconclusive",
      kind: "project-test-inconclusive",
      summary: `Project test output exceeded the ${execution.maxOutputBytes} byte limit and the process was stopped: ${label}. The criterion was not marked failed.`,
      result: "output-limit",
      coverageResult: "output-limit",
      coverageMessage: `The test output exceeded the ${execution.maxOutputBytes} byte limit and the process was terminated.`,
      complete: false,
    };
  }
  if (execution.signal) {
    return {
      outcome: "inconclusive",
      kind: "project-test-inconclusive",
      summary: `Project test process ended by signal ${execution.signal} before a test result was established: ${label}. The criterion needs review.`,
      result: "crashed",
      coverageResult: "runner-error",
      coverageMessage: `The test process ended by signal ${execution.signal}.`,
      complete: false,
    };
  }

  if (execution.exitCode === 0) {
    if (!testResults.supported || testResults.total === 0) {
      return {
        outcome: "inconclusive",
        kind: "project-test-inconclusive",
        summary: `Project test command exited with code 0, but no test results were reported: ${label}. The result cannot establish criterion coverage.`,
        result: "no-test-results",
        coverageResult: "no-test-results",
        coverageMessage:
          "The command exited with code 0, but it did not report passing test results. Exit code zero alone is not enough for PASS.",
        complete: false,
      };
    }
    if (onlyFileLevelResults) {
      return {
        outcome: "inconclusive",
        kind: "project-test-inconclusive",
        summary: `Project test command exited with code 0, but it reported only a file-level result and no individual tests: ${label}. The result cannot establish criterion coverage.`,
        result: "no-test-results",
        coverageResult: "no-test-results",
        coverageMessage:
          "Node reported a passing test file with no test cases. An empty or test-free file cannot establish criterion coverage.",
        complete: false,
      };
    }
    if (
      testResults.failed > 0 ||
      testResults.skipped > 0 ||
      testResults.todo > 0 ||
      testResults.cancelled > 0 ||
      testResults.passed === 0 ||
      testResults.passed !== testResults.total
    ) {
      return {
        outcome: "inconclusive",
        kind: "project-test-inconclusive",
        summary: `Project test results were incomplete: ${label} (${testResults.passed} passed, ${testResults.failed} failed, ${testResults.skipped} skipped, ${testResults.todo} todo, ${testResults.cancelled} cancelled). The criterion needs review.`,
        result: "incomplete-results",
        coverageResult: "incomplete-results",
        coverageMessage:
          "Not every reported test passed. Skipped, todo, cancelled, or missing results do not prove the criterion passed.",
        complete: false,
      };
    }
    return {
      outcome: "pass",
      kind: "project-test",
      summary: `Project test passed: ${label} (${testResults.passed} passed, ${testResults.failed} failed).`,
      result: "all-tests-passed",
      coverageResult: "all-tests-passed",
      coverageMessage: "All mapped tests in this test scope reported passing results.",
      complete: true,
    };
  }

  if (testResults.supported && failedNonFileTests.length > 0) {
    return {
      outcome: "fail",
      kind: "project-test",
      summary: `Project test failed: ${label} (${testResults.failed} failed, ${testResults.passed} passed).`,
      result: "test-failure",
      coverageResult: "test-failure-observed",
      coverageMessage: `The mapped test reported ${testResults.failed} failing test result(s).`,
      complete: true,
    };
  }

  if (testResults.supported && failedTests.length > 0) {
    return {
      outcome: "inconclusive",
      kind: "project-test-inconclusive",
      summary: `Project test command exited with code ${execution.exitCode} because a test file crashed or could not load: ${label}. The criterion was not marked failed.`,
      result: "file-crash",
      coverageResult: "runner-error",
      coverageMessage:
        "A test file failed at the file level before individual tests produced a result.",
      complete: false,
    };
  }

  return {
    outcome: "inconclusive",
    kind: "project-test-inconclusive",
    summary: `Project test command exited with code ${execution.exitCode}, but no failing test was reported: ${label}. This may be a test-runner or environment error, so the criterion was not marked failed.`,
    result: "runner-error",
    coverageResult: "runner-error",
    coverageMessage: `The command exited with code ${execution.exitCode} without a reported failing test.`,
    complete: false,
  };
}

export const projectTestsMethod = {
  id: VERIFICATION_METHODS.PROJECT_TESTS,
  name: "Project tests",
  async execute({
    projectRoot,
    requirement,
    criterionIndex,
    criterionText,
    planCriterion,
    check,
    plan,
    authorizeTest = null,
    now = () => new Date(),
    env = process.env,
    platform = process.platform,
    processExecutable = process.execPath,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  }) {
    const requirementId = requirement.id;
    const resolvedProjectRoot = resolve(projectRoot);
    const catalog = Array.isArray(plan?.testCatalog) ? plan.testCatalog : [];
    const candidate = catalog.find((entry) => entry?.id === check?.testId);
    const additionalEnv = Array.isArray(check?.additionalEnv) ? [...check.additionalEnv] : [];
    const command = candidate?.command ?? {
      executable: "",
      args: [],
      cwd: ".",
      timeoutMs: 0,
    };
    const commandDetails = plannedCommandDetails(command, resolvedProjectRoot);
    const requestedPermission = {
      required: true,
      requested: false,
      granted: false,
      mode: "not-requested",
      decidedAt: null,
    };

    if (!candidate) {
      return {
        outcome: "blocked",
        kind: "project-test-blocked",
        summary: `Project test was not run because test ${check?.testId ?? "unknown"} is not in the plan test catalog.`,
        data: buildData({
          requirementId,
          criterionIndex,
          checkId: check?.id ?? "unknown",
          candidate: {
            id: check?.testId ?? "unknown",
            kind: "unknown",
            label: check?.testId ?? "unknown",
          },
          command: commandDetails,
          permission: requestedPermission,
          coverage: buildCoverage(
            {
              id: check?.testId ?? "unknown",
              kind: "unknown",
              testFile: null,
            },
            requirementId,
            criterionIndex,
            {
              complete: false,
              result: "missing-prerequisite",
              message: "The mapped test is not present in the plan catalog.",
            },
          ),
          result: "missing-catalog-entry",
        }),
      };
    }

    const catalogErrors = validateTestCatalogEntry(candidate, { processExecutable });
    if (catalogErrors.length > 0) {
      return {
        outcome: "blocked",
        kind: "project-test-blocked",
        summary: `Project test was not run because the plan command is not safe: ${catalogErrors[0]}`,
        data: buildData({
          requirementId,
          criterionIndex,
          checkId: check.id,
          candidate,
          command: commandDetails,
          permission: requestedPermission,
          coverage: buildCoverage(candidate, requirementId, criterionIndex, {
            complete: false,
            result: "missing-prerequisite",
            message: "The test command in the plan is not valid or safe.",
          }),
          result: "invalid-command",
        }),
      };
    }

    if (
      additionalEnv.length > MAX_ADDITIONAL_ENV_VARS ||
      additionalEnv.some((name) => !isValidEnvironmentVariableName(name)) ||
      new Set(additionalEnv.map((name) => name.toLowerCase())).size !== additionalEnv.length
    ) {
      return {
        outcome: "blocked",
        kind: "project-test-blocked",
        summary: "Project test was not run because the additional environment variable list is not valid.",
        data: buildData({
          requirementId,
          criterionIndex,
          checkId: check.id,
          candidate,
          command: commandDetails,
          permission: requestedPermission,
          coverage: buildCoverage(candidate, requirementId, criterionIndex, {
            complete: false,
            result: "missing-prerequisite",
            message: "The additional environment variable list in the plan is not valid.",
          }),
          result: "invalid-environment-list",
        }),
      };
    }

    let preflight = null;
    if (candidate.kind === "node-test-file") {
      const file = await resolveRuntimeTestFile(resolvedProjectRoot, candidate.testFile);
      if (!file.ok) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because a prerequisite was missing: ${file.message}`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: file.message,
            }),
            result: "missing-prerequisite",
            extra: { policy: { rule: file.rule, message: file.message } },
          }),
        };
      }
      if (candidate.command.executable !== processExecutable) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary:
            "Project test was not run because the configured Node.js executable does not match the current runtime.",
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: "The configured Node.js executable is not available in this runtime.",
            }),
            result: "missing-prerequisite",
          }),
        };
      }
      const invocation = buildSpawnInvocation({
        targetPath: processExecutable,
        args: candidate.command.args,
        platform,
        env,
      });
      preflight = {
        targetPath: processExecutable,
        invocation,
        testFile: file.path,
      };
    } else {
      const manifest = await readManifest(resolvedProjectRoot);
      if (!manifest.ok) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because a prerequisite was missing: ${manifest.message}`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: manifest.message,
            }),
            result: "missing-prerequisite",
          }),
        };
      }
      const scripts =
        manifest.data.scripts &&
        typeof manifest.data.scripts === "object" &&
        !Array.isArray(manifest.data.scripts)
          ? manifest.data.scripts
          : {};
      const scriptValue = scripts[candidate.script];
      if (
        typeof scriptValue !== "string" ||
        scriptValue.trim().length === 0 ||
        !isTestScriptName(candidate.script) ||
        !isSafeScriptName(candidate.script)
      ) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because the package script is missing or not a safe test script: ${candidate.script}.`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: `The script "${candidate.script}" is missing from package.json or is not a safe test script.`,
            }),
            result: "missing-prerequisite",
          }),
        };
      }
      if (
        candidate.packageManager !== "npm" &&
        candidate.packageManager !== undefined &&
        ["pre" + candidate.script, "post" + candidate.script].some((hook) =>
          Object.prototype.hasOwnProperty.call(scripts, hook),
        )
      ) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because script "${candidate.script}" has lifecycle hooks that cannot be disabled safely for ${candidate.packageManager}.`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message:
                "The package script has pre/post lifecycle hooks. Agent QA will not run build or other hook scripts automatically.",
            }),
            result: "unsafe-lifecycle-hooks",
          }),
        };
      }
      if (!isSupportedPackageManager(candidate.packageManager)) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because package manager ${candidate.packageManager} is not supported.`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: "The package manager is not supported.",
            }),
            result: "missing-prerequisite",
          }),
        };
      }
      const resolvedExecutable = await resolvePackageManagerExecutable(
        candidate.packageManager,
        { env, platform },
      );
      if (!resolvedExecutable) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because package manager ${candidate.packageManager} was not found on PATH.`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: `Package manager ${candidate.packageManager} was not found on PATH.`,
            }),
            result: "missing-prerequisite",
          }),
        };
      }
      let invocation;
      try {
        invocation = buildSpawnInvocation({
          targetPath: resolvedExecutable,
          args: candidate.command.args,
          platform,
          env,
        });
      } catch (error) {
        return {
          outcome: "blocked",
          kind: "project-test-blocked",
          summary: `Project test was not run because the command could not be built safely: ${error.message}`,
          data: buildData({
            requirementId,
            criterionIndex,
            checkId: check.id,
            candidate,
            command: commandDetails,
            permission: requestedPermission,
            coverage: buildCoverage(candidate, requirementId, criterionIndex, {
              complete: false,
              result: "missing-prerequisite",
              message: "The command could not be built safely.",
            }),
            result: "invalid-command",
          }),
        };
      }
      preflight = {
        targetPath: resolvedExecutable,
        invocation,
        testFile: null,
      };
    }

    commandDetails.resolvedExecutable = preflight.targetPath;
    commandDetails.windowsWrapper = preflight.invocation.wrapper ?? null;

    const permissionRequest = {
      checkId: check.id,
      requirementId,
      criterionIndex,
      criterionText,
      test: testDetailsFor(candidate),
      command: { ...commandDetails, args: [...commandDetails.args] },
      additionalEnv: [...additionalEnv],
    };

    let decision = { granted: false, mode: "no-handler" };
    if (typeof authorizeTest === "function") {
      try {
        const answer = await authorizeTest(permissionRequest);
        if (answer === true) {
          decision = { granted: true, mode: "callback" };
        } else if (answer && typeof answer === "object") {
          decision = {
            granted: answer.granted === true,
            mode: typeof answer.mode === "string" ? answer.mode : "callback",
          };
        }
      } catch {
        decision = { granted: false, mode: "prompt-error" };
      }
    }
    const permission = {
      required: true,
      requested: true,
      granted: decision.granted,
      mode: decision.mode,
      decidedAt: toIso(now),
    };

    if (!permission.granted) {
      return {
        outcome: "blocked",
        kind: "project-test-blocked",
        summary: `Project test was not run because permission was denied: ${candidate.label}.`,
        data: buildData({
          requirementId,
          criterionIndex,
          checkId: check.id,
          candidate,
          command: commandDetails,
          permission,
          coverage: buildCoverage(candidate, requirementId, criterionIndex, {
            complete: false,
            result: "permission-denied",
            message: "Permission was denied, so no test command was executed.",
          }),
          result: "permission-denied",
        }),
      };
    }

    let environmentResult;
    try {
      environmentResult = buildTestEnvironment({ env, additionalEnv });
    } catch {
      environmentResult = {
        env: {},
        passedNames: [],
        additionalApproved: [],
        missingAdditional: [...additionalEnv],
      };
    }
    const childEnvironment = environmentResult.env;
    const environment = {
      policy: "minimal-allowlist",
      passedNames: environmentResult.passedNames,
      additionalApproved: environmentResult.additionalApproved,
      missingAdditional: environmentResult.missingAdditional,
    };

    let execution;
    try {
      execution = await runTestProcess({
        command: preflight.invocation.command,
        args: preflight.invocation.args,
        cwd: resolvedProjectRoot,
        env: childEnvironment,
        timeoutMs: candidate.command.timeoutMs,
        maxOutputBytes,
        platform,
        now,
        windowsVerbatimArguments: preflight.invocation.windowsVerbatimArguments,
      });
    } catch (error) {
      execution = {
        executable: preflight.invocation.command,
        args: [...preflight.invocation.args],
        cwd: resolvedProjectRoot,
        startedAt: toIso(now),
        completedAt: toIso(now),
        durationMs: 0,
        exitCode: null,
        signal: null,
        timedOut: false,
        outputLimitExceeded: false,
        termination: null,
        spawnError: {
          code: error?.code ?? "SPAWN_ERROR",
          message: error?.message ?? "Could not start the test process.",
        },
        stdout: "",
        stderr: "",
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        maxOutputBytes,
        timeoutMs: candidate.command.timeoutMs,
      };
    }

    const rawStdout = execution.stdout ?? "";
    const rawStderr = execution.stderr ?? "";
    const stdout = redactCapturedText(rawStdout, { env, additionalEnv });
    const stderr = redactCapturedText(rawStderr, { env, additionalEnv });
    const parsedResults = parseTestResults(rawStdout, {
      runner: candidate.kind === "node-test-file" ? "node-test" : "package-script",
    });
    const sanitizedTestResults = {
      ...parsedResults,
      tests: parsedResults.tests.map((entry) => ({
        ...entry,
        name: redactCapturedText(entry.name, { env, additionalEnv }),
      })),
    };

    const classification = classifyExecution({
      execution,
      testResults: sanitizedTestResults,
      candidate,
      label: candidate.label,
    });
    const coverage = buildCoverage(candidate, requirementId, criterionIndex, {
      complete: classification.complete,
      result: classification.coverageResult,
      message: classification.coverageMessage,
    });
    const executionDetails = {
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      durationMs: execution.durationMs,
      exitCode: execution.exitCode,
      signal: execution.signal,
      timedOut: execution.timedOut,
      outputLimitExceeded: execution.outputLimitExceeded,
      termination: execution.termination,
      spawnError: execution.spawnError,
      cwd: execution.cwd,
      timeoutMs: execution.timeoutMs,
      maxOutputBytes: execution.maxOutputBytes,
      stdoutBytes: execution.stdoutBytes,
      stderrBytes: execution.stderrBytes,
      stdoutTruncated: execution.stdoutTruncated,
      stderrTruncated: execution.stderrTruncated,
    };

    return {
      outcome: classification.outcome,
      kind: classification.kind,
      summary: classification.summary,
      data: buildData({
        requirementId,
        criterionIndex,
        checkId: check.id,
        candidate,
        command: {
          ...commandDetails,
          args: [...commandDetails.args],
        },
        environment,
        permission,
        execution: executionDetails,
        stdout,
        stderr,
        testResults: sanitizedTestResults,
        coverage,
        result: classification.result,
        extra: {
          criterion: criterionText,
          ...(preflight.testFile ? { testFile: preflight.testFile } : {}),
        },
      }),
    };
  },
};
