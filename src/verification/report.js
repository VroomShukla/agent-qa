import { VERIFICATION_METHODS, VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { describeBrowserStep } from "./browser/recipe.js";
import { formatCoverageMarkdownLines } from "./authoring/coverage.js";
import { redactDeep, redactSecrets } from "./redact.js";

const NO_PROJECT_TEST_LIMITATIONS = [
  "No project tests were mapped for this run, so only file inspection and manual review were used.",
  "File inspection does not prove runtime behavior.",
  "No project tests, servers, commands, or browsers were run.",
  "Manual review items need a person to collect direct evidence before they can pass.",
];

const PROJECT_TEST_LIMITATIONS = [
  "Project tests execute project code with the operating system permissions of the Agent QA process. This is not a security sandbox.",
  "A project test command runs only after explicit permission for that check in this run. Permission is not saved or reused.",
  "Test coverage depends on the explicit mapping between tests and acceptance criteria. A successful test suite does not pass unmapped requirements.",
  "A test runner that does not report parseable test results cannot produce PASS from exit code zero alone.",
  "No development servers or browser checks were run.",
  "Manual review items need a person to collect direct evidence before they can pass.",
];

const BROWSER_BASE_LIMITATIONS = [
  "Browser checks drive Chromium through Playwright with the operating system permissions of the Agent QA process. This is not a security sandbox.",
  "A browser check runs only after explicit permission for that check in this run. Permission is not saved or reused.",
  "Browser navigation and requests are limited to localhost, 127.0.0.1, and ::1 origins. External requests, downloads, uploads, popups, file URLs, and new tabs are blocked.",
  "A passing browser check needs direct assertion evidence with no unexpected browser errors or failed requests. A screenshot alone never gives PASS.",
  "Password fields are masked in screenshots. Screenshots can still show other page content and synthetic test data.",
  "Manual review items need a person to collect direct evidence before they can pass.",
];

const BROWSER_EXISTING_SERVER_LIMITATIONS = [
  "This run uses an already-running local application. Agent QA did not start or stop a development server.",
];

const BROWSER_MANAGED_SERVER_LIMITATIONS = [
  "Agent QA starts the configured development server only after explicit permission for this run and stops only the process tree it started. It does not stop servers it did not start.",
  "Server readiness is detected by repeated local HTTP requests to browser.baseUrl. Readiness timeouts, early exits, and server start failures give NEEDS REVIEW. Missing configuration, invalid commands, missing executables, port conflicts, and denied permission give NOT TESTED.",
  "Development server commands run with the minimal environment allowlist and without secret environment variables. Server output is redacted and truncated.",
];

const WORKSPACE_LIMITATIONS = [
  "Workspace fingerprints cover only non-excluded project files within fixed limits. Workspace states also store metadata-only file inventories with relative paths, sizes, and hashes only, never file contents. Secret files, symbolic links, dependencies, build outputs, and caches are excluded and can change without changing the fingerprint or inventory.",
  "Git change context is optional. It records paths and status codes only, not diff contents. It can be unavailable outside Git or when Git information cannot be read.",
  "A passing verification run does not prove task completion. Run 'agent-qa verify completion <task-id>' to check freshness and integrity for task acceptance.",
];

const REVERIFICATION_LIMITATIONS = [
  "Re-verification reuses only tested plan mappings and settings. It never reuses evidence, verdicts, reports, completion results, or permissions. Every check runs again in the new run.",
  "File-level change lists come from metadata-only inventories and are limited to non-excluded files within workspace scan limits. Older source runs without an inventory report file changes as unavailable.",
];

const AUTHORING_LIMITATIONS = [
  "Verification proposals and coverage are advisory authoring metadata. Pending, rejected, and stale proposals never run and never change verdicts, evidence, permissions, or task completion.",
  "Verification authoring sends approved requirements, test catalog metadata, and explicitly included project files to the configured AI provider after redaction and truncation. Model output is untrusted and validated locally before acceptance.",
  "Only a person can accept a proposal. Accepted checks still need fresh permission and fresh evidence in the current run.",
];

function appendReverificationMarkdown(lines, derivedFrom, mappingReview) {
  if (!derivedFrom || typeof derivedFrom !== "object") return;
  lines.push("## Re-verification source", "");
  lines.push(
    `- **Source run:** \`${derivedFrom.sourceRunId ?? "unknown"}\``,
    `- **Source plan hash:** \`${derivedFrom.sourcePlanHash ?? "unknown"}\``,
  );
  const preserved = Array.isArray(mappingReview?.preserved) ? mappingReview.preserved : [];
  const dropped = Array.isArray(mappingReview?.dropped) ? mappingReview.dropped : [];
  lines.push(
    `- **Preserved mappings:** ${preserved.length}`,
    `- **Dropped mappings:** ${dropped.length}`,
  );
  for (const entry of preserved) {
    const testDetail =
      typeof entry.testId === "string"
        ? `; test ${entry.sourceTestId ?? "unknown"} -> ${entry.testId}`
        : "";
    lines.push(
      `  - Preserved ${entry.requirementId} criterion ${Number.isInteger(entry.criterionIndex) ? entry.criterionIndex + 1 : "unknown"} (${entry.method}${testDetail}): ${entry.reason}`,
    );
  }
  for (const entry of dropped) {
    const testDetail =
      typeof entry.sourceTestId === "string" ? `; test ${entry.sourceTestId}` : "";
    const fallback = entry.fallbackMethod ? ` Criterion falls back to ${entry.fallbackMethod}.` : "";
    lines.push(
      `  - Dropped ${entry.requirementId} criterion ${Number.isInteger(entry.criterionIndex) ? entry.criterionIndex + 1 : "unknown"} (${entry.method}${testDetail}): ${entry.reason}${fallback}`,
    );
  }

  const changes = derivedFrom.workspaceChanges;
  lines.push("", "### File-level changes since the source run", "");
  if (!changes || typeof changes !== "object") {
    lines.push("File-level changes were not recorded.", "");
    return;
  }
  const counts = changes.counts ?? {};
  if (changes.status === "available") {
    lines.push(
      `- **Status:** available`,
      `- **Added:** ${counts.added ?? 0}`,
      `- **Modified:** ${counts.modified ?? 0}`,
      `- **Removed:** ${counts.removed ?? 0}`,
      `- **Unchanged:** ${counts.unchanged ?? 0}`,
      `- **Truncated:** ${changes.truncated ? "yes" : "no"}`,
    );
  } else if (changes.status === "incomplete") {
    lines.push(
      `- **Status:** incomplete (added ${counts.added ?? 0}, modified ${counts.modified ?? 0}, removed ${counts.removed ?? 0}; lists may be partial)`,
    );
  } else {
    lines.push("- **Status:** unavailable");
  }
  for (const reason of Array.isArray(changes.reasons) ? changes.reasons : []) {
    lines.push(`  - Reason: ${reason}`);
  }
  const pushPaths = (label, items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    lines.push(`- **${label}:**`);
    for (const item of items) lines.push(`  - \`${String(item).replace(/`/g, "'")}\``);
  };
  if (changes.status !== "unavailable") {
    pushPaths("Added files", changes.added);
    pushPaths("Modified files", changes.modified);
    pushPaths("Removed files", changes.removed);
  }
  lines.push("", "No file contents were stored.", "");
}

