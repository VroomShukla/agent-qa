import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { readProjectConfig } from "../config.js";
import { RequirementsError } from "../requirements/errors.js";
import { VERIFICATION_RUN_STATUS, VERIFICATION_METHODS } from "./constants.js";
import { verifyEvidenceIntegrity } from "./evidence.js";
import { VerificationError } from "./errors.js";
import { discoverProjectTests } from "./project-tests/discovery.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapProjectTest,
} from "./service.js";
import {
  readRunPlan,
  readRunVerdicts,
  readVerificationRun,
  runEvidenceIndexPath,
  runFilePath,
  runPlanPath,
  runReportPath,
  runSnapshotPath,
} from "./store.js";

export const verificationHelpText = `Usage: agent-qa verify <command>

Commands:
  plan <task-id>     Plan verification for the latest approved requirement set
  map <run-id> <requirement-id> <criterion-number> <test-id> [options]
                     Map a discovered project test to one acceptance criterion
                     Options: --timeout <ms>, --env <NAME> (repeatable)
  run <run-id> [--allow-test <check-id> ...]
                     Validate and run a planned verification
  show <run-id>      Show a verification run and its verdicts
  discover [--json]  List project test scripts and test files (read-only)

Methods:
  file-inspection    Read-only checks of explicit project files
  manual-review      A checklist for a person. It never gives PASS.
  project-tests      Run explicitly mapped project tests after permission

This version does not run project code, tests, servers, or browsers without explicit permission for each test command.
`;

const MAP_USAGE =
  "Usage: agent-qa verify map <run-id> <requirement-id> <criterion-number> <test-id> [--timeout <ms>] [--env <NAME>]\n";
const RUN_USAGE = "Usage: agent-qa verify run <run-id> [--allow-test <check-id> ...]\n";

async function requireInitialized(cwd) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    throw new VerificationError(error.message, "CONFIG_READ_FAILED");
  }
  if (!config) {
    throw new VerificationError(
      "Agent QA is not initialized in this project. Run 'agent-qa init' first.",
      "NOT_INITIALIZED",
    );
  }
}

function countMethods(plan) {
  let fileInspection = 0;
  let manualReview = 0;
  let projectTests = 0;
  for (const requirement of plan.requirements) {
    for (const criterion of requirement.criteria) {
      if (criterion.method === VERIFICATION_METHODS.FILE_INSPECTION) fileInspection += 1;
      else if (criterion.method === VERIFICATION_METHODS.PROJECT_TESTS) projectTests += 1;
      else manualReview += 1;
    }
  }
  return { fileInspection, manualReview, projectTests };
}

function printCommandDetails(lines, command, cwd, indent = "      ") {
  const resolved =
    command.resolvedExecutable && command.resolvedExecutable !== command.executable
      ? ` (resolved: ${command.resolvedExecutable})`
      : "";
  lines.push(`${indent}Executable: ${command.executable}${resolved}`);
  lines.push(`${indent}Arguments: ${JSON.stringify(command.args ?? [])}`);
  lines.push(`${indent}Working directory: ${command.cwd ?? "."} (${resolve(cwd)})`);
  lines.push(`${indent}Timeout: ${command.timeoutMs} ms`);
  if (command.windowsWrapper) {
    lines.push(`${indent}Windows wrapper: ${command.windowsWrapper} (shell disabled)`);
  }
}

