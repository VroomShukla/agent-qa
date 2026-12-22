import { VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { redactDeep, redactSecrets } from "./redact.js";

const LIMITATIONS = [
  "Stage 6.1 uses file inspection and manual review only.",
  "File inspection does not prove runtime behavior.",
  "No project tests, servers, commands, or browsers were run.",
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
      evidence: evidenceDetails(run.id, verdict.evidenceIds, evidenceBundle),
    })),
    artifacts,
    limitations: LIMITATIONS,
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