function appendWorkspaceContextMarkdown(lines, workspace, gitChanges, contextHash) {
  lines.push("## Workspace verification state", "");
  if (!workspace || typeof workspace !== "object") {
    lines.push("No workspace state was recorded for this run.", "");
  } else {
    lines.push(
      `- **Fingerprint algorithm:** ${workspace.algorithm ?? "unknown"}`,
      `- **Context SHA-256:** ${contextHash ?? "unknown"}`,
    );
    const stateEntries = [
      ["Before verification", workspace.before],
      ["After verification", workspace.after],
    ];
    for (const [label, state] of stateEntries) {
      if (!state || typeof state !== "object") {
        lines.push(`- **${label}:** unavailable.`);
        continue;
      }
      lines.push(
        `- **${label}:** \`${state.fingerprint ?? "unknown"}\` (${state.complete ? "complete" : "incomplete"}; files: ${state.files ?? 0}; bytes hashed: ${state.bytesHashed ?? 0}; limits: \`${JSON.stringify(state.limits ?? {})}\`).`,
      );
      if (Array.isArray(state.incompleteReasons) && state.incompleteReasons.length > 0) {
        lines.push(`  - Incomplete reasons: ${state.incompleteReasons.join(", ")}`);
      }
      const excluded = state.excluded ?? {};
      lines.push(
        `  - Excluded entries: directories ${excluded.directories ?? 0}, symbolic links ${excluded.symlinks ?? 0}, secret paths ${excluded.secretPaths ?? 0}, oversized files ${excluded.oversizedFiles ?? 0}, unreadable ${excluded.unreadableEntries ?? 0}.`,
      );
    }
    lines.push(`- **Stable during run:** ${workspace.stable ? "yes" : "no"}`);
    lines.push(`- **Changed during run:** ${workspace.changedDuringRun ? "yes" : "no"}`);
    if (workspace.beforeError) lines.push(`- **Before error:** ${workspace.beforeError}`);
    if (workspace.afterError) lines.push(`- **After error:** ${workspace.afterError}`);
    lines.push("");
  }

  lines.push("## Git changes at verification time", "");
  if (!gitChanges || typeof gitChanges !== "object") {
    lines.push("No Git change context was recorded for this run.", "");
    return;
  }
  if (!gitChanges.available) {
    lines.push(`- **Available:** no (${gitChanges.reason ?? "Git information is not available."})`);
    if (gitChanges.commit) lines.push(`- **Commit:** \`${gitChanges.commit}\``);
    if (gitChanges.branch) lines.push(`- **Branch:** \`${gitChanges.branch}\``);
    lines.push("");
    return;
  }
  lines.push(
    `- **Available:** yes`,
    `- **Commit:** ${gitChanges.commit ? `\`${gitChanges.commit}\`` : "none"}`,
    `- **Branch:** ${gitChanges.branch ? `\`${gitChanges.branch}\`` : gitChanges.detached ? "detached HEAD" : "unknown"}`,
    `- **Changed paths:** ${gitChanges.counts?.changed ?? 0}`,
    `- **Added paths:** ${gitChanges.counts?.added ?? 0}`,
    `- **Deleted paths:** ${gitChanges.counts?.deleted ?? 0}`,
    `- **Renamed paths:** ${gitChanges.counts?.renamed ?? 0}`,
    `- **Untracked paths:** ${gitChanges.counts?.untracked ?? 0}`,
    `- **Truncated:** ${gitChanges.truncated ? "yes" : "no"}`,
    `- **Sensitive paths omitted:** ${gitChanges.sensitiveSkipped ?? 0}`,
    `- **Agent QA paths omitted:** ${gitChanges.agentQaExcluded ?? 0}`,
    "- No diff contents were stored.",
  );
  const pushPaths = (label, items) => {
    if (!Array.isArray(items) || items.length === 0) {
      lines.push(`- **${label}:** none.`);
      return;
    }
    lines.push(`- **${label}:**`);
    for (const item of items) lines.push(`  - \`${String(item).replace(/`/g, "'")}\``);
  };
  pushPaths("Changed", gitChanges.changed);
  pushPaths("Added", gitChanges.added);
  pushPaths("Deleted", gitChanges.deleted);
  if (Array.isArray(gitChanges.renamed) && gitChanges.renamed.length > 0) {
    lines.push("- **Renamed:**");
    for (const item of gitChanges.renamed) {
      lines.push(
        `  - \`${String(item.from ?? "unknown").replace(/`/g, "'")}\` -> \`${String(item.path ?? "unknown").replace(/`/g, "'")}\``,
      );
    }
  } else {
    lines.push("- **Renamed:** none.");
  }
  pushPaths("Untracked", gitChanges.untracked);
  lines.push("");
}

function relativeArtifacts(runId) {
  return {
    runFile: `.agent-qa/verification-runs/${runId}/run.json`,
    planFile: `.agent-qa/verification-runs/${runId}/plan.json`,
    snapshotFile: `.agent-qa/verification-runs/${runId}/requirements.snapshot.json`,
    verdictsFile: `.agent-qa/verification-runs/${runId}/verdicts.json`,
    evidenceIndex: `.agent-qa/evidence/${runId}/index.json`,
    jsonReport: `.agent-qa/reports/${runId}.json`,
    markdownReport: `.agent-qa/reports/${runId}.md`,
  };
}

