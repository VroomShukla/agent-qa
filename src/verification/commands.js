import { readProjectConfig } from "../config.js";
import { RequirementsError } from "../requirements/errors.js";
import { VERIFICATION_RUN_STATUS, VERIFICATION_METHODS } from "./constants.js";
import { verifyEvidenceIntegrity } from "./evidence.js";
import { VerificationError } from "./errors.js";
import { createVerificationPlan, executeVerificationRun } from "./service.js";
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
  run <run-id>       Validate and run a planned verification
  show <run-id>      Show a verification run and its verdicts

Stage 6.1 methods:
  file-inspection    Read-only checks of explicit project files
  manual-review      A checklist for a person. It never gives PASS.

This version does not run project code, tests, servers, or browsers.
`;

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
  for (const requirement of plan.requirements) {
    for (const criterion of requirement.criteria) {
      if (criterion.method === VERIFICATION_METHODS.FILE_INSPECTION) fileInspection += 1;
      else manualReview += 1;
    }
  }
  return { fileInspection, manualReview };
}

function printPlanRequirements(lines, plan) {
  for (const requirement of plan.requirements) {
    lines.push(`  [${requirement.requirementId}] ${requirement.method} - ${requirement.description}`);
    for (const criterion of requirement.criteria) {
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
      `Criteria: ${criteriaTotal} (file-inspection: ${counts.fileInspection}, manual-review: ${counts.manualReview})\n`,
    );
    output.write(`Plan: ${result.planPath}\n`);
    output.write(`Snapshot: ${result.snapshotPath}\n`);
    output.write(
      `Review or edit the plan file before execution. Then run 'agent-qa verify run ${result.runId}'.\n`,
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

async function runRunCommand({ runId, cwd, output, errorOutput }) {
  try {
    await requireInitialized(cwd);
    const result = await executeVerificationRun({ cwd, runId });
    const summary = result.verdicts.summary;
    output.write(`Verification run completed: ${runId}\n`);
    output.write(`Overall result: ${result.verdicts.overallResult}\n`);
    output.write(
      `Summary: PASS ${summary.pass}, FAIL ${summary.fail}, NEEDS REVIEW ${summary.needsReview}, NOT TESTED ${summary.notTested}\n`,
    );
    for (const verdict of result.verdicts.verdicts) {
      output.write(`  [${verdict.requirementId}] ${verdict.verdict} - ${verdict.description}\n`);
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
      printPlanRequirements(lines, plan);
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
          const summary = String(criterion.summary ?? "").trim();
          const normalizedSummary = summary.replace(/\s+/g, " ");
          if (normalizedSummary && !normalizedExplanation.includes(normalizedSummary)) {
            lines.push(`       ${summary}`);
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
  if (command === "run") {
    if (rest.length !== 1) {
      errors.write("Usage: agent-qa verify run <run-id>\n");
      return 1;
    }
    return runRunCommand({ runId: rest[0], cwd, output, errorOutput: errors });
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

