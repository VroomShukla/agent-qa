import { VERIFICATION_METHODS, VERIFICATION_SCHEMA_VERSION } from "./constants.js";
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
  generatedAt = new Date().toISOString(),
}) {
  const artifacts = relativeArtifacts(run.id);
  const projectTests = projectTestEvidenceDetails(evidenceBundle);
  const limitations =
    projectTests.commands.length > 0
      ? PROJECT_TEST_LIMITATIONS
      : NO_PROJECT_TEST_LIMITATIONS;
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
    overallResult: verdictsDocument.overallResult,
    summary: verdictsDocument.summary,
    requirements: verdictsDocument.verdicts.map((verdict) => ({
      requirementId: verdict.requirementId,
      description: verdict.description,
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
    "## Requirement verdicts",
    "",
  ];

  if (report.requirements.length === 0) {
    lines.push("No requirements were present.", "");
  }

  for (const requirement of report.requirements) {
    lines.push(
      `### [${requirement.requirementId}] ${requirement.verdict} - ${requirement.description}`,
      "",
      `- **Method:** ${requirement.method}`,
      `- **Explanation:** ${requirement.explanation}`,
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