function projectTestEvidenceDetails(evidenceBundle) {
  const commands = [];
  const items = Array.isArray(evidenceBundle.index?.items) ? evidenceBundle.index.items : [];
  for (const item of items) {
    const payload = evidenceBundle.payloads?.[item.id];
    const data = payload?.data ?? {};
    const isProjectTest =
      item.method === VERIFICATION_METHODS.PROJECT_TESTS ||
      String(item.kind ?? "").startsWith("project-test");
    if (!isProjectTest) continue;
    commands.push({
      evidenceId: item.id,
      requirementIds: item.requirementIds ?? [],
      criterionIndex: item.criterionIndex,
      checkIds: item.checkIds ?? [],
      summary: payload?.summary ?? item.summary ?? "",
      result: data.result ?? null,
      test: data.test ?? null,
      command: data.command ?? null,
      environment: data.environment ?? null,
      permission: data.permission ?? null,
      execution: data.execution ?? null,
      testResults: data.testResults ?? null,
      coverage: data.coverage ?? null,
      stdout: data.stdout ?? "",
      stderr: data.stderr ?? "",
    });
  }
  const testResults = commands.map((entry) => entry.testResults ?? {});
  return {
    commands,
    summary: {
      totalCommands: commands.length,
      passedTests: testResults.reduce((total, entry) => total + Number(entry.passed ?? 0), 0),
      failedTests: testResults.reduce((total, entry) => total + Number(entry.failed ?? 0), 0),
      skippedTests: testResults.reduce((total, entry) => total + Number(entry.skipped ?? 0), 0),
      todoTests: testResults.reduce((total, entry) => total + Number(entry.todo ?? 0), 0),
      timedOutCommands: commands.filter((entry) => entry.execution?.timedOut).length,
      permissionDeniedCommands: commands.filter(
        (entry) => entry.permission?.requested && !entry.permission?.granted,
      ).length,
    },
  };
}

function browserEvidenceDetails(evidenceBundle) {
  const checks = [];
  const items = Array.isArray(evidenceBundle.index?.items) ? evidenceBundle.index.items : [];
  for (const item of items) {
    const payload = evidenceBundle.payloads?.[item.id];
    if (!payload) continue;
    const data = payload.data ?? {};
    if (item.kind === "development-server") continue;
    const isBrowser =
      item.method === VERIFICATION_METHODS.BROWSER ||
      payload.method === VERIFICATION_METHODS.BROWSER ||
      String(item.kind ?? "").startsWith("browser");
    if (!isBrowser) continue;
    checks.push({
      evidenceId: item.id,
      requirementIds: data.requirementId ? [data.requirementId] : item.requirementIds ?? [],
      criterionIndex: Number.isInteger(data.criterionIndex)
        ? data.criterionIndex
        : item.criterionIndex,
      criterion: data.criterion ?? null,
      checkIds: data.checkId ? [data.checkId] : item.checkIds ?? [],
      summary: payload.summary ?? item.summary ?? "",
      result: data.result ?? null,
      browser: data.browser ?? null,
      server: data.server ?? null,
      baseUrl: data.baseUrl ?? null,
      timeoutMs: data.timeoutMs ?? null,
      permission: data.permission ?? null,
      execution: data.execution ?? null,
      page: data.page ?? null,
      recipe: data.recipe ?? null,
      steps: Array.isArray(data.steps) ? data.steps : [],
      assertions: Array.isArray(data.assertions) ? data.assertions : [],
      pageText: data.pageText ?? null,
      consoleErrors: Array.isArray(data.consoleErrors) ? data.consoleErrors : [],
      pageErrors: Array.isArray(data.pageErrors) ? data.pageErrors : [],
      failedRequests: Array.isArray(data.failedRequests) ? data.failedRequests : [],
      httpErrors: Array.isArray(data.httpErrors) ? data.httpErrors : [],
      blockedRequests: Array.isArray(data.blockedRequests) ? data.blockedRequests : [],
      policyViolations: Array.isArray(data.policyViolations) ? data.policyViolations : [],
      screenshotErrors: Array.isArray(data.screenshotErrors) ? data.screenshotErrors : [],
      screenshots: Array.isArray(data.artifacts?.screenshots)
        ? data.artifacts.screenshots
        : [],
      setupInstructions: Array.isArray(data.setupInstructions) ? data.setupInstructions : null,
      policy: data.policy ?? null,
      error: data.error ?? null,
    });
  }
  const assertions = checks.flatMap((check) => check.assertions);
  const blockedResultCodes = [
    "permission-denied",
    "playwright-unavailable",
    "browser-unavailable",
    "missing-prerequisite",
    "invalid-recipe",
    "server-permission-denied",
    "server-not-configured",
    "server-command-invalid",
    "server-executable-not-found",
    "server-port-in-use",
  ];
  const sumLength = (key) =>
    checks.reduce((total, check) => total + (Array.isArray(check[key]) ? check[key].length : 0), 0);
  return {
    checks,
    summary: {
      totalChecks: checks.length,
      passedChecks: checks.filter((check) => check.result === "all-assertions-passed").length,
      failedChecks: checks.filter((check) => check.result === "assertion-failed").length,
      blockedChecks: checks.filter((check) => blockedResultCodes.includes(check.result)).length,
      inconclusiveChecks: checks.filter(
        (check) =>
          check.result !== "all-assertions-passed" &&
          check.result !== "assertion-failed" &&
          !blockedResultCodes.includes(check.result),
      ).length,
      permissionDeniedChecks: checks.filter(
        (check) => check.permission?.requested && !check.permission?.granted,
      ).length,
      passedAssertions: assertions.filter((assertion) => assertion.outcome === "pass").length,
      failedAssertions: assertions.filter((assertion) => assertion.outcome === "fail").length,
      errorAssertions: assertions.filter((assertion) => assertion.outcome === "error").length,
      screenshots: sumLength("screenshots"),
      consoleErrors: sumLength("consoleErrors"),
      pageErrors: sumLength("pageErrors"),
      failedRequests: sumLength("failedRequests"),
      httpErrors: sumLength("httpErrors"),
      blockedRequests: sumLength("blockedRequests"),
      policyViolations: sumLength("policyViolations"),
    },
  };
}

