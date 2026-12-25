import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isHelpArg, parseCommandArgs } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import { CliError, writeJson } from "../cli/errors.js";
import { getHelpText, getUsage } from "../cli/help.js";
import { readProjectConfig } from "../config.js";
import { isStorageSafetyError } from "../storage/safe-storage.js";
import {
  BROWSER_SERVER_MODE_MANAGED,
  DEFAULT_SERVER_READINESS_TIMEOUT_MS,
  MAX_RECIPE_BYTES,
  resolveApprovedPath,
} from "./browser/policy.js";
import {
  describeBrowserStep,
  extractSyntheticData,
} from "./browser/recipe.js";
import { VERIFICATION_RUN_STATUS, VERIFICATION_METHODS } from "./constants.js";
import { verifyEvidenceIntegrity } from "./evidence.js";
import { VerificationError } from "./errors.js";
import { discoverProjectTests } from "./project-tests/discovery.js";
import { evaluateTaskCompletion } from "./acceptance.js";
import { formatCoverageText, loadRunCoverage } from "./authoring/coverage.js";
import { runAuthoringVerifyCommand } from "./authoring/commands.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapBrowserRecipe,
  mapProjectTest,
} from "./service.js";
import {
  readRunContext,
  readRunPlan,
  readRunVerdicts,
  readVerificationRun,
  runContextPath,
  runEvidenceIndexPath,
  runFilePath,
  runPlanPath,
  runReportPath,
  runSnapshotPath,
} from "./store.js";

export const verificationHelpText = getHelpText("verify");

const MAP_USAGE = `Usage: ${getUsage("verify map")}\n`;
const BROWSER_MAP_USAGE = `Usage: ${getUsage("verify browser map")}\n`;
const RUN_USAGE = `Usage: ${getUsage("verify run")}\n`;

async function requireInitialized(cwd) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    throw new VerificationError(error.message, "CONFIG_READ_FAILED");
  }
  if (!config) {
    throw new VerificationError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  return config;
}

function countMethods(plan) {
  let fileInspection = 0;
  let manualReview = 0;
  let projectTests = 0;
  let browser = 0;
  for (const requirement of plan.requirements) {
    for (const criterion of requirement.criteria) {
      if (criterion.method === VERIFICATION_METHODS.FILE_INSPECTION) fileInspection += 1;
      else if (criterion.method === VERIFICATION_METHODS.PROJECT_TESTS) projectTests += 1;
      else if (criterion.method === VERIFICATION_METHODS.BROWSER) browser += 1;
      else manualReview += 1;
    }
  }
  return { fileInspection, manualReview, projectTests, browser };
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

function printBrowserConfig(lines, plan, config = null) {
  const browser = plan.browser;
  if (!browser || typeof browser !== "object" || Array.isArray(browser)) return;
  lines.push("", "Browser configuration:");
  lines.push(`  Engine: ${browser.engine ?? "playwright"} (${browser.browser ?? "chromium"})`);
  const serverMode = browser.server?.mode ?? "existing";
  lines.push(`  Server mode: ${serverMode}`);
  if (serverMode === BROWSER_SERVER_MODE_MANAGED) {
    const readinessTimeoutMs = Number.isInteger(browser.server?.readinessTimeoutMs)
      ? browser.server.readinessTimeoutMs
      : DEFAULT_SERVER_READINESS_TIMEOUT_MS;
    lines.push(`  Readiness timeout: ${readinessTimeoutMs} ms`);
    const command = config?.developmentServer?.command;
    lines.push(
      `  Development server command: ${
        typeof command === "string" && command.trim().length > 0
          ? command.trim()
          : "(not configured)"
      }`,
    );
  }
  lines.push(`  Base URL: ${browser.baseUrl ?? "(not set)"}`);
  const timeoutMs = Number.isInteger(browser.timeoutMs) ? browser.timeoutMs : 30000;
  lines.push(`  Timeout: ${timeoutMs} ms`);
}

function printBrowserRecipeLines(lines, plan, check, indent = "        ") {
  const steps = Array.isArray(check.recipe?.steps) ? check.recipe.steps : [];
  const firstGoto = steps.find((step) => step?.action === "goto");
  const baseUrl = plan.browser?.baseUrl;
  if (firstGoto && typeof baseUrl === "string") {
    const resolved = resolveApprovedPath(baseUrl, firstGoto.path);
    if (resolved.valid) lines.push(`${indent}URL: ${resolved.url}`);
  }
  if (Number.isInteger(check.timeoutMs)) {
    lines.push(`${indent}Timeout: ${check.timeoutMs} ms`);
  }
  lines.push(`${indent}Ordered browser actions and assertions:`);
  steps.forEach((step, index) => {
    lines.push(`${indent}  ${index + 1}. ${describeBrowserStep(step)}`);
  });
  const synthetic = extractSyntheticData(check.recipe);
  if (synthetic.length > 0) {
    lines.push(`${indent}Synthetic test data:`);
    for (const entry of synthetic) {
      if (entry.action === "fill") {
        lines.push(
          `${indent}  - fill ${entry.target} = ${JSON.stringify(entry.value)}${entry.sensitive ? " (sensitive)" : ""}`,
        );
      } else {
        lines.push(
          `${indent}  - select-option ${entry.target} = ${JSON.stringify(entry.values)}`,
        );
      }
    }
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
      if (criterion.method === VERIFICATION_METHODS.BROWSER) {
        lines.push(
          `    Criterion ${criterion.index + 1} (${criterion.method}): ${criterion.criterion}`,
        );
        for (const check of criterion.checks) {
          lines.push(`      Check ${check.id}: browser recipe`);
          printBrowserRecipeLines(lines, plan, check, "        ");
        }
        continue;
      }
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
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS["verify map"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("verify map"),
    ...parseOptions,
  });
  if (parsed.help) return parsed;
  const [runId, requirementId, criterionText, testId] = parsed.positionals;
  if (!/^[1-9]\d*$/.test(criterionText)) {
    throw new CliError("Criterion number must be a positive integer.", {
      code: "INVALID_ARGUMENTS",
      usage: getUsage("verify map"),
    });
  }
  let timeoutMs = null;
  if (parsed.options.timeout !== undefined) {
    if (!/^[1-9]\d*$/.test(parsed.options.timeout)) {
      throw new CliError("Usage: --timeout needs a positive integer in milliseconds.", {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify map"),
      });
    }
    timeoutMs = Number(parsed.options.timeout);
  }
  return {
    runId,
    requirementId,
    criterionNumber: Number(criterionText),
    testId,
    timeoutMs,
    additionalEnv: parsed.options.env ?? [],
    json: parsed.options.json === true,
  };
}

function parsePlanArgs(args) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS["verify plan"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("verify plan"),
    ...parseOptions,
  });
  if (parsed.help) return parsed;
  return {
    taskId: parsed.positionals[0],
    fromRunId: parsed.options.from ?? null,
    json: parsed.options.json === true,
  };
}