function printPlanRequirements(lines, plan, cwd) {
  const catalogById = new Map(
    (Array.isArray(plan.testCatalog) ? plan.testCatalog : []).map((entry) => [entry.id, entry]),
  );
  for (const requirement of plan.requirements) {
    lines.push(`  [${requirement.requirementId}] ${requirement.method} - ${requirement.description}`);
    for (const item of Array.isArray(requirement.unresolvedItems) ? requirement.unresolvedItems : []) {
      lines.push(
        `    Scope [${item.material ? "material" : "non-blocking"}, ${item.kind}, ${item.classification}]: ${item.text}`,
      );
    }
    for (const criterion of requirement.criteria) {
      if (criterion.method === VERIFICATION_METHODS.PROJECT_TESTS) {
        lines.push(
          `    Criterion ${criterion.index + 1} (${criterion.method}): ${criterion.criterion}`,
        );
        for (const check of criterion.checks) {
          const candidate = catalogById.get(check.testId);
          if (!candidate) {
            lines.push(`      Check ${check.id}: missing test catalog entry ${check.testId}`);
            continue;
          }
          lines.push(
            `      Check ${check.id}: ${check.type} ${candidate.id} - ${candidate.label}`,
          );
          printCommandDetails(lines, candidate.command, cwd, "        ");
          if (Array.isArray(check.additionalEnv) && check.additionalEnv.length > 0) {
            lines.push(`        Additional environment variables: ${check.additionalEnv.join(", ")}`);
          }
        }
        continue;
      }
      const checks = criterion.checks
        .map((check) => {
          const literal = check.type === "file-contains" ? ` contains ${JSON.stringify(check.text)}` : "";
          return `${check.id}: ${check.type} ${check.path}${literal}`;
        })
        .join("; ");
      lines.push(
        `    Criterion ${criterion.index + 1} (${criterion.method}): ${criterion.criterion}${checks ? ` [${checks}]` : ""}`,
      );
    }
  }
}

function printTestCatalog(lines, plan, cwd) {
  const catalog = Array.isArray(plan.testCatalog) ? plan.testCatalog : [];
  lines.push("", "Project test catalog:");
  if (catalog.length === 0) {
    lines.push("  No project test candidates were discovered.");
    return;
  }
  for (const candidate of catalog) {
    lines.push(`  [${candidate.id}] ${candidate.label}`);
    printCommandDetails(lines, candidate.command, cwd, "    ");
    if (Array.isArray(candidate.skippedLifecycleHooks) && candidate.skippedLifecycleHooks.length > 0) {
      lines.push(
        `    Skipped lifecycle hooks: ${candidate.skippedLifecycleHooks.join(", ")}`,
      );
    }
  }
}

function parseMapArgs(args) {
  if (args.length < 4) return { error: MAP_USAGE };
  const [runId, requirementId, criterionText, testId, ...options] = args;
  if (!/^[1-9]\d*$/.test(criterionText)) {
    return { error: "Criterion number must be a positive integer.\n" };
  }
  let timeoutMs = null;
  const additionalEnv = [];
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === "--timeout") {
      const value = options[index + 1];
      if (!value || !/^[1-9]\d*$/.test(value)) {
        return { error: "Usage: --timeout needs a positive integer in milliseconds.\n" };
      }
      timeoutMs = Number(value);
      index += 1;
    } else if (option === "--env") {
      const value = options[index + 1];
      if (!value || value.startsWith("--")) {
        return { error: "Usage: --env needs an environment variable name.\n" };
      }
      additionalEnv.push(value);
      index += 1;
    } else {
      return { error: MAP_USAGE };
    }
  }
  return {
    runId,
    requirementId,
    criterionNumber: Number(criterionText),
    testId,
    timeoutMs,
    additionalEnv,
  };
}

function parseRunArgs(args) {
  if (args.length === 0 || args[0].startsWith("--")) return { error: RUN_USAGE };
  const runId = args[0];
  const allowedTestCheckIds = new Set();
  for (let index = 1; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--allow-test") {
      const checkId = args[index + 1];
      if (!checkId || checkId.startsWith("--")) return { error: RUN_USAGE };
      allowedTestCheckIds.add(checkId);
      index += 1;
    } else {
      return { error: RUN_USAGE };
    }
  }
  return { runId, allowedTestCheckIds };
}

function createLineReader(input, output) {
  if (!input || typeof input.on !== "function") {
    return {
      async nextLine() {
        return null;
      },
      close() {},
    };
  }
  let readline;
  try {
    readline = createInterface({
      input,
      ...(input.isTTY ? { output } : {}),
      terminal: Boolean(input.isTTY),
      crlfDelay: Infinity,
    });
  } catch {
    return {
      async nextLine() {
        return null;
      },
      close() {},
    };
  }
  const iterator = readline[Symbol.asyncIterator]();
  return {
    async nextLine() {
      try {
        const { value, done } = await iterator.next();
        return done ? null : value;
      } catch {
        return null;
      }
    },
    close() {
      readline.close();
    },
  };
}