function serverEvidenceDetails(evidenceBundle) {
  const lifecycles = [];
  const items = Array.isArray(evidenceBundle.index?.items) ? evidenceBundle.index.items : [];
  for (const item of items) {
    if (item.kind !== "development-server") continue;
    const payload = evidenceBundle.payloads?.[item.id];
    if (!payload) continue;
    const data = payload.data ?? {};
    lifecycles.push({
      evidenceId: item.id,
      requirementIds: item.requirementIds ?? [],
      checkIds: item.checkIds ?? [],
      summary: payload.summary ?? item.summary ?? "",
      result: data.result ?? null,
      status: data.status ?? null,
      mode: data.mode ?? "managed",
      baseUrl: data.baseUrl ?? null,
      readinessUrl: data.readinessUrl ?? null,
      readinessTimeoutMs: data.readinessTimeoutMs ?? null,
      readyAt: data.readyAt ?? null,
      readinessDurationMs: data.readinessDurationMs ?? null,
      readinessProbes: data.readinessProbes ?? 0,
      command: data.command ?? null,
      environment: data.environment ?? null,
      permission: data.permission ?? null,
      startedByAgentQa: data.startedByAgentQa === true,
      startedAt: data.startedAt ?? null,
      process: data.process ?? null,
      stop: data.stop ?? null,
      logs: data.logs ?? null,
      error: data.error ?? null,
      exitedBeforeStop: data.exitedBeforeStop === true,
      browserChecks: Array.isArray(data.browserChecks) ? data.browserChecks : [],
    });
  }
  const blockedResults = [
    "permission-denied",
    "not-configured",
    "command-invalid",
    "executable-not-found",
    "port-in-use",
  ];
  const failedResults = ["start-failed", "exited-early", "timeout"];
  return {
    lifecycles,
    summary: {
      totalServers: lifecycles.length,
      readyServers: lifecycles.filter((entry) => entry.result === "ready").length,
      blockedServers: lifecycles.filter((entry) => blockedResults.includes(entry.result)).length,
      failedServers: lifecycles.filter((entry) => failedResults.includes(entry.result)).length,
      cleanupFailed: lifecycles.filter(
        (entry) => entry.stop?.attempted === true && entry.stop?.completed !== true,
      ).length,
      permissionDenied: lifecycles.filter(
        (entry) => entry.permission?.requested && !entry.permission?.granted,
      ).length,
      startedByAgentQa: lifecycles.filter((entry) => entry.startedByAgentQa === true).length,
    },
  };
}

function appendServerEvidenceMarkdown(lines, server, runId) {
  lines.push("## Development server evidence", "");
  if (server.lifecycles.length === 0) {
    lines.push("No managed development server was used for this run.", "");
    return;
  }
  const summary = server.summary;
  lines.push(
    `- Servers: ${summary.totalServers}`,
    `- Ready servers: ${summary.readyServers}`,
    `- Blocked servers: ${summary.blockedServers}`,
    `- Failed servers: ${summary.failedServers}`,
    `- Cleanup failed: ${summary.cleanupFailed}`,
    `- Permission denied: ${summary.permissionDenied}`,
    `- Started by Agent QA: ${summary.startedByAgentQa}`,
    "",
  );
  for (const lifecycle of server.lifecycles) {
    const command = lifecycle.command ?? {};
    const environment = lifecycle.environment ?? {};
    const permission = lifecycle.permission ?? {};
    const stop = lifecycle.stop ?? {};
    lines.push(
      `### ${lifecycle.evidenceId}: ${lifecycle.summary}`,
      "",
      `- **Result:** ${lifecycle.result ?? "unknown"} (status: ${lifecycle.status ?? "unknown"})`,
      `- **Server mode:** ${lifecycle.mode}`,
      `- **Configured command:** \`${command.requested ?? "(not set)"}\``,
      `- **Executable:** \`${command.requestedExecutable ?? "unknown"}\`${
        command.resolvedExecutable && command.resolvedExecutable !== command.requestedExecutable
          ? ` (resolved: \`${command.resolvedExecutable}\`)`
          : ""
      }`,
      `- **Arguments:** \`${JSON.stringify(command.requestedArgs ?? command.args ?? [])}\``,
      `- **Working directory:** \`${command.cwd ?? "unknown"}\``,
    );
    if (command.windowsWrapper) {
      lines.push(`- **Windows wrapper:** ${command.windowsWrapper} (shell disabled)`);
    }
    lines.push(
      `- **Environment policy:** ${environment.policy ?? "minimal-allowlist"}`,
      `- **Passed environment names:** ${(environment.passedNames ?? []).join(", ") || "none"}`,
      `- **Permission:** ${permission.granted ? `granted (${permission.mode ?? "explicit"})` : `not granted (${permission.mode ?? "not requested"})`}`,
      `- **Base URL:** ${lifecycle.baseUrl ?? "unknown"}`,
      `- **Readiness:** timeout ${lifecycle.readinessTimeoutMs ?? "unknown"} ms; ready at ${lifecycle.readyAt ?? "not ready"}; probes ${lifecycle.readinessProbes ?? 0}; duration ${lifecycle.readinessDurationMs ?? "unknown"} ms`,
      `- **Started by Agent QA:** ${lifecycle.startedByAgentQa ? "yes" : "no"}`,
      `- **Started:** ${lifecycle.startedAt ?? "not run"}`,
      `- **Process:** pid ${lifecycle.process?.pid ?? "none"}; exit code ${lifecycle.process?.exitCode ?? "none"}; signal ${lifecycle.process?.signal ?? "none"}`,
      `- **Cleanup:** attempted ${stop.attempted ? "yes" : "no"}; completed ${stop.completed ? "yes" : "no"}; method ${stop.method ?? "unknown"}; forced ${stop.forced ? "yes" : "no"}; stopped at ${stop.stoppedAt ?? "not stopped"}; duration ${stop.durationMs ?? "unknown"} ms`,
    );
    if (stop.error) lines.push(`- **Cleanup error:** ${stop.error}`);
    if (lifecycle.error?.message) {
      lines.push(`- **Error:** \`${lifecycle.error.code ?? "error"}\`: ${lifecycle.error.message}`);
    }
    if (lifecycle.logs?.stdout) {
      lines.push("", "**Server standard output:**", "");
      for (const line of String(lifecycle.logs.stdout).split("\n")) lines.push(`    ${line}`);
      if (lifecycle.logs.stdoutTruncated) lines.push("    (truncated)");
    }
    if (lifecycle.logs?.stderr) {
      lines.push("", "**Server standard error:**", "");
      for (const line of String(lifecycle.logs.stderr).split("\n")) lines.push(`    ${line}`);
      if (lifecycle.logs.stderrTruncated) lines.push("    (truncated)");
    }
    if (lifecycle.browserChecks.length > 0) {
      lines.push(
        "",
        `- **Browser checks using this server:** ${lifecycle.browserChecks.map((entry) => entry.checkId).join(", ")}`,
      );
    }
    lines.push("", `Evidence: \`.agent-qa/evidence/${runId}/${lifecycle.evidenceId}.json\``, "");
  }
}