function printReuseWorkspaceChanges(lines, changes, indent = "  ") {
  if (!changes || typeof changes !== "object") {
    lines.push(`${indent}Workspace changes since source run: not recorded.`);
    return;
  }
  const counts = changes.counts ?? {};
  if (changes.status === "available") {
    lines.push(
      `${indent}Workspace changes since source run: added ${counts.added ?? 0}, modified ${counts.modified ?? 0}, removed ${counts.removed ?? 0}, unchanged ${counts.unchanged ?? 0}.`,
    );
  } else if (changes.status === "incomplete") {
    lines.push(
      `${indent}Workspace changes since source run: incomplete (added ${counts.added ?? 0}, modified ${counts.modified ?? 0}, removed ${counts.removed ?? 0}).`,
    );
  } else {
    lines.push(`${indent}Workspace changes since source run: unavailable.`);
  }
  for (const reason of Array.isArray(changes.reasons) ? changes.reasons : []) {
    lines.push(`${indent}  Reason: ${reason}`);
  }
  if (changes.status !== "unavailable") {
    const pushPaths = (label, items) => {
      if (!Array.isArray(items) || items.length === 0) return;
      lines.push(`${indent}  ${label}:`);
      for (const item of items) lines.push(`${indent}    - ${item}`);
    };
    pushPaths("Added files", changes.added);
    pushPaths("Modified files", changes.modified);
    pushPaths("Removed files", changes.removed);
    if (changes.truncated) {
      lines.push(
        `${indent}  The list is truncated to ${changes.limits?.maxListedPaths ?? "the configured limit"} paths per change type. Counts include every detected path.`,
      );
    }
  }
  lines.push(`${indent}No file contents were stored.`);
}

function printReuseTrace(lines, plan) {
  const source = plan?.derivedFrom;
  if (!source || typeof source !== "object") return;
  lines.push("", "Re-verification source:");
  lines.push(`  Source run: ${source.sourceRunId ?? "unknown"}`);
  lines.push(`  Source plan hash: ${source.sourcePlanHash ?? "unknown"}`);
  const review =
    plan.mappingReview && typeof plan.mappingReview === "object" ? plan.mappingReview : {};
  const preserved = Array.isArray(review.preserved) ? review.preserved : [];
  const dropped = Array.isArray(review.dropped) ? review.dropped : [];
  lines.push(`  Preserved mappings: ${preserved.length}`);
  for (const entry of preserved) {
    const label = `${entry.requirementId ?? "unknown"} criterion ${
      Number.isInteger(entry.criterionIndex) ? entry.criterionIndex + 1 : "unknown"
    } (${entry.method ?? "unknown"})`;
    const testDetail =
      typeof entry.testId === "string"
        ? ` - test ${entry.sourceTestId ?? "unknown"} -> ${entry.testId}`
        : "";
    lines.push(
      `    - ${label}${testDetail}: ${entry.reason ?? "Mapping was preserved."}`,
    );
  }
  lines.push(`  Dropped mappings: ${dropped.length}`);
  for (const entry of dropped) {
    const label = `${entry.requirementId ?? "unknown"} criterion ${
      Number.isInteger(entry.criterionIndex) ? entry.criterionIndex + 1 : "unknown"
    } (${entry.method ?? "unknown"})`;
    const testDetail =
      typeof entry.sourceTestId === "string" ? ` - test ${entry.sourceTestId}` : "";
    const fallback = entry.fallbackMethod
      ? ` Criterion falls back to ${entry.fallbackMethod}.`
      : "";
    lines.push(
      `    - ${label}${testDetail}: ${entry.reason ?? "Mapping was dropped."}${fallback}`,
    );
  }
  printReuseWorkspaceChanges(lines, source.workspaceChanges, "  ");
}

export function parseRunArgs(args) {
  try {
    const { options: optionSpec, ...parseOptions } =
      COMMAND_ARGUMENT_SPECS["verify run"];
    const parsed = parseCommandArgs(args, optionSpec, {
      usage: getUsage("verify run"),
      ...parseOptions,
    });
    if (parsed.help) return parsed;
    return {
      runId: parsed.positionals[0],
      allowedTestCheckIds: new Set(parsed.options.allowTest ?? []),
      allowedBrowserCheckIds: new Set(parsed.options.allowBrowser ?? []),
      allowedServer: parsed.options.allowServer === true,
      json: parsed.options.json === true,
    };
  } catch (error) {
    const message =
      error instanceof Error && typeof error.message === "string" && error.message.trim()
        ? error.message.trim()
        : RUN_USAGE;
    return { error: `${message}\n${RUN_USAGE}`, message };
  }
}

function parseBrowserMapArgs(args) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["verify browser map"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("verify browser map"),
    ...parseOptions,
  });
  if (parsed.help) return parsed;
  const [runId, requirementId, criterionText, recipePath] = parsed.positionals;
  if (!/^[1-9]\d*$/.test(criterionText)) {
    throw new CliError("Criterion number must be a positive integer.", {
      code: "INVALID_ARGUMENTS",
      usage: getUsage("verify browser map"),
    });
  }
  let timeoutMs = null;
  if (parsed.options.timeout !== undefined) {
    if (!/^[1-9]\d*$/.test(parsed.options.timeout)) {
      throw new CliError("Usage: --timeout needs a positive integer in milliseconds.", {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify browser map"),
      });
    }
    timeoutMs = Number(parsed.options.timeout);
  }
  return {
    runId,
    requirementId,
    criterionNumber: Number(criterionText),
    recipePath,
    timeoutMs,
    json: parsed.options.json === true,
  };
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