function createPermissionPrompter({ input, output, cwd, allowedTestCheckIds }) {
  let reader = null;
  return {
    async authorize(request) {
      if (allowedTestCheckIds.has(request.checkId)) {
        return { granted: true, mode: "flag" };
      }
      if (!reader) reader = createLineReader(input, output);
      output.write(
        `\nPermission required for project test ${request.checkId} (${request.requirementId}, criterion ${request.criterionIndex + 1}):\n`,
      );
      output.write(`  Test: ${request.test.id} (${request.test.kind}) - ${request.test.label}\n`);
      output.write(`  Criterion: ${request.criterionText}\n`);
      const resolved =
        request.command.resolvedExecutable &&
        request.command.resolvedExecutable !== request.command.executable
          ? ` (resolved: ${request.command.resolvedExecutable})`
          : "";
      output.write(`  Executable: ${request.command.executable}${resolved}\n`);
      if (request.command.windowsWrapper) {
        output.write(
          `  Windows wrapper: ${request.command.windowsWrapper} (shell disabled; .cmd shim only)\n`,
        );
      }
      output.write(`  Arguments: ${JSON.stringify(request.command.args ?? [])}\n`);
      output.write(
        `  Working directory: ${request.command.cwd} (${request.command.workingDirectory ?? resolve(cwd)})\n`,
      );
      output.write(`  Timeout: ${request.command.timeoutMs} ms\n`);
      output.write(
        `  Additional environment variables: ${request.additionalEnv?.length ? request.additionalEnv.join(", ") : "none"}\n`,
      );
      output.write("Run this test command? [y/N] ");
      const answer = await reader.nextLine();
      output.write("\n");
      return {
        granted: /^y(?:es)?$/i.test(String(answer ?? "").trim()),
        mode: "prompt",
      };
    },
    close() {
      reader?.close();
    },
  };
}