function appendBrowserEvidenceMarkdown(lines, browser, runId) {
  lines.push("## Browser verification evidence", "");
  if (browser.checks.length === 0) {
    lines.push("No browser checks were mapped for this run.", "");
    return;
  }
  const summary = browser.summary;
  lines.push(
    `- Checks: ${summary.totalChecks}`,
    `- Passed checks: ${summary.passedChecks}`,
    `- Failed checks: ${summary.failedChecks}`,
    `- Blocked checks: ${summary.blockedChecks}`,
    `- Inconclusive checks: ${summary.inconclusiveChecks}`,
    `- Permission denied checks: ${summary.permissionDeniedChecks}`,
    `- Assertions passed: ${summary.passedAssertions}`,
    `- Assertions failed: ${summary.failedAssertions}`,
    `- Assertion errors: ${summary.errorAssertions}`,
    `- Screenshots: ${summary.screenshots}`,
    `- Console errors: ${summary.consoleErrors}`,
    `- Uncaught page errors: ${summary.pageErrors}`,
    `- Failed network requests: ${summary.failedRequests}`,
    `- HTTP error responses: ${summary.httpErrors}`,
    `- Blocked requests: ${summary.blockedRequests}`,
    `- Blocked browser actions: ${summary.policyViolations}`,
    "",
  );
  for (const check of browser.checks) {
    lines.push(
      `### ${check.evidenceId}: Browser check for ${check.requirementIds.join(", ") || "unknown"} criterion ${Number.isInteger(check.criterionIndex) ? check.criterionIndex + 1 : "unknown"}`,
      "",
      `- **Summary:** ${check.summary}`,
      `- **Result:** ${check.result ?? "unknown"}`,
      `- **URL:** ${check.page?.url || check.baseUrl || "unknown"}`,
      `- **Page title:** ${check.page?.title || "(none)"}`,
      `- **Browser:** ${check.browser?.engine ?? "playwright"} (${check.browser?.name ?? "chromium"}); server mode: ${check.browser?.serverMode ?? "existing"}`,
      `- **Base URL:** ${check.baseUrl ?? "unknown"}`,
      `- **Timeout:** ${check.timeoutMs ?? "unknown"} ms`,
      `- **Permission:** ${check.permission?.granted ? `granted (${check.permission?.mode ?? "explicit"})` : `not granted (${check.permission?.mode ?? "not requested"})`}`,
      `- **Started:** ${check.execution?.startedAt ?? "not run"}`,
      `- **Completed:** ${check.execution?.completedAt ?? "not run"}`,
      `- **Duration:** ${check.execution?.durationMs ?? 0} ms`,
    );
    if (check.server) {
      lines.push(
        `- **Development server:** ${check.server.mode ?? "managed"} (${check.server.result ?? "unknown"}); started by Agent QA: ${check.server.startedByAgentQa ? "yes" : "no"}`,
      );
    }
    if (check.policy?.message) lines.push(`- **Policy:** ${check.policy.message}`);
    if (check.error?.message) {
      lines.push(`- **Error:** \`${check.error.code ?? "error"}\`: ${check.error.message}`);
    }
    if (Array.isArray(check.setupInstructions) && check.setupInstructions.length > 0) {
      lines.push("", "**Setup instructions:**", "");
      for (const instruction of check.setupInstructions) {
        lines.push(`- ${instruction}`);
      }
    }
    lines.push("", "**Browser recipe and ordered actions:**", "");
    const recipeSteps = check.recipe?.steps ?? [];
    if (recipeSteps.length === 0) {
      lines.push("- No browser recipe steps were recorded.");
    } else {
      recipeSteps.forEach((step, index) => {
        lines.push(`- ${index + 1}. ${describeBrowserStep(step)}`);
      });
    }
    lines.push("", "**Assertion outcomes:**", "");
    if (check.assertions.length === 0) {
      lines.push("- No assertion outcomes were recorded.");
    } else {
      for (const assertion of check.assertions) {
        lines.push(
          `- ${assertion.order}. ${assertion.action} [${assertion.outcome}] - expected \`${JSON.stringify(assertion.expected ?? null)}\`, observed \`${JSON.stringify(assertion.observed ?? null)}\``,
        );
        if (assertion.error) {
          lines.push(`  - Error: ${assertion.error.code}: ${assertion.error.message}`);
        }
      }
    }
    lines.push("", "**Step results:**", "");
    if (check.steps.length === 0) {
      lines.push("- No step results were recorded.");
    } else {
      for (const step of check.steps) {
        lines.push(`- ${step.order}. [${step.status ?? "unknown"}] ${step.description ?? step.action}`);
        if (step.error) {
          lines.push(`  - Error: ${step.error.code}: ${step.error.message}`);
        }
        if (step.reason) lines.push(`  - Reason: ${step.reason}`);
      }
    }
    lines.push("", "**Screenshots:**", "");
    if (check.screenshots.length === 0) {
      lines.push("- None.");
    } else {
      for (const screenshot of check.screenshots) {
        lines.push(
          `- ${screenshot.label ?? "screenshot"}: \`.agent-qa/evidence/${runId}/${screenshot.file}\` (SHA-256 \`${screenshot.contentHash}\`, ${screenshot.size} bytes, captured ${screenshot.capturedAt ?? "unknown"}, evidence ${screenshot.evidenceId ?? "unknown"})`,
        );
      }
    }
    if (check.screenshotErrors.length > 0) {
      lines.push("- Screenshot errors:");
      for (const error of check.screenshotErrors) {
        lines.push(`  - ${error.label}: ${error.code}: ${error.message}`);
      }
    }
    lines.push("", "**Browser errors and network events:**", "");
    const pushEntries = (label, entries, formatter) => {
      if (entries.length === 0) {
        lines.push(`- ${label}: none.`);
        return;
      }
      lines.push(`- ${label}:`);
      for (const entry of entries) {
        lines.push(`  - ${formatter(entry)}`);
      }
    };
    pushEntries("Console errors", check.consoleErrors, (entry) => entry.text);
    pushEntries(
      "Uncaught page errors",
      check.pageErrors,
      (entry) => `${entry.name}: ${entry.message}`,
    );
    pushEntries(
      "Failed network requests",
      check.failedRequests,
      (entry) => `${entry.method} ${entry.url} (${entry.failure})`,
    );
    pushEntries(
      "HTTP error responses",
      check.httpErrors,
      (entry) => `${entry.status} ${entry.method} ${entry.url}`,
    );
    pushEntries(
      "Blocked requests",
      check.blockedRequests,
      (entry) => `${entry.method} ${entry.url} (${entry.reason})`,
    );
    pushEntries(
      "Blocked browser actions",
      check.policyViolations,
      (entry) => `${entry.type}${entry.url ? `: ${entry.url}` : ""}`,
    );
    lines.push("", "**Visible page text snippet:**", "");
    if (check.pageText?.snippet) {
      for (const line of String(check.pageText.snippet).split("\n")) {
        lines.push(`    ${line}`);
      }
      if (check.pageText.truncated) lines.push("    (truncated)");
    } else {
      lines.push("    (empty)");
    }
    lines.push("");
  }
}