export function createPermissionPrompter({
  input,
  output,
  cwd,
  allowedTestCheckIds,
  allowedBrowserCheckIds = new Set(),
  allowedServer = false,
}) {
  let reader = null;
  const ensureReader = () => {
    if (!reader) reader = createLineReader(input, output);
    return reader;
  };
  return {
    async authorize(request) {
      if (allowedTestCheckIds.has(request.checkId)) {
        return { granted: true, mode: "flag" };
      }
      const lineReader = ensureReader();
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
      const answer = await lineReader.nextLine();
      output.write("\n");
      return {
        granted: /^y(?:es)?$/i.test(String(answer ?? "").trim()),
        mode: "prompt",
      };
    },
    async authorizeBrowser(request) {
      if (allowedBrowserCheckIds.has(request.checkId)) {
        return { granted: true, mode: "flag" };
      }
      const lineReader = ensureReader();
      output.write(
        `\nPermission required for browser check ${request.checkId} (${request.requirementId}, criterion ${request.criterionIndex + 1}):\n`,
      );
      output.write(
        `  Requirement: ${request.requirementId} - ${request.requirementDescription ?? ""}\n`,
      );
      output.write(`  Criterion: ${request.criterionText}\n`);
      output.write(`  URL: ${request.url}\n`);
      output.write(`  Base URL: ${request.baseUrl}\n`);
      output.write(
        `  Browser: ${request.browserName ?? "chromium"} (${request.engine ?? "playwright"}); server mode: ${request.serverMode ?? "existing"}\n`,
      );
      if (request.managedServer) {
        output.write(
          "  Development server: managed by Veriqo (started after separate permission; stopped after browser checks)\n",
        );
      }
      output.write(`  Timeout: ${request.timeoutMs} ms\n`);
      output.write("  Ordered browser actions and assertions:\n");
      const steps = Array.isArray(request.recipe?.steps) ? request.recipe.steps : [];
      steps.forEach((step, index) => {
        output.write(`    ${index + 1}. ${describeBrowserStep(step)}\n`);
      });
      output.write("  Synthetic test data:\n");
      if (!Array.isArray(request.syntheticData) || request.syntheticData.length === 0) {
        output.write("    None.\n");
      } else {
        for (const entry of request.syntheticData) {
          if (entry.action === "fill") {
            output.write(
              `    - fill ${entry.target} = ${JSON.stringify(entry.value)}${entry.sensitive ? " (sensitive; redacted from saved evidence)" : ""}\n`,
            );
          } else {
            output.write(
              `    - select-option ${entry.target} = ${JSON.stringify(entry.values)}\n`,
            );
          }
        }
      }
      output.write("Run this browser check? [y/N] ");
      const answer = await lineReader.nextLine();
      output.write("\n");
      return {
        granted: /^y(?:es)?$/i.test(String(answer ?? "").trim()),
        mode: "prompt",
      };
    },
    async authorizeServer(request) {
      if (allowedServer === true) {
        return { granted: true, mode: "flag" };
      }
      const lineReader = ensureReader();
      output.write("\nPermission required to start the development server:\n");
      output.write(`  Command: ${request.command}\n`);
      const resolved =
        request.resolvedExecutable &&
        request.resolvedExecutable !== request.requestedExecutable
          ? ` (resolved: ${request.resolvedExecutable})`
          : "";
      output.write(`  Executable: ${request.requestedExecutable}${resolved}\n`);
      if (request.windowsWrapper) {
        output.write(
          `  Windows wrapper: ${request.windowsWrapper} (shell disabled; .cmd shim only)\n`,
        );
      }
      output.write(`  Arguments: ${JSON.stringify(request.args ?? [])}\n`);
      output.write(`  Working directory: . (${request.cwd})\n`);
      output.write(
        `  Environment: minimal allowlist (${(request.environment?.passedNames ?? []).join(", ") || "none"})\n`,
      );
      output.write(`  Base URL: ${request.baseUrl}\n`);
      output.write(`  Readiness timeout: ${request.readinessTimeoutMs} ms\n`);
      const checks = Array.isArray(request.browserChecks) ? request.browserChecks : [];
      output.write(
        `  Browser checks that need this server: ${
          checks.length > 0
            ? checks
                .map(
                  (entry) =>
                    `${entry.checkId} (${entry.requirementId} criterion ${entry.criterionIndex + 1})`,
                )
                .join(", ")
            : "none"
        }\n`,
      );
      output.write(
        "  Veriqo will start this process and stop only the process tree it started.\n",
      );
      output.write("Start this development server command? [y/N] ");
      const answer = await lineReader.nextLine();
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

async function runDiscoverCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["verify discover"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("verify discover"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText("verify discover"));
    return 0;
  }
  await requireInitialized(cwd);
  const projectRoot = resolve(cwd);
  const discovery = await discoverProjectTests({ cwd: projectRoot });
  if (parsed.options.json) {
    writeJson(output, discovery);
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
}

async function runMapCommand({ args, cwd, output }) {
  const parsed = parseMapArgs(args);
  if (parsed.help) {
    output.write(getHelpText("verify map"));
    return 0;
  }
  await requireInitialized(cwd);
  const result = await mapProjectTest({ cwd, ...parsed });
  const planPath = runPlanPath(cwd, parsed.runId);
  if (parsed.json) {
    writeJson(output, {
      runId: parsed.runId,
      requirementId: parsed.requirementId,
      criterionNumber: parsed.criterionNumber,
      checkId: result.check.id,
      check: result.check,
      test: result.test,
      planPath,
    });
    return 0;
  }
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
  lines.push(`Plan: ${planPath}`);
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runPlanCommand({ taskId, fromRunId = null, json = false, cwd, output }) {
  await requireInitialized(cwd);
  const result = await createVerificationPlan({ cwd, taskId, fromRunId });
  const counts = countMethods(result.plan);
  const criteriaTotal = result.plan.requirements.reduce(
    (total, requirement) => total + requirement.criteria.length,
    0,
  );
  if (json) {
    writeJson(output, {
      runId: result.runId,
      taskId,
      requirementSet: result.run.requirementSet,
      requirements: result.plan.requirements.length,
      criteriaTotal,
      counts,
      discoveredTestCandidates: (result.plan.testCatalog ?? []).length,
      planPath: result.planPath,
      snapshotPath: result.snapshotPath,
      plan: result.plan,
    });
    return 0;
  }
  output.write(`Verification run planned: ${result.runId}\n`);
  output.write(`Task: ${taskId}\n`);
  output.write(`Requirement set: version ${result.run.requirementSet.version}\n`);
  output.write(`Requirement set hash: ${result.run.requirementSet.contentHash}\n`);
  output.write(`Requirements: ${result.plan.requirements.length}\n`);
  output.write(
    `Criteria: ${criteriaTotal} (file-inspection: ${counts.fileInspection}, manual-review: ${counts.manualReview}, project-tests: ${counts.projectTests}, browser: ${counts.browser})\n`,
  );
  output.write(
    `Discovered test candidates: ${(result.plan.testCatalog ?? []).length}\n`,
  );
  output.write(`Plan: ${result.planPath}\n`);
  output.write(`Snapshot: ${result.snapshotPath}\n`);
  if (result.plan.derivedFrom) {
    const reuseLines = [];
    printReuseTrace(reuseLines, result.plan);
    output.write(`${reuseLines.join("\n")}\n`);
  }
  output.write(
    `Review or edit the plan file before execution. Then run 'veriqo verify run ${result.runId}'.\n`,
  );
  output.write(
    `To map a discovered test to a criterion, run 'veriqo verify map ${result.runId} <requirement-id> <criterion-number> <test-id>'.\n`,
  );
  output.write(
    `To map a browser recipe, set browser.baseUrl in plan.json, then run 'veriqo verify browser map ${result.runId} <requirement-id> <criterion-number> <recipe.json>'.\n`,
  );
  return 0;
}

async function runBrowserMapCommand({ args, cwd, output }) {
  const parsed = parseBrowserMapArgs(args);
  if (parsed.help) {
    output.write(getHelpText("verify browser map"));
    return 0;
  }
  await requireInitialized(cwd);
  const recipePath = resolve(cwd, parsed.recipePath);
  let raw;
  try {
    raw = await readFile(recipePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new VerificationError(
        `Browser recipe file not found: ${parsed.recipePath}`,
        "RECIPE_NOT_FOUND",
      );
    }
    throw new VerificationError(
      `Could not read browser recipe file: ${error.code ?? "read error"}`,
      "RECIPE_READ_FAILED",
    );
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_RECIPE_BYTES) {
    throw new VerificationError(
      `Browser recipe file must be ${MAX_RECIPE_BYTES} bytes or smaller.`,
      "RECIPE_TOO_LARGE",
    );
  }
  let recipe;
  try {
    recipe = JSON.parse(raw);
  } catch (error) {
    throw new VerificationError(
      `Browser recipe is not valid JSON: ${error.message}`,
      "INVALID_BROWSER_RECIPE",
    );
  }
  const result = await mapBrowserRecipe({
    cwd,
    runId: parsed.runId,
    requirementId: parsed.requirementId,
    criterionNumber: parsed.criterionNumber,
    recipe,
    timeoutMs: parsed.timeoutMs,
  });
  const planPath = runPlanPath(cwd, parsed.runId);
  if (parsed.json) {
    writeJson(output, {
      runId: parsed.runId,
      requirementId: parsed.requirementId,
      criterionNumber: parsed.criterionNumber,
      checkId: result.check.id,
      check: result.check,
      requirement: result.requirement,
      criterion: result.criterion,
      baseUrl: result.baseUrl ?? result.plan.browser.baseUrl,
      planPath,
    });
    return 0;
  }
  const lines = [
    `Mapped browser recipe to ${parsed.requirementId} criterion ${parsed.criterionNumber} (${result.check.id}).`,
    `  Requirement: ${result.requirement.requirementId} - ${result.requirement.description}`,
    `  Criterion: ${result.criterion.criterion}`,
    `  Base URL: ${result.plan.browser.baseUrl}`,
  ];
  printBrowserRecipeLines(lines, result.plan, result.check, "  ");
  lines.push(`Plan: ${planPath}`);
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runRunCommand({
  runId,
  json = false,
  cwd,
  output,
  errorOutput,
  input,
  allowedTestCheckIds,
  allowedBrowserCheckIds,
  allowedServer,
}) {
  const prompter = createPermissionPrompter({
    input,
    output: json ? errorOutput : output,
    cwd,
    allowedTestCheckIds,
    allowedBrowserCheckIds,
    allowedServer,
  });
  try {
    await requireInitialized(cwd);
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeTest: (request) => prompter.authorize(request),
      authorizeBrowser: (request) => prompter.authorizeBrowser(request),
      authorizeServer: (request) => prompter.authorizeServer(request),
    });
    const summary = result.verdicts.summary;
    if (json) {
      writeJson(output, {
        runId,
        status: result.run.status,
        overallResult: result.verdicts.overallResult,
        summary,
        verdicts: result.verdicts.verdicts,
        projectTestCommands: result.report?.projectTests?.commands ?? [],
        browserSummary: result.report?.browser?.summary ?? null,
        serverSummary: result.report?.server?.summary ?? null,
        reportPaths: result.reportPaths,
        evidenceIndexPath: runEvidenceIndexPath(cwd, runId),
        run: result.run,
        report: result.report,
      });
      return 0;
    }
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
    const browserChecks = result.report?.browser?.summary?.totalChecks ?? 0;
    if (browserChecks > 0) {
      output.write(`Browser checks: ${browserChecks}\n`);
    }
    const serverSummary = result.report?.server?.summary;
    if (serverSummary && serverSummary.totalServers > 0) {
      output.write(
        `Development server: ${serverSummary.readyServers} ready, ${serverSummary.blockedServers} blocked, ${serverSummary.failedServers} failed, cleanup failed ${serverSummary.cleanupFailed}\n`,
      );
    }
    output.write(`JSON report: ${result.reportPaths.json}\n`);
    output.write(`Markdown report: ${result.reportPaths.markdown}\n`);
    output.write(`Evidence index: ${runEvidenceIndexPath(cwd, runId)}\n`);
    return 0;
  } finally {
    prompter.close();
  }
}

function printBrowserEvidence(lines, integrity, runId) {
  const items = (integrity.index?.items ?? []).filter((item) => {
    const payload = integrity.payloads?.[item.id];
    return (
      payload &&
      item.kind !== "development-server" &&
      (item.method === VERIFICATION_METHODS.BROWSER ||
        String(item.kind ?? "").startsWith("browser"))
    );
  });
  if (items.length === 0) return;
  lines.push("", "Browser verification evidence:");
  for (const item of items) {
    const payload = integrity.payloads[item.id];
    const data = payload.data ?? {};
    lines.push(`[${item.id}] ${payload.summary}`);
    lines.push(
      `  Requirement: ${data.requirementId ?? "unknown"} criterion ${Number.isInteger(data.criterionIndex) ? data.criterionIndex + 1 : "unknown"}`,
    );
    lines.push(
      `  Browser: ${data.browser?.engine ?? "playwright"} (${data.browser?.name ?? "chromium"}); server mode: ${data.browser?.serverMode ?? "existing"}`,
    );
    if (data.server) {
      lines.push(
        `  Development server: ${data.server.mode ?? "managed"} (${data.server.result ?? "unknown"}); started by Veriqo: ${data.server.startedByAgentQa ? "yes" : "no"}`,
      );
    }
    lines.push(`  Base URL: ${data.baseUrl ?? "unknown"}`);
    lines.push(`  URL: ${data.page?.url || "unknown"}`);
    lines.push(`  Page title: ${data.page?.title || "(none)"}`);
    lines.push(`  Timeout: ${data.timeoutMs ?? "unknown"} ms`);
    lines.push(
      `  Permission: ${data.permission?.granted ? "granted" : "not granted"} (${data.permission?.mode ?? "unknown"})`,
    );
    lines.push(`  Result: ${data.result ?? "unknown"}`);
    lines.push(
      `  Started: ${data.execution?.startedAt ?? "not run"}; completed: ${data.execution?.completedAt ?? "not run"}; duration: ${data.execution?.durationMs ?? 0} ms`,
    );
    if (data.policy?.message) lines.push(`  Policy: ${data.policy.message}`);
    if (data.error?.message) {
      lines.push(`  Error: ${data.error.code ?? "error"}: ${data.error.message}`);
    }
    if (Array.isArray(data.setupInstructions) && data.setupInstructions.length > 0) {
      lines.push("  Setup instructions:");
      for (const instruction of data.setupInstructions) {
        lines.push(`    ${instruction.trim()}`);
      }
    }
    const recipeSteps = Array.isArray(data.recipe?.steps) ? data.recipe.steps : [];
    if (recipeSteps.length > 0) {
      lines.push("  Browser recipe:");
      recipeSteps.forEach((step, index) => {
        lines.push(`    ${index + 1}. ${describeBrowserStep(step)}`);
      });
    }
    const steps = Array.isArray(data.steps) ? data.steps : [];
    if (steps.length > 0) {
      lines.push("  Ordered actions and assertion outcomes:");
      for (const step of steps) {
        lines.push(`    ${step.order}. [${step.status ?? "unknown"}] ${step.description ?? step.action}`);
        if (step.outcome) {
          lines.push(
            `       Assertion outcome: ${step.outcome}; expected: ${JSON.stringify(step.expected ?? null)}; observed: ${JSON.stringify(step.observed ?? null)}`,
          );
        }
        if (step.error) {
          lines.push(`       Error: ${step.error.code}: ${step.error.message}`);
        }
        if (step.reason) lines.push(`       Reason: ${step.reason}`);
      }
    }
    const assertions = Array.isArray(data.assertions) ? data.assertions : [];
    if (assertions.length > 0) {
      lines.push("  Assertions:");
      for (const assertion of assertions) {
        lines.push(
          `    ${assertion.order}. ${assertion.action} [${assertion.outcome}] expected ${JSON.stringify(assertion.expected ?? null)}, observed ${JSON.stringify(assertion.observed ?? null)}`,
        );
        if (assertion.error) {
          lines.push(`       Error: ${assertion.error.code}: ${assertion.error.message}`);
        }
      }
    }
    lines.push("  Page text snippet:");
    if (data.pageText?.snippet) {
      for (const snippetLine of String(data.pageText.snippet).split("\n")) {
        lines.push(`    ${snippetLine}`);
      }
      if (data.pageText.truncated) lines.push("    (truncated)");
    } else {
      lines.push("    (empty)");
    }
    lines.push(`  Console errors: ${data.consoleErrors?.length ?? 0}`);
    for (const entry of data.consoleErrors ?? []) lines.push(`    - ${entry.text}`);
    lines.push(`  Uncaught page errors: ${data.pageErrors?.length ?? 0}`);
    for (const entry of data.pageErrors ?? []) {
      lines.push(`    - ${entry.name ?? "Error"}: ${entry.message ?? ""}`);
    }
    lines.push(`  Failed network requests: ${data.failedRequests?.length ?? 0}`);
    for (const entry of data.failedRequests ?? []) {
      lines.push(`    - ${entry.method ?? "GET"} ${entry.url ?? ""} (${entry.failure ?? "failed"})`);
    }
    lines.push(`  HTTP error responses: ${data.httpErrors?.length ?? 0}`);
    for (const entry of data.httpErrors ?? []) {
      lines.push(`    - ${entry.status ?? "unknown"} ${entry.method ?? "GET"} ${entry.url ?? ""}`);
    }
    lines.push(`  Blocked requests: ${data.blockedRequests?.length ?? 0}`);
    for (const entry of data.blockedRequests ?? []) {
      lines.push(`    - ${entry.method ?? "GET"} ${entry.url ?? ""} (${entry.reason ?? "blocked"})`);
    }
    lines.push(`  Blocked browser actions: ${data.policyViolations?.length ?? 0}`);
    for (const entry of data.policyViolations ?? []) {
      lines.push(`    - ${entry.type ?? "policy-violation"}${entry.url ? `: ${entry.url}` : ""}`);
    }
    const screenshots = Array.isArray(data.artifacts?.screenshots)
      ? data.artifacts.screenshots
      : [];
    lines.push(`  Screenshots: ${screenshots.length}`);
    for (const screenshot of screenshots) {
      lines.push(
        `    - ${screenshot.label ?? "screenshot"} [${screenshot.evidenceId ?? "unknown"}]: .agent-qa/evidence/${runId}/${screenshot.file} (SHA-256 ${screenshot.contentHash}, ${screenshot.size} bytes, captured ${screenshot.capturedAt ?? "unknown"})`,
      );
    }
    for (const error of data.screenshotErrors ?? []) {
      lines.push(`  Screenshot error (${error.label}): ${error.code}: ${error.message}`);
    }
  }
}

function printServerEvidence(lines, integrity, runId) {
  const items = (integrity.index?.items ?? []).filter(
    (item) => item.kind === "development-server",
  );
  if (items.length === 0) return;
  lines.push("", "Development server evidence:");
  for (const item of items) {
    const payload = integrity.payloads?.[item.id];
    if (!payload) continue;
    const data = payload.data ?? {};
    const command = data.command ?? {};
    const environment = data.environment ?? {};
    const stop = data.stop ?? {};
    lines.push(`[${item.id}] ${payload.summary}`);
    lines.push(`  Result: ${data.result ?? "unknown"} (status: ${data.status ?? "unknown"})`);
    lines.push(`  Server mode: ${data.mode ?? "managed"}`);
    lines.push(`  Configured command: ${command.requested ?? "(not set)"}`);
    const resolved =
      command.resolvedExecutable &&
      command.resolvedExecutable !== command.requestedExecutable
        ? ` (resolved: ${command.resolvedExecutable})`
        : "";
    lines.push(`  Executable: ${command.requestedExecutable ?? "unknown"}${resolved}`);
    lines.push(`  Arguments: ${JSON.stringify(command.requestedArgs ?? command.args ?? [])}`);
    lines.push(`  Working directory: ${command.cwd ?? "unknown"}`);
    if (command.windowsWrapper) {
      lines.push(`  Windows wrapper: ${command.windowsWrapper} (shell disabled)`);
    }
    lines.push(
      `  Environment policy: ${environment.policy ?? "minimal-allowlist"}; passed names: ${(environment.passedNames ?? []).join(", ") || "none"}`,
    );
    lines.push(
      `  Permission: ${data.permission?.granted ? "granted" : "not granted"} (${data.permission?.mode ?? "unknown"})`,
    );
    lines.push(`  Base URL: ${data.baseUrl ?? "unknown"}`);
    lines.push(
      `  Readiness timeout: ${data.readinessTimeoutMs ?? "unknown"} ms; started by Veriqo: ${data.startedByAgentQa ? "yes" : "no"}; ready at: ${data.readyAt ?? "not ready"} (${data.readinessProbes ?? 0} probes, ${data.readinessDurationMs ?? "unknown"} ms)`,
    );
    lines.push(`  Started: ${data.startedAt ?? "not run"}`);
    lines.push(
      `  Process: pid ${data.process?.pid ?? "none"}; exit code ${data.process?.exitCode ?? "none"}; signal ${data.process?.signal ?? "none"}`,
    );
    lines.push(
      `  Stop: attempted ${stop.attempted ? "yes" : "no"}; completed ${stop.completed ? "yes" : "no"}; method ${stop.method ?? "unknown"}; forced ${stop.forced ? "yes" : "no"}; stopped at ${stop.stoppedAt ?? "not stopped"}; duration ${stop.durationMs ?? "unknown"} ms`,
    );
    if (stop.error) lines.push(`  Stop error: ${stop.error}`);
    if (data.error?.message) {
      lines.push(`  Error: ${data.error.code ?? "error"}: ${data.error.message}`);
    }
    if (data.logs?.stdout) {
      lines.push("  Server standard output:");
      for (const line of String(data.logs.stdout).split("\n")) lines.push(`    ${line}`);
      if (data.logs.stdoutTruncated) lines.push("    (truncated)");
    }
    if (data.logs?.stderr) {
      lines.push("  Server standard error:");
      for (const line of String(data.logs.stderr).split("\n")) lines.push(`    ${line}`);
      if (data.logs.stderrTruncated) lines.push("    (truncated)");
    }
    const checks = Array.isArray(data.browserChecks) ? data.browserChecks : [];
    if (checks.length > 0) {
      lines.push(
        `  Browser checks using this server: ${checks.map((entry) => entry.checkId).join(", ")}`,
      );
    }
  }
}

function printWorkspaceContext(lines, context, contextHash) {
  if (!context || typeof context !== "object") {
    lines.push("", "Workspace verification state: not recorded for this run.");
    return;
  }
  const workspace = context.workspace ?? {};
  lines.push("", "Workspace verification state:");
  lines.push(`  Algorithm: ${workspace.algorithm ?? "unknown"}`);
  if (contextHash) lines.push(`  Context SHA-256: ${contextHash}`);
  for (const [label, state] of [
    ["Before", workspace.before],
    ["After", workspace.after],
  ]) {
    if (!state) {
      lines.push(`  ${label}: unavailable`);
      continue;
    }
    lines.push(
      `  ${label}: ${state.fingerprint ?? "unknown"} (${state.complete ? "complete" : "incomplete"}; ${state.files ?? 0} files; ${state.bytesHashed ?? 0} bytes; limits ${JSON.stringify(state.limits ?? {})})`,
    );
    if (Array.isArray(state.incompleteReasons) && state.incompleteReasons.length > 0) {
      lines.push(`    Incomplete reasons: ${state.incompleteReasons.join(", ")}`);
    }
  }
  lines.push(`  Stable during run: ${workspace.stable ? "yes" : "no"}`);
  lines.push(`  Changed during run: ${workspace.changedDuringRun ? "yes" : "no"}`);
  if (workspace.beforeError) lines.push(`  Before error: ${workspace.beforeError}`);
  if (workspace.afterError) lines.push(`  After error: ${workspace.afterError}`);

  const git = context.gitChanges;
  lines.push("", "Git changes at verification time:");
  if (!git || typeof git !== "object") {
    lines.push("  Not recorded for this run.");
    return;
  }
  if (!git.available) {
    lines.push(`  Available: no (${git.reason ?? "Git information is not available."})`);
    if (git.commit) lines.push(`  Commit: ${git.commit}`);
    if (git.branch) lines.push(`  Branch: ${git.branch}`);
    return;
  }
  lines.push(`  Available: yes`);
  lines.push(`  Commit: ${git.commit ?? "none"}`);
  lines.push(
    `  Branch: ${git.branch ?? (git.detached ? "detached HEAD" : "unknown")}`,
  );
  const counts = git.counts ?? {};
  lines.push(
    `  Changed: ${counts.changed ?? 0}; added: ${counts.added ?? 0}; deleted: ${counts.deleted ?? 0}; renamed: ${counts.renamed ?? 0}; untracked: ${counts.untracked ?? 0}`,
  );
  lines.push(`  Truncated: ${git.truncated ? "yes" : "no"}`);
  lines.push(
    `  Sensitive paths omitted: ${git.sensitiveSkipped ?? 0}; Veriqo paths omitted: ${git.agentQaExcluded ?? 0}`,
  );
  const pushPaths = (label, items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    lines.push(`  ${label}:`);
    for (const item of items) lines.push(`    - ${item}`);
  };
  pushPaths("Changed paths", git.changed);
  pushPaths("Added paths", git.added);
  pushPaths("Deleted paths", git.deleted);
  if (Array.isArray(git.renamed) && git.renamed.length > 0) {
    lines.push("  Renamed paths:");
    for (const item of git.renamed) {
      lines.push(`    - ${item.from ?? "unknown"} -> ${item.path ?? "unknown"}`);
    }
  }
  pushPaths("Untracked paths", git.untracked);
  lines.push("  No diff contents were stored.");
}

function formatCompletionText(result) {
  const lines = [
    `Task completion: ${result.result}`,
    `Task: ${result.taskId}`,
    `Assessed at: ${result.assessedAt}`,
    `Explanation: ${result.explanation}`,
  ];
  const run = result.latestCompletedRun;
  if (run) {
    lines.push(`Latest completed run: ${run.id}`);
    lines.push(`  Completed: ${run.completedAt ?? "unknown"}`);
    lines.push(`  Overall result: ${run.overallResult ?? "unknown"}`);
    if (run.requirementSet) {
      lines.push(
        `  Requirement set: version ${run.requirementSet.version ?? "unknown"} (${run.requirementSet.contentHash ?? "unknown"})`,
      );
    }
    if (run.planHash) lines.push(`  Plan hash: ${run.planHash}`);
  } else {
    lines.push("Latest completed run: none");
  }

  lines.push("", "Source prompts:");
  const prompts = result.trace?.sourcePrompts ?? [];
  if (prompts.length === 0) {
    lines.push("  None recorded.");
  } else {
    for (const prompt of prompts) {
      const label =
        prompt.type === "follow-up"
          ? `Follow-up ${prompt.followUpIndex}`
          : "Original prompt";
      lines.push(
        `  ${label} (prompt ${prompt.promptId ?? "unknown"}${prompt.timestamp ? `, ${prompt.timestamp}` : ""}):`,
      );
      for (const textLine of String(prompt.text ?? "").split(/\r?\n/)) {
        lines.push(`    ${textLine}`);
      }
    }
  }

  lines.push("", "Requirements:");
  const requirements = result.trace?.requirements ?? [];
  if (requirements.length === 0) {
    lines.push("  No approved requirements were available for this decision.");
  } else {
    for (const requirement of requirements) {
      lines.push(
        `  [${requirement.requirementId}] ${requirement.verdict ?? "NO VERDICT"} - ${requirement.description}`,
      );
      if (requirement.method) lines.push(`    Method: ${requirement.method}`);
      if (requirement.source) {
        const source = requirement.source;
        const sourceLabel =
          source.type === "follow-up"
            ? `follow-up ${source.followUpIndex ?? "?"}`
            : "original prompt";
        const quote = String(source.quote ?? "").replace(/\s+/g, " ").trim();
        lines.push(
          `    Source: ${sourceLabel} (prompt ${source.promptId ?? "unknown"})${quote ? `: "${quote}"` : ""}`,
        );
      }
      if (requirement.explanation) lines.push(`    Explanation: ${requirement.explanation}`);
      lines.push(`    Evidence: ${requirement.evidenceIds.join(", ") || "none"}`);
      for (const criterion of requirement.criteria ?? []) {
        lines.push(
          `    Criterion ${criterion.index + 1} [${criterion.outcome}, ${criterion.method ?? "unknown"}]: ${criterion.criterion}`,
        );
        if (criterion.summary) lines.push(`      ${criterion.summary}`);
        lines.push(
          `      Evidence: ${(criterion.evidenceIds ?? []).join(", ") || "none"}`,
        );
      }
    }
  }

  const workspace = result.workspaceFreshness ?? {};
  lines.push("", "Workspace freshness:");
  lines.push(`  Status: ${workspace.status ?? "unknown"}`);
  lines.push(`  Current workspace matches verified workspace: ${
    workspace.matches === true ? "yes" : workspace.matches === false ? "no" : "unknown"
  }`);
  lines.push(`  Stable during verification: ${workspace.stable ? "yes" : "no"}`);
  const stateLine = (label, state) => {
    if (!state) {
      lines.push(`  ${label}: unavailable`);
      return;
    }
    lines.push(
      `  ${label}: ${state.fingerprint ?? "unknown"} (${state.complete ? "complete" : "incomplete"}; files ${state.files ?? 0}; bytes ${state.bytesHashed ?? 0})`,
    );
    if (Array.isArray(state.incompleteReasons) && state.incompleteReasons.length > 0) {
      lines.push(`    Incomplete reasons: ${state.incompleteReasons.join(", ")}`);
    }
  };
  stateLine("Before verification", workspace.before);
  stateLine("After verification", workspace.after);
  stateLine("Current workspace", workspace.current);

  const evidence = result.evidence ?? {};
  lines.push("", "Evidence integrity:");
  lines.push(`  Valid: ${evidence.valid ? "yes" : "no"} (${evidence.items ?? 0} items)`);
  lines.push(`  Workspace context hash valid: ${evidence.contextHashValid ? "yes" : "no"}`);
  for (const error of Array.isArray(evidence.errors) ? evidence.errors : []) {
    lines.push(`    - ${error}`);
  }

  const git = result.trace?.gitChanges;
  lines.push("", "Git changes captured during verification:");
  if (!git || typeof git !== "object") {
    lines.push("  Not recorded for this run.");
  } else if (!git.available) {
    lines.push(`  Available: no (${git.reason ?? "Git information is not available."})`);
  } else {
    const counts = git.counts ?? {};
    lines.push(`  Commit: ${git.commit ?? "none"}`);
    lines.push(
      `  Branch: ${git.branch ?? (git.detached ? "detached HEAD" : "unknown")}`,
    );
    lines.push(
      `  Changed: ${counts.changed ?? 0}; added: ${counts.added ?? 0}; deleted: ${counts.deleted ?? 0}; renamed: ${counts.renamed ?? 0}; untracked: ${counts.untracked ?? 0}`,
    );
    if (Array.isArray(git.changed) && git.changed.length > 0) {
      lines.push(`  Changed paths: ${git.changed.join(", ")}`);
    }
    if (Array.isArray(git.added) && git.added.length > 0) {
      lines.push(`  Added paths: ${git.added.join(", ")}`);
    }
    if (Array.isArray(git.deleted) && git.deleted.length > 0) {
      lines.push(`  Deleted paths: ${git.deleted.join(", ")}`);
    }
    if (Array.isArray(git.renamed) && git.renamed.length > 0) {
      lines.push(
        `  Renamed paths: ${git.renamed.map((entry) => `${entry.from ?? "unknown"} -> ${entry.path ?? "unknown"}`).join(", ")}`,
      );
    }
    if (Array.isArray(git.untracked) && git.untracked.length > 0) {
      lines.push(`  Untracked paths: ${git.untracked.join(", ")}`);
    }
    lines.push(`  Truncated: ${git.truncated ? "yes" : "no"}`);
  }
  lines.push("  No diff contents were stored.");

  if (result.result !== "COMPLETE" && Array.isArray(result.reasons) && result.reasons.length > 0) {
    lines.push("", "Reasons:");
    for (const reason of result.reasons) lines.push(`  - ${reason}`);
  }
  return `${lines.join("\n")}\n`;
}

async function runCompletionCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["verify completion"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("verify completion"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText("verify completion"));
    return 0;
  }
  const taskId = parsed.positionals[0];
  const json = parsed.options.json === true;
  await requireInitialized(cwd);
  const result = await evaluateTaskCompletion({ cwd, taskId });
  if (json) {
    writeJson(output, result);
  } else {
    output.write(formatCompletionText(result));
  }
  return result.result === "COMPLETE" ? 0 : 1;
}

async function appendCoverageToShow(lines, cwd, runId) {
  try {
    const coverage = await loadRunCoverage({ cwd, runId, persist: false });
    lines.push("", formatCoverageText(coverage).trimEnd());
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    lines.push("", "Verification coverage: unavailable", `  ${error.message}`);
  }
}

async function loadShowCoverage(cwd, runId) {
  try {
    return { coverage: await loadRunCoverage({ cwd, runId, persist: false }), coverageError: null };
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    return { coverage: null, coverageError: error?.message ?? "Verification coverage is unavailable." };
  }
}

async function runShowCommand({ runId, json = false, cwd, output }) {
  const config = await requireInitialized(cwd);
  const run = await readVerificationRun(cwd, runId);
  const paths = {
    run: runFilePath(cwd, runId),
    plan: runPlanPath(cwd, runId),
    snapshot: runSnapshotPath(cwd, runId),
    ...(run.contextFile ? { workspaceContext: runContextPath(cwd, runId) } : {}),
    evidenceIndex: runEvidenceIndexPath(cwd, runId),
    jsonReport: runReportPath(cwd, runId, "json"),
    markdownReport: runReportPath(cwd, runId, "md"),
  };
  if (json) {
    if (run.status === VERIFICATION_RUN_STATUS.PLANNED) {
      const { data: plan } = await readRunPlan(cwd, runId);
      const { coverage, coverageError } = await loadShowCoverage(cwd, runId);
      writeJson(output, {
        runId: run.id,
        run,
        plan,
        coverage,
        ...(coverageError ? { coverageError } : {}),
        paths,
      });
      return 0;
    }
    const { data: verdicts } = await readRunVerdicts(cwd, runId);
    const integrity = await verifyEvidenceIntegrity(cwd, runId);
    let context = null;
    let contextError = null;
    try {
      context = (await readRunContext(cwd, runId))?.data ?? null;
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
      contextError = error?.message ?? "Workspace verification state could not be read.";
    }
    const { coverage, coverageError } = await loadShowCoverage(cwd, runId);
    writeJson(output, {
      runId: run.id,
      run,
      verdicts,
      evidenceIntegrity: {
        valid: integrity.valid === true,
        items: Array.isArray(integrity.index?.items) ? integrity.index.items.length : 0,
        errors: Array.isArray(integrity.errors) ? integrity.errors : [],
      },
      context,
      ...(contextError ? { contextError } : {}),
      coverage,
      ...(coverageError ? { coverageError } : {}),
      paths,
    });
    return 0;
  }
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
      printBrowserConfig(lines, plan, config);
      printReuseTrace(lines, plan);
      lines.push("", "Requirements:");
      printPlanRequirements(lines, plan, cwd);
      printTestCatalog(lines, plan, cwd);
      await appendCoverageToShow(lines, cwd, runId);
      lines.push(
        "",
        `Map tests with 'veriqo verify map ${runId} <requirement-id> <criterion-number> <test-id>', map a browser recipe with 'veriqo verify browser map ${runId} <requirement-id> <criterion-number> <recipe.json>', or edit the plan JSON.`,
      );
      lines.push("", `Run 'veriqo verify run ${runId}' to execute the plan.`);
    } else {
      const { data: verdicts } = await readRunVerdicts(cwd, runId);
      const summary = verdicts.summary;
      const integrity = await verifyEvidenceIntegrity(cwd, runId);
      lines.push(`Completed: ${run.completedAt ?? "unknown"}`);
      lines.push(`Overall result: ${verdicts.overallResult}`);
      lines.push(
        `Summary: PASS ${summary.pass}, FAIL ${summary.fail}, NEEDS REVIEW ${summary.needsReview}, NOT TESTED ${summary.notTested}`,
      );
      try {
        const { data: plan } = await readRunPlan(cwd, runId);
        printReuseTrace(lines, plan);
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        // Completed-run display still works when a legacy plan cannot be read.
      }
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

      printBrowserEvidence(lines, integrity, runId);
      printServerEvidence(lines, integrity, runId);
      try {
        const contextResult = await readRunContext(cwd, runId);
        printWorkspaceContext(
          lines,
          contextResult?.data ?? null,
          run.contextHash ?? null,
        );
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        lines.push(
          "",
          `Workspace verification state could not be read: ${error.message}`,
        );
      }

      if (!integrity.valid) {
        lines.push("", "Warning: evidence integrity check failed.");
        for (const error of integrity.errors) lines.push(`  - ${error}`);
      }
      await appendCoverageToShow(lines, cwd, runId);
      lines.push("", "Files:");
      lines.push(`  Run: ${runFilePath(cwd, runId)}`);
      lines.push(`  Plan: ${runPlanPath(cwd, runId)}`);
      lines.push(`  Snapshot: ${runSnapshotPath(cwd, runId)}`);
      if (run.contextFile) lines.push(`  Workspace context: ${runContextPath(cwd, runId)}`);
      lines.push(`  Evidence index: ${runEvidenceIndexPath(cwd, runId)}`);
      lines.push(`  JSON report: ${runReportPath(cwd, runId, "json")}`);
      lines.push(`  Markdown report: ${runReportPath(cwd, runId, "md")}`);
    }
    output.write(`${lines.join("\n")}\n`);
    return 0;
}

export async function runVerifyCommand({
  args = [],
  cwd = process.cwd(),
  input = undefined,
  output,
  errorOutput,
}) {
  const errors = errorOutput ?? output;
  if (args.length === 0 || (args.length === 1 && isHelpArg(args[0]))) {
    output.write(verificationHelpText);
    return 0;
  }
  if (isHelpArg(args[0])) {
    throw new CliError(`Unexpected argument: ${args[1]}`, {
      code: "INVALID_ARGUMENTS",
      usage: getUsage("verify"),
    });
  }
  const [command, ...rest] = args;
  if (command === "plan") {
    const parsed = parsePlanArgs(rest);
    if (parsed.help) {
      output.write(getHelpText("verify plan"));
      return 0;
    }
    return runPlanCommand({
      taskId: parsed.taskId,
      fromRunId: parsed.fromRunId,
      json: parsed.json,
      cwd,
      output,
    });
  }
  if (command === "discover") {
    return runDiscoverCommand({ args: rest, cwd, output });
  }
  if (command === "map") {
    return runMapCommand({ args: rest, cwd, output });
  }
  if (command === "browser") {
    if (rest.length === 1 && isHelpArg(rest[0])) {
      output.write(getHelpText("verify browser"));
      return 0;
    }
    if (isHelpArg(rest[0])) {
      throw new CliError(`Unexpected argument: ${rest[1]}`, {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify browser map"),
      });
    }
    if (rest.length === 0) {
      throw new CliError("Missing required arguments.", {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify browser map"),
      });
    }
    if (rest[0] !== "map") {
      if (rest[0].startsWith("-")) {
        throw new CliError("Missing required arguments.", {
          code: "INVALID_ARGUMENTS",
          hint: "Run 'veriqo verify browser --help' for usage.",
          usage: getUsage("verify browser map"),
        });
      }
      throw new CliError(`Unknown verify browser command or option: ${rest.join(" ")}`, {
        code: "UNKNOWN_COMMAND",
        hint: "Run 'veriqo verify browser --help' for usage.",
        usage: getUsage("verify browser map"),
      });
    }
    return runBrowserMapCommand({
      args: rest.slice(1),
      cwd,
      output,
    });
  }
  if (command === "run") {
    const parsed = parseRunArgs(rest);
    if (parsed.help) {
      output.write(getHelpText("verify run"));
      return 0;
    }
    if (parsed.error) {
      throw new CliError(parsed.message ?? parsed.error.trim(), {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify run"),
      });
    }
    return runRunCommand({
      runId: parsed.runId,
      json: parsed.json === true,
      cwd,
      output,
      errorOutput: errors,
      input,
      allowedTestCheckIds: parsed.allowedTestCheckIds,
      allowedBrowserCheckIds: parsed.allowedBrowserCheckIds,
      allowedServer: parsed.allowedServer === true,
    });
  }
  if (command === "show") {
    const { options: optionSpec, ...parseOptions } =
      COMMAND_ARGUMENT_SPECS["verify show"];
    const parsed = parseCommandArgs(rest, optionSpec, {
      usage: getUsage("verify show"),
      ...parseOptions,
    });
    if (parsed.help) {
      output.write(getHelpText("verify show"));
      return 0;
    }
    return runShowCommand({
      runId: parsed.positionals[0],
      json: parsed.options.json === true,
      cwd,
      output,
    });
  }
  if (command === "completion") {
    return runCompletionCommand({ args: rest, cwd, output });
  }
  if (
    command === "author" ||
    command === "propose" ||
    command === "proposals" ||
    command === "proposal" ||
    command === "coverage"
  ) {
    return runAuthoringVerifyCommand({
      command,
      args: rest,
      cwd,
      output,
      errorOutput: errors,
    });
  }
  throw new CliError(`Unknown verify command or option: ${args.join(" ")}`, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'veriqo verify --help' to see available commands.",
    usage: getUsage("verify"),
  });
}