async function runDiscoverCommand({ args, cwd, output, errorOutput }) {
  try {
    await requireInitialized(cwd);
    if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) {
      errorOutput.write("Usage: agent-qa verify discover [--json]\n");
      return 1;
    }
    const projectRoot = resolve(cwd);
    const discovery = await discoverProjectTests({ cwd: projectRoot });
    if (args[0] === "--json") {
      output.write(`${JSON.stringify(discovery, null, 2)}\n`);
      return 0;
    }
    const lines = [
      "Project test discovery (read-only)",
      `Project directory: ${projectRoot}`,
      `Package manager: ${
        discovery.packageManager.name
          ? `${discovery.packageManager.name} (${discovery.packageManager.source})`
          : "none"
      }`,
      `Resolved package manager executable: ${discovery.packageManager.resolvedExecutable ?? "not found on PATH"}`,
      "",
      "Package test scripts:",
    ];
    if (discovery.scripts.length === 0) {
      lines.push("  None.");
    }
    for (const script of discovery.scripts) {
      const status = script.runnable
        ? `runnable: ${script.packageManager} run ${script.name}`
        : `not offered: ${script.reason}`;
      const hooks =
        script.lifecycleHooks.length > 0
          ? script.packageManager === "npm"
            ? `; lifecycle hooks skipped: ${script.lifecycleHooks.join(", ")}`
            : `; lifecycle hooks: ${script.lifecycleHooks.join(", ")}`
          : "";
      lines.push(`  - ${script.name}: ${status}${hooks}`);
    }
    lines.push("", "Test files:");
    if (discovery.testFiles.length === 0) {
      lines.push("  None.");
    }
    for (const file of discovery.testFiles) {
      lines.push(
        `  - ${file.path}: ${file.runnable ? "node-test" : `not directly runnable (${file.reason})`}`,
      );
    }
    lines.push("", "Test candidates:");
    if (discovery.candidates.length === 0) {
      lines.push("  None.");
    }
    for (const candidate of discovery.candidates) {
      lines.push(`  [${candidate.id}] ${candidate.label}`);
      printCommandDetails(lines, candidate.command, projectRoot, "    ");
      if (Array.isArray(candidate.skippedLifecycleHooks) && candidate.skippedLifecycleHooks.length > 0) {
        lines.push(
          `    Skipped lifecycle hooks: ${candidate.skippedLifecycleHooks.join(", ")}`,
        );
      }
    }
    if (discovery.warnings.length > 0) {
      lines.push("", "Warnings:");
      for (const warning of discovery.warnings) lines.push(`  - ${warning}`);
    }
    lines.push("", "No project commands were run.");
    output.write(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errorOutput.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function runMapCommand({ args, cwd, output, errorOutput }) {
  try {
    await requireInitialized(cwd);
    const parsed = parseMapArgs(args);
    if (parsed.error) {
      errorOutput.write(parsed.error);
      return 1;
    }
    const result = await mapProjectTest({ cwd, ...parsed });
    const lines = [
      `Mapped ${result.test.id} to ${parsed.requirementId} criterion ${parsed.criterionNumber} (${result.check.id}).`,
      `  Test: ${result.test.id} (${result.test.kind}) - ${result.test.label}`,
    ];
    printCommandDetails(lines, result.test.command, cwd, "  ");
    if (Array.isArray(result.check.additionalEnv) && result.check.additionalEnv.length > 0) {
      lines.push(
        `  Additional environment variables: ${result.check.additionalEnv.join(", ")}`,
      );
    }
    lines.push(`Plan: ${runPlanPath(cwd, parsed.runId)}`);
    output.write(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errorOutput.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function runPlanCommand({ taskId, cwd, output, errorOutput }) {
  try {
    await requireInitialized(cwd);
    const result = await createVerificationPlan({ cwd, taskId });
    const counts = countMethods(result.plan);
    const criteriaTotal = result.plan.requirements.reduce(
      (total, requirement) => total + requirement.criteria.length,
      0,
    );
    output.write(`Verification run planned: ${result.runId}\n`);
    output.write(`Task: ${taskId}\n`);
    output.write(`Requirement set: version ${result.run.requirementSet.version}\n`);
    output.write(`Requirement set hash: ${result.run.requirementSet.contentHash}\n`);
    output.write(`Requirements: ${result.plan.requirements.length}\n`);
    output.write(
      `Criteria: ${criteriaTotal} (file-inspection: ${counts.fileInspection}, manual-review: ${counts.manualReview}, project-tests: ${counts.projectTests})\n`,
    );
    output.write(
      `Discovered test candidates: ${(result.plan.testCatalog ?? []).length}\n`,
    );
    output.write(`Plan: ${result.planPath}\n`);
    output.write(`Snapshot: ${result.snapshotPath}\n`);
    output.write(
      `Review or edit the plan file before execution. Then run 'agent-qa verify run ${result.runId}'.\n`,
    );
    output.write(
      `To map a discovered test to a criterion, run 'agent-qa verify map ${result.runId} <requirement-id> <criterion-number> <test-id>'.\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errorOutput.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function runRunCommand({
  runId,
  cwd,
  output,
  errorOutput,
  input,
  allowedTestCheckIds,
}) {
  const prompter = createPermissionPrompter({
    input,
    output,
    cwd,
    allowedTestCheckIds,
  });
  try {
    await requireInitialized(cwd);
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeTest: (request) => prompter.authorize(request),
    });
    const summary = result.verdicts.summary;
    output.write(`Verification run completed: ${runId}\n`);
    output.write(`Overall result: ${result.verdicts.overallResult}\n`);
    output.write(
      `Summary: PASS ${summary.pass}, FAIL ${summary.fail}, NEEDS REVIEW ${summary.needsReview}, NOT TESTED ${summary.notTested}\n`,
    );
    for (const verdict of result.verdicts.verdicts) {
      output.write(`  [${verdict.requirementId}] ${verdict.verdict} - ${verdict.description}\n`);
    }
    const projectTestCommands = result.report?.projectTests?.commands?.length ?? 0;
    if (projectTestCommands > 0) {
      output.write(`Project test commands: ${projectTestCommands}\n`);
    }
    output.write(`JSON report: ${result.reportPaths.json}\n`);
    output.write(`Markdown report: ${result.reportPaths.markdown}\n`);
    output.write(`Evidence index: ${runEvidenceIndexPath(cwd, runId)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errorOutput.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  } finally {
    prompter.close();
  }
}

async function runShowCommand({ runId, cwd, output, errorOutput }) {
  try {
    await requireInitialized(cwd);
    const run = await readVerificationRun(cwd, runId);
    const lines = [
      `Verification run: ${run.id}`,
      `Task: ${run.taskId}`,
      `Status: ${run.status}`,
      `Project: ${run.project?.name ?? "unknown"}`,
      `Requirement set: version ${run.requirementSet.version}`,
      `Requirement set hash: ${run.requirementSet.contentHash}`,
      `Approved at: ${run.requirementSet.approvedAt}`,
      `Created: ${run.createdAt}`,
    ];

    if (run.status === VERIFICATION_RUN_STATUS.PLANNED) {
      const { data: plan } = await readRunPlan(cwd, runId);
      lines.push("", "The plan has not run yet.");
      lines.push(`Plan: ${runPlanPath(cwd, runId)}`);
      lines.push("Requirements:");
      printPlanRequirements(lines, plan, cwd);
      printTestCatalog(lines, plan, cwd);
      lines.push(
        "",
        `Map tests with 'agent-qa verify map ${runId} <requirement-id> <criterion-number> <test-id>' or edit the plan JSON.`,
      );
      lines.push("", `Run 'agent-qa verify run ${runId}' to execute the plan.`);
    } else {
      const { data: verdicts } = await readRunVerdicts(cwd, runId);
      const summary = verdicts.summary;
      const integrity = await verifyEvidenceIntegrity(cwd, runId);
      lines.push(`Completed: ${run.completedAt ?? "unknown"}`);
      lines.push(`Overall result: ${verdicts.overallResult}`);
      lines.push(
        `Summary: PASS ${summary.pass}, FAIL ${summary.fail}, NEEDS REVIEW ${summary.needsReview}, NOT TESTED ${summary.notTested}`,
      );
      lines.push("", "Requirement verdicts:");
      for (const verdict of verdicts.verdicts) {
        lines.push(`[${verdict.requirementId}] ${verdict.verdict} - ${verdict.description}`);
        lines.push(`  Method: ${verdict.method}`);
        lines.push(`  Explanation: ${verdict.explanation}`);
        lines.push(`  Evidence: ${verdict.evidenceIds.join(", ")}`);
        lines.push(`  Criteria:`);
        const normalizedExplanation = String(verdict.explanation ?? "")
          .replace(/\s+/g, " ")
          .trim();
        for (const criterion of verdict.criteria) {
          lines.push(
            `    ${criterion.index + 1}. [${criterion.outcome}, ${criterion.method}] ${criterion.criterion}`,
          );
          const summaryText = String(criterion.summary ?? "").trim();
          const normalizedSummary = summaryText.replace(/\s+/g, " ");
          if (normalizedSummary && !normalizedExplanation.includes(normalizedSummary)) {
            lines.push(`       ${summaryText}`);
          }
        }
        const scope = verdict.scope;
        if (scope) {
          const verifiedCount = Array.isArray(scope.verifiedCriteria)
            ? scope.verifiedCriteria.length
            : verdict.criteria.filter((criterion) => criterion.outcome === "pass").length;
          lines.push(`  Verified acceptance criteria: ${verifiedCount} of ${verdict.criteria.length}`);
          const materialScope = Array.isArray(scope.unresolvedScopeQuestions)
            ? scope.unresolvedScopeQuestions
            : [];
          const nonBlockingScope = Array.isArray(scope.nonBlockingInformation)
            ? scope.nonBlockingInformation
            : [];
          if (materialScope.length === 0) {
            lines.push("  Material unresolved scope questions: none");
          } else {
            for (const item of materialScope) {
              lines.push(`  Material unresolved scope question: ${item.text}`);
            }
          }
          if (nonBlockingScope.length > 0) {
            for (const item of nonBlockingScope) {
              lines.push(`  Non-blocking missing information: ${item.text}`);
            }
          }
        }
      }

      const projectTestItems = (integrity.index?.items ?? []).filter((item) => {
        const payload = integrity.payloads?.[item.id];
        return (
          item.method === VERIFICATION_METHODS.PROJECT_TESTS ||
          String(item.kind ?? "").startsWith("project-test") ||
          (payload && payload.method === VERIFICATION_METHODS.PROJECT_TESTS)
        );
      });
      if (projectTestItems.length > 0) {
        lines.push("", "Project test evidence:");
        for (const item of projectTestItems) {
          const payload = integrity.payloads?.[item.id];
          if (!payload) continue;
          const data = payload.data ?? {};
          const command = data.command ?? {};
          const execution = data.execution ?? {};
          const results = data.testResults ?? {};
          lines.push(`[${item.id}] ${payload.summary}`);
          lines.push(`  Test: ${data.test?.id ?? "unknown"} (${data.test?.kind ?? "unknown"}) - ${data.test?.label ?? "unknown"}`);
          lines.push(`  Executable: ${command.executable ?? "unknown"}`);
          lines.push(`  Arguments: ${JSON.stringify(command.args ?? [])}`);
          lines.push(`  Working directory: ${command.workingDirectory ?? "unknown"}`);
          lines.push(`  Timeout: ${command.timeoutMs ?? "unknown"} ms`);
          lines.push(
            `  Permission: ${data.permission?.granted ? "granted" : "not granted"} (${data.permission?.mode ?? "unknown"})`,
          );
          lines.push(
            `  Exit code: ${execution.exitCode ?? "none"}; timed out: ${execution.timedOut ? "yes" : "no"}; output limit exceeded: ${execution.outputLimitExceeded ? "yes" : "no"}`,
          );
          lines.push(
            `  Coverage: ${data.coverage?.complete ? "complete" : "incomplete"} (${data.coverage?.result ?? "unknown"})`,
          );
          lines.push(
            `  Test results: ${results.passed ?? 0} passed, ${results.failed ?? 0} failed, ${results.skipped ?? 0} skipped, ${results.todo ?? 0} todo, ${results.cancelled ?? 0} cancelled`,
          );
          for (const testResult of Array.isArray(results.tests) ? results.tests : []) {
            lines.push(`    ${String(testResult.status ?? "unknown").toUpperCase()}: ${testResult.name ?? "unnamed test"}`);
          }
        }
      }

      if (!integrity.valid) {
        lines.push("", "Warning: evidence integrity check failed.");
        for (const error of integrity.errors) lines.push(`  - ${error}`);
      }
      lines.push("", "Files:");
      lines.push(`  Run: ${runFilePath(cwd, runId)}`);
      lines.push(`  Plan: ${runPlanPath(cwd, runId)}`);
      lines.push(`  Snapshot: ${runSnapshotPath(cwd, runId)}`);
      lines.push(`  Evidence index: ${runEvidenceIndexPath(cwd, runId)}`);
      lines.push(`  JSON report: ${runReportPath(cwd, runId, "json")}`);
      lines.push(`  Markdown report: ${runReportPath(cwd, runId, "md")}`);
    }
    output.write(`${lines.join("\n")}\n`);
    return 0;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errorOutput.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

export async function runVerifyCommand({
  args = [],
  cwd = process.cwd(),
  input = undefined,
  output,
  errorOutput,
}) {
  const errors = errorOutput ?? output;
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    output.write(verificationHelpText);
    return 0;
  }
  const [command, ...rest] = args;
  if (command === "plan") {
    if (rest.length !== 1) {
      errors.write("Usage: agent-qa verify plan <task-id>\n");
      return 1;
    }
    return runPlanCommand({ taskId: rest[0], cwd, output, errorOutput: errors });
  }
  if (command === "discover") {
    return runDiscoverCommand({ args: rest, cwd, output, errorOutput: errors });
  }
  if (command === "map") {
    return runMapCommand({ args: rest, cwd, output, errorOutput: errors });
  }
  if (command === "run") {
    const parsed = parseRunArgs(rest);
    if (parsed.error) {
      errors.write(parsed.error);
      return 1;
    }
    return runRunCommand({
      runId: parsed.runId,
      cwd,
      output,
      errorOutput: errors,
      input,
      allowedTestCheckIds: parsed.allowedTestCheckIds,
    });
  }
  if (command === "show") {
    if (rest.length !== 1) {
      errors.write("Usage: agent-qa verify show <run-id>\n");
      return 1;
    }
    return runShowCommand({ runId: rest[0], cwd, output, errorOutput: errors });
  }
  errors.write(
    `Unknown verify command or option: ${args.join(" ")}\nRun 'agent-qa verify --help' to see available commands.\n`,
  );
  return 1;
}