function pushOutputBlock(lines, label, text) {
  lines.push(`- **${label}:**`);
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (normalized.length === 0) {
    lines.push("    (empty)");
    return;
  }
  for (const line of normalized.split("\n")) {
    lines.push(`    ${line}`);
  }
}

function evidenceDetails(runId, evidenceIds, evidenceBundle) {
  const itemsById = new Map((evidenceBundle.index?.items ?? []).map((item) => [item.id, item]));
  return evidenceIds.map((id) => {
    const item = itemsById.get(id);
    const payload = evidenceBundle.payloads?.[id];
    return {
      id,
      kind: item?.kind ?? "unknown",
      method: item?.method ?? "unknown",
      summary: payload?.summary ?? item?.summary ?? "No summary.",
      file: item ? `.agent-qa/evidence/${runId}/${item.file}` : null,
      contentHash: item?.contentHash ?? null,
      size: item?.size ?? null,
      createdAt: item?.createdAt ?? null,
      data: payload?.data ?? null,
    };
  });
}

export function buildVerificationReport({
  run,
  snapshot,
  plan,
  verdictsDocument,
  evidenceBundle,
  planHash,
  context = null,
  contextHash = null,
  coverage = null,
  generatedAt = new Date().toISOString(),
}) {
  const artifacts = relativeArtifacts(run.id);
  const projectTests = projectTestEvidenceDetails(evidenceBundle);
  const browser = browserEvidenceDetails(evidenceBundle);
  const server = serverEvidenceDetails(evidenceBundle);
  const snapshotById = new Map(
    (Array.isArray(snapshot?.requirements) ? snapshot.requirements : []).map((requirement) => [
      requirement.id,
      requirement,
    ]),
  );
  const baseLimitations =
    projectTests.commands.length > 0
      ? PROJECT_TEST_LIMITATIONS
      : NO_PROJECT_TEST_LIMITATIONS;
  const usesManagedServer =
    server.lifecycles.length > 0 ||
    browser.checks.some((check) => check.browser?.serverMode === "managed");
  const browserLimitations = usesManagedServer
    ? [...BROWSER_BASE_LIMITATIONS, ...BROWSER_MANAGED_SERVER_LIMITATIONS]
    : [...BROWSER_BASE_LIMITATIONS, ...BROWSER_EXISTING_SERVER_LIMITATIONS];
  const limitations = [
    ...(browser.checks.length > 0
      ? [
          ...baseLimitations.filter(
            (item) =>
              !/No project tests were mapped|No development servers or browser checks|No project tests, servers, commands, or browsers/.test(
                item,
              ),
          ),
          ...browserLimitations,
        ]
      : baseLimitations),
    ...WORKSPACE_LIMITATIONS,
    ...(plan.derivedFrom ? REVERIFICATION_LIMITATIONS : []),
    ...AUTHORING_LIMITATIONS,
  ];
  const report = redactDeep({
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    reportType: "agent-qa-verification-report",
    generatedAt,
    runId: run.id,
    taskId: run.taskId,
    project: run.project,
    requirementSet: {
      taskId: run.taskId,
      version: snapshot.version,
      contentHash: run.requirementSet.contentHash,
      approvedAt: snapshot.approvedAt,
      approvalRecord: run.requirementSet.approvalRecord,
    },
    planHash,
    contextHash: contextHash ?? null,
    overallResult: verdictsDocument.overallResult,
    summary: verdictsDocument.summary,
    requirements: verdictsDocument.verdicts.map((verdict) => ({
      requirementId: verdict.requirementId,
      description: verdict.description,
      source: snapshotById.get(verdict.requirementId)?.source ?? null,
      method: verdict.method,
      verdict: verdict.verdict,
      explanation: verdict.explanation,
      reasons: verdict.reasons,
      checkIds: verdict.checkIds,
      criteria: verdict.criteria,
      scope: verdict.scope ?? null,
      evidence: evidenceDetails(run.id, verdict.evidenceIds, evidenceBundle),
    })),
    projectTests,
    browser,
    server,
    coverage: coverage ?? null,
    workspace: context?.workspace ?? null,
    gitChanges: context?.gitChanges ?? null,
    derivedFrom: plan.derivedFrom ?? null,
    mappingReview: plan.mappingReview ?? null,
    artifacts,
    limitations,
    planSummary: {
      requirements: plan.requirements.length,
      criteria: plan.requirements.reduce((total, requirement) => total + requirement.criteria.length, 0),
    },
  });

  const lines = [
    "# Agent QA Verification Report",
    "",
    `- Run: \`${report.runId}\``,
    `- Task: \`${report.taskId}\``,
    `- Project: ${report.project?.name ?? "unknown"}`,
    `- Requirement set: version ${report.requirementSet.version}`,
    `- Requirement set hash: \`${report.requirementSet.contentHash}\``,
    `- Approved at: ${report.requirementSet.approvedAt}`,
    `- Generated at: ${report.generatedAt}`,
    `- Plan hash: \`${report.planHash}\``,
    `- **Overall result: ${report.overallResult}**`,
    "",
    "## Summary",
    "",
    `- PASS: ${report.summary.pass}`,
    `- FAIL: ${report.summary.fail}`,
    `- NEEDS REVIEW: ${report.summary.needsReview}`,
    `- NOT TESTED: ${report.summary.notTested}`,
    `- Total requirements: ${report.summary.total}`,
    "",
  ];
  appendReverificationMarkdown(lines, report.derivedFrom, report.mappingReview);
  lines.push("## Requirement verdicts", "");

  if (report.requirements.length === 0) {
    lines.push("No requirements were present.", "");
  }

  for (const requirement of report.requirements) {
    lines.push(
      `### [${requirement.requirementId}] ${requirement.verdict} - ${requirement.description}`,
      "",
      `- **Method:** ${requirement.method}`,
      `- **Explanation:** ${requirement.explanation}`,
    );
    if (requirement.source && typeof requirement.source === "object") {
      const sourceLabel =
        requirement.source.type === "follow-up"
          ? `follow-up ${requirement.source.followUpIndex ?? "?"}`
          : "original prompt";
      const quote = String(requirement.source.quote ?? "")
        .replace(/\s+/g, " ")
        .trim();
      lines.push(
        `- **Source:** ${sourceLabel} (prompt ${requirement.source.promptId ?? "unknown"})${quote ? `: "${quote}"` : ""}`,
      );
    }
    lines.push(
      "",
      "**Acceptance criteria:**",
      "",
    );
    for (const criterion of requirement.criteria) {
      lines.push(
        `- Criterion ${criterion.index + 1} [${criterion.outcome}, ${criterion.method}]: ${criterion.criterion}`,
        `  - Result: ${criterion.summary}`,
      );
    }
    const scope = requirement.scope;
    const verifiedCriteriaCount = Array.isArray(scope?.verifiedCriteria)
      ? scope.verifiedCriteria.length
      : requirement.criteria.filter((criterion) => criterion.outcome === "pass").length;
    lines.push("", "**Verification scope:**", "");
    lines.push(
      `- Verified acceptance criteria: ${verifiedCriteriaCount} of ${requirement.criteria.length}.`,
    );
    const materialScope = Array.isArray(scope?.unresolvedScopeQuestions)
      ? scope.unresolvedScopeQuestions
      : [];
    if (materialScope.length === 0) {
      lines.push("- Material unresolved scope questions: none.");
    } else {
      lines.push("- Material unresolved scope questions:");
      for (const item of materialScope) {
        const basis = item.classification ? `, ${item.classification} classification` : "";
        lines.push(
          `  - [${item.kind ?? "scope"}, ${item.impact ?? "blocking"}${basis}] ${item.text}`,
        );
      }
    }
    const nonBlockingScope = Array.isArray(scope?.nonBlockingInformation)
      ? scope.nonBlockingInformation
      : [];
    if (nonBlockingScope.length === 0) {
      lines.push("- Non-blocking missing information: none.");
    } else {
      lines.push("- Non-blocking missing information (does not block PASS when all criteria are verified):");
      for (const item of nonBlockingScope) {
        const basis = item.classification ? `, ${item.classification} classification` : "";
        lines.push(
          `  - [${item.kind ?? "scope"}, ${item.impact ?? "non-blocking"}${basis}] ${item.text}`,
        );
      }
    }
    lines.push("", "**Evidence:**", "");
    if (requirement.evidence.length === 0) {
      lines.push("- None. This verdict is invalid because every verdict needs evidence.");
    }
    for (const evidence of requirement.evidence) {
      lines.push(
        `- **${evidence.id}** (${evidence.kind}) - ${evidence.summary}`,
        `  - Evidence file: \`${evidence.file}\``,
        `  - SHA-256: \`${evidence.contentHash}\``,
      );
      const data = evidence.data ?? {};
      const check = data.check;
      if (check) {
        const literal = check.type === "file-contains" ? `, text \`${check.text}\`` : "";
        lines.push(`  - Check: ${check.type} \`${check.path}\`${literal}`);
      }
      const file = data.observed?.file;
      if (file) {
        lines.push(
          `  - Inspected file: \`${file.path}\` (${file.size} bytes, SHA-256 \`${file.sha256}\`)`,
        );
      }
      if (data.policy?.message) {
        lines.push(`  - Policy: ${data.policy.message}`);
      }
      const snippet = data.observed?.snippet;
      if (snippet) {
        lines.push(`  - Snippet (lines ${snippet.lineStart}-${snippet.lineEnd}):`);
        for (const snippetLine of String(snippet.text).split("\n")) {
          lines.push(`    ${snippetLine}`);
        }
      }
      for (const match of Array.isArray(data.observed?.matches) ? data.observed.matches : []) {
        const range = match.lineEnd ? `${match.line}-${match.lineEnd}` : `${match.line}`;
        lines.push(`  - Match (line ${range}):`);
        for (const matchLine of String(match.snippet).split("\n")) {
          lines.push(`    ${matchLine}`);
        }
      }
      if (evidence.kind === "manual-review") {
        if (data.verificationApproach) {
          lines.push(`  - Suggested approach: ${data.verificationApproach}`);
        }
        for (const unresolved of Array.isArray(data.unresolved) ? data.unresolved : []) {
          lines.push(`  - Unresolved: ${unresolved}`);
        }
      }
    }
    lines.push("");
  }

  lines.push("## Project test evidence", "");
  if (report.projectTests.commands.length === 0) {
    lines.push("No project test commands were mapped for this run.", "");
  } else {
    const testSummary = report.projectTests.summary;
    lines.push(
      `- Commands: ${testSummary.totalCommands}`,
      `- Individual tests passed: ${testSummary.passedTests}`,
      `- Individual tests failed: ${testSummary.failedTests}`,
      `- Individual tests skipped: ${testSummary.skippedTests}`,
      `- Individual tests todo: ${testSummary.todoTests}`,
      `- Timed out commands: ${testSummary.timedOutCommands}`,
      `- Permission denied commands: ${testSummary.permissionDeniedCommands}`,
      "",
    );
    for (const command of report.projectTests.commands) {
      const test = command.test ?? {};
      const commandData = command.command ?? {};
      const permission = command.permission ?? {};
      const execution = command.execution ?? {};
      const coverage = command.coverage ?? {};
      const results = command.testResults ?? {};
      lines.push(
        `### ${command.evidenceId}: ${test.id ?? "unknown"} - ${test.label ?? "Project test"}`,
        "",
        `- **Summary:** ${command.summary}`,
        `- **Requirement:** ${(command.requirementIds ?? []).join(", ")} criterion ${Number.isInteger(command.criterionIndex) ? command.criterionIndex + 1 : "unknown"}`,
        `- **Test kind:** ${test.kind ?? "unknown"}`,
      );
      if (test.testFile) lines.push(`- **Test file:** \`${test.testFile}\``);
      if (test.script) {
        lines.push(
          `- **Package script:** \`${test.packageManager ?? commandData.executable ?? "unknown"} run ${test.script}\``,
        );
      }
      if (Array.isArray(test.skippedLifecycleHooks) && test.skippedLifecycleHooks.length > 0) {
        lines.push(
          `- **Skipped lifecycle hooks:** ${test.skippedLifecycleHooks.join(", ")} (no automatic pre/post scripts)`,
        );
      }
      lines.push(
        `- **Executable:** \`${commandData.executable ?? "unknown"}\`${commandData.resolvedExecutable ? ` (resolved: \`${commandData.resolvedExecutable}\`)` : ""}`,
        `- **Arguments:** \`${JSON.stringify(commandData.args ?? [])}\``,
        `- **Working directory:** \`${commandData.workingDirectory ?? "unknown"}\` (plan value: \`${commandData.cwd ?? "."}\`)`,
        `- **Timeout:** ${commandData.timeoutMs ?? "unknown"} ms`,
        `- **Shell disabled:** ${commandData.shell === false ? "yes" : "no"}${commandData.windowsWrapper ? ` (Windows wrapper: ${commandData.windowsWrapper})` : ""}`,
        `- **Permission:** ${permission.granted ? `granted (${permission.mode ?? "explicit"})` : `not granted (${permission.mode ?? "not requested"})`}`,
      );
      const envInfo = command.environment ?? {};
      lines.push(
        `- **Environment policy:** ${envInfo.policy ?? "minimal-allowlist"}`,
        `- **Passed environment names:** ${(envInfo.passedNames ?? []).join(", ") || "none"}`,
        `- **Additional approved environment names:** ${(envInfo.additionalApproved ?? []).join(", ") || "none"}`,
      );
      if (Array.isArray(envInfo.missingAdditional) && envInfo.missingAdditional.length > 0) {
        lines.push(`- **Missing additional environment names:** ${envInfo.missingAdditional.join(", ")}`);
      }
      lines.push(
        `- **Started:** ${execution.startedAt ?? "not run"}`,
        `- **Completed:** ${execution.completedAt ?? "not run"}`,
        `- **Duration:** ${execution.durationMs ?? 0} ms`,
        `- **Exit code:** ${execution.exitCode ?? "none"}`,
        `- **Signal:** ${execution.signal ?? "none"}`,
        `- **Timed out:** ${execution.timedOut ? "yes" : "no"}`,
        `- **Output limit exceeded:** ${execution.outputLimitExceeded ? "yes" : "no"}`,
        `- **Spawn error:** ${execution.spawnError ? `${execution.spawnError.code}: ${execution.spawnError.message}` : "none"}`,
        `- **Requirement-level coverage:** ${coverage.complete ? "complete" : "incomplete"} (${coverage.result ?? "unknown"}) - ${coverage.message ?? "No coverage message."}`,
        `- **Test results supported:** ${results.supported ? "yes" : "no"} (parser: ${results.parser ?? "unknown"})`,
        `- **Individual test counts:** total ${results.total ?? 0}, passed ${results.passed ?? 0}, failed ${results.failed ?? 0}, skipped ${results.skipped ?? 0}, todo ${results.todo ?? 0}, cancelled ${results.cancelled ?? 0}`,
        "",
      );
      lines.push("**Individual test results:**", "");
      if (!Array.isArray(results.tests) || results.tests.length === 0) {
        lines.push("- No individual test results were parsed.");
      } else {
        for (const testResult of results.tests) {
          lines.push(`- ${String(testResult.status ?? "unknown").toUpperCase()}: ${testResult.name ?? "unnamed test"}`);
        }
      }
      lines.push("", "**Captured output:**", "");
      pushOutputBlock(lines, "Standard output", command.stdout);
      pushOutputBlock(lines, "Standard error", command.stderr);
      lines.push("");
    }
  }

  appendBrowserEvidenceMarkdown(lines, report.browser, run.id);
  appendServerEvidenceMarkdown(lines, report.server, run.id);
  appendWorkspaceContextMarkdown(
    lines,
    report.workspace,
    report.gitChanges,
    report.contextHash,
  );
  lines.push(...formatCoverageMarkdownLines(report.coverage));

  lines.push(
    "## Scope and limitations",
    "",
    ...report.limitations.map((item) => `- ${item}`),
    "",
    "## Artifacts",
    "",
    `- Run: \`${report.artifacts.runFile}\``,
    `- Plan: \`${report.artifacts.planFile}\``,
    `- Snapshot: \`${report.artifacts.snapshotFile}\``,
    `- Verdicts: \`${report.artifacts.verdictsFile}\``,
    `- Evidence index: \`${report.artifacts.evidenceIndex}\``,
    `- JSON report: \`${report.artifacts.jsonReport}\``,
    `- Markdown report: \`${report.artifacts.markdownReport}\``,
    "",
  );

  return { report, markdown: redactSecrets(lines.join("\n")) };
}
