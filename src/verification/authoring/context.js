import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buildRequirementScopeItems } from "../../requirements/scope.js";
import { VerificationError } from "../errors.js";
import {
  MAX_INSPECTED_FILE_BYTES,
  resolveProjectFile,
  validateRelativeProjectPath,
} from "../methods/file-inspection.js";
import { redactDeep, redactSecrets } from "../redact.js";

export const AUTHORING_CONTEXT_SCHEMA_VERSION = 1;
export const AUTHORING_CONTEXT_KIND = "agent-qa-verification-authoring-context";

export const AUTHORING_CONTEXT_LIMITS = Object.freeze({
  maxIncludedFiles: 10,
  maxIncludedFileBytes: MAX_INSPECTED_FILE_BYTES,
  maxIncludedFileChars: 12000,
  maxIncludedTotalChars: 20000,
  maxRequirementTextChars: 4000,
  maxApproachChars: 2000,
  maxTestCatalogEntries: 300,
});

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function truncateText(value, maxLength, state) {
  const text = typeof value === "string" ? value : "";
  if (text.length <= maxLength) return text;
  state.truncated = true;
  return `${text.slice(0, maxLength)}...[truncated]`;
}

function boundedStringArray(value, { maxItems, maxLength, state }) {
  if (!Array.isArray(value)) return [];
  const items = value
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .slice(0, maxItems)
    .map((item) => truncateText(item.trim(), maxLength, state));
  if (value.length > maxItems) state.truncated = true;
  return items;
}

function summarizeChecks(planCriterion) {
  if (!planCriterion || !Array.isArray(planCriterion.checks)) return [];
  return planCriterion.checks.map((check) => {
    if (!check || typeof check !== "object") return "unknown";
    if (check.method === "project-tests") return `project-test:${check.testId ?? "unknown"}`;
    if (check.method === "browser") return "browser-recipe";
    if (check.method === "file-inspection") {
      return `file-inspection:${check.type ?? "unknown"}:${check.path ?? "unknown"}`;
    }
    return String(check.method ?? "unknown");
  });
}

async function collectIncludedFiles({ cwd, includeFiles, state }) {
  const requested = Array.isArray(includeFiles) ? includeFiles : [];
  const uniquePaths = [];
  const seen = new Set();
  for (const raw of requested) {
    if (typeof raw !== "string") {
      throw new VerificationError(
        "Included file paths must be non-empty strings.",
        "UNSAFE_CONTEXT_PATH",
      );
    }
    const validated = validateRelativeProjectPath(raw);
    if (!validated.valid) {
      throw new VerificationError(
        `Included file path is not safe: ${raw}. ${validated.error}`,
        "UNSAFE_CONTEXT_PATH",
      );
    }
    if (seen.has(validated.normalized)) continue;
    seen.add(validated.normalized);
    uniquePaths.push(validated.normalized);
    if (uniquePaths.length > AUTHORING_CONTEXT_LIMITS.maxIncludedFiles) {
      throw new VerificationError(
        `At most ${AUTHORING_CONTEXT_LIMITS.maxIncludedFiles} additional files can be included in the authoring context.`,
        "CONTEXT_LIMIT_EXCEEDED",
      );
    }
  }

  const entries = [];
  let usedChars = 0;
  for (const relativePath of uniquePaths) {
    const resolved = await resolveProjectFile(cwd, relativePath);
    if (resolved.status === "blocked") {
      throw new VerificationError(
        `Included file is not safe: ${relativePath}. ${resolved.message}`,
        "UNSAFE_CONTEXT_PATH",
      );
    }
    if (resolved.status === "missing") {
      throw new VerificationError(
        `Included file was not found: ${relativePath}`,
        "INCLUDED_FILE_NOT_FOUND",
      );
    }
    if (resolved.status === "not-file") {
      throw new VerificationError(
        `Included path is not a regular file: ${relativePath}`,
        "INCLUDED_FILE_NOT_REGULAR",
      );
    }
    if (resolved.status === "error") {
      throw new VerificationError(
        `Included file could not be inspected: ${relativePath} (${resolved.code ?? "READ_ERROR"}).`,
        "INCLUDED_FILE_READ_FAILED",
      );
    }
    if (resolved.info.size > AUTHORING_CONTEXT_LIMITS.maxIncludedFileBytes) {
      throw new VerificationError(
        `Included file is too large: ${relativePath}. Limit: ${AUTHORING_CONTEXT_LIMITS.maxIncludedFileBytes} bytes.`,
        "INCLUDED_FILE_TOO_LARGE",
      );
    }
    let buffer;
    try {
      buffer = await readFile(resolved.path);
    } catch (error) {
      throw new VerificationError(
        `Included file could not be read: ${relativePath} (${error.code ?? "READ_ERROR"}).`,
        "INCLUDED_FILE_READ_FAILED",
      );
    }
    if (buffer.length > AUTHORING_CONTEXT_LIMITS.maxIncludedFileBytes) {
      throw new VerificationError(
        `Included file is too large: ${relativePath}. Limit: ${AUTHORING_CONTEXT_LIMITS.maxIncludedFileBytes} bytes.`,
        "INCLUDED_FILE_TOO_LARGE",
      );
    }
    const fileHash = sha256Buffer(buffer);
    const binary = buffer.includes(0);
    if (binary) {
      entries.push({
        path: resolved.normalizedPath,
        size: buffer.length,
        sha256: fileHash,
        binary: true,
        truncated: false,
        originalChars: null,
        includedChars: 0,
        content: null,
      });
      continue;
    }
    const originalText = buffer.toString("utf8");
    const redactedText = redactSecrets(originalText);
    if (redactedText !== originalText) state.redacted = true;
    const remaining = Math.max(
      0,
      AUTHORING_CONTEXT_LIMITS.maxIncludedTotalChars - usedChars,
    );
    const allowed = Math.min(
      AUTHORING_CONTEXT_LIMITS.maxIncludedFileChars,
      remaining,
    );
    const content = redactedText.length <= allowed ? redactedText : redactedText.slice(0, allowed);
    const truncated = content.length < redactedText.length;
    if (truncated) state.truncated = true;
    usedChars += content.length;
    entries.push({
      path: resolved.normalizedPath,
      size: buffer.length,
      sha256: fileHash,
      binary: false,
      truncated,
      originalChars: redactedText.length,
      includedChars: content.length,
      content,
    });
  }
  return entries;
}

export function buildAuthoringContext({
  run,
  plan,
  snapshot,
  task = null,
  config = null,
  includedFileEntries = [],
  state = { truncated: false },
}) {
  const planRequirements = new Map(
    (Array.isArray(plan?.requirements) ? plan.requirements : [])
      .filter((entry) => entry && typeof entry.requirementId === "string")
      .map((entry) => [entry.requirementId, entry]),
  );
  const requirements = (Array.isArray(snapshot?.requirements) ? snapshot.requirements : []).map(
    (requirement) => {
      const planRequirement = planRequirements.get(requirement.id) ?? null;
      const scopeItems = buildRequirementScopeItems(snapshot, requirement);
      const criteria = (Array.isArray(requirement.acceptanceCriteria)
        ? requirement.acceptanceCriteria
        : []
      ).map((criterionText, index) => {
        const planCriterion =
          (Array.isArray(planRequirement?.criteria)
            ? planRequirement.criteria.find((entry) => entry.index === index)
            : null) ??
          planRequirement?.criteria?.[index] ??
          null;
        return {
          index,
          criterionNumber: index + 1,
          text: truncateText(
            criterionText,
            AUTHORING_CONTEXT_LIMITS.maxRequirementTextChars,
            state,
          ),
          currentMethod: planCriterion?.method ?? "manual-review",
          currentChecks: summarizeChecks(planCriterion),
        };
      });
      return {
        id: requirement.id,
        description: truncateText(
          requirement.description,
          AUTHORING_CONTEXT_LIMITS.maxRequirementTextChars,
          state,
        ),
        classification: requirement.classification ?? null,
        priority: requirement.priority ?? null,
        verificationApproach: truncateText(
          requirement.verificationApproach ?? "",
          AUTHORING_CONTEXT_LIMITS.maxApproachChars,
          state,
        ),
        criteria,
        unresolvedItems: scopeItems.map((item) => ({
          text: truncateText(item.text, AUTHORING_CONTEXT_LIMITS.maxApproachChars, state),
          kind: item.kind,
          impact: item.impact,
          material: item.material === true,
          classification: item.classification,
        })),
        hasMaterialUnresolvedScope: scopeItems.some((item) => item.material === true),
      };
    },
  );

  const catalog = Array.isArray(plan?.testCatalog) ? plan.testCatalog : [];
  if (catalog.length > AUTHORING_CONTEXT_LIMITS.maxTestCatalogEntries) {
    state.truncated = true;
  }
  const testCatalog = catalog
    .slice(0, AUTHORING_CONTEXT_LIMITS.maxTestCatalogEntries)
    .map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const item = {
        id: truncateText(entry.id, 80, state),
        method: entry.method ?? "project-tests",
        kind: truncateText(entry.kind, 60, state),
        label: truncateText(entry.label, 500, state),
      };
      if (typeof entry.testFile === "string") {
        item.testFile = truncateText(entry.testFile, 500, state);
      }
      if (typeof entry.script === "string") {
        item.script = truncateText(entry.script, 100, state);
      }
      if (typeof entry.packageManager === "string") {
        item.packageManager = truncateText(entry.packageManager, 40, state);
      }
      if (Number.isInteger(entry.command?.timeoutMs)) {
        item.timeoutMs = entry.command.timeoutMs;
      }
      return item;
    })
    .filter(Boolean);

  const setup =
    config?.project?.setup && typeof config.project.setup === "object"
      ? config.project.setup
      : {};
  const scriptNames =
    setup.scripts && typeof setup.scripts === "object" && !Array.isArray(setup.scripts)
      ? boundedStringArray(Object.keys(setup.scripts), {
          maxItems: 100,
          maxLength: 100,
          state,
        })
      : [];

  const project = {
    name: truncateText(
      run?.project?.name ?? snapshot?.project?.name ?? config?.project?.name ?? "",
      200,
      state,
    ),
    languages: boundedStringArray(setup.languages, {
      maxItems: 20,
      maxLength: 60,
      state,
    }),
    manifests: boundedStringArray(setup.manifests, {
      maxItems: 30,
      maxLength: 200,
      state,
    }),
    packageManager:
      typeof setup.packageManager === "string"
        ? truncateText(setup.packageManager, 40, state)
        : null,
    scriptNames,
  };

  const context = {
    schemaVersion: AUTHORING_CONTEXT_SCHEMA_VERSION,
    kind: AUTHORING_CONTEXT_KIND,
    runId: run?.id ?? null,
    taskId: run?.taskId ?? snapshot?.taskId ?? null,
    requirementSet: {
      version: snapshot?.version ?? null,
      contentHash: run?.requirementSet?.contentHash ?? null,
    },
    project,
    task: {
      id: run?.taskId ?? null,
      agent: truncateText(task?.agentName ?? task?.agent ?? "unknown", 100, state),
    },
    requirements,
    testCatalog,
    includedFiles: includedFileEntries,
  };

  const rawSerialized = JSON.stringify(context);
  const redactedContext = redactDeep(context);
  const redacted =
    state.redacted === true || JSON.stringify(redactedContext) !== rawSerialized;
  const text = JSON.stringify(redactedContext, null, 2);
  const hash = sha256Text(text);
  const includedFiles = includedFileEntries.map(({ content, ...metadata }) => metadata);
  return {
    context: redactedContext,
    text,
    hash,
    metadata: {
      hash,
      chars: text.length,
      redacted,
      truncated: state.truncated === true,
      includedFileCount: includedFiles.length,
      includedFiles,
    },
  };
}

export async function collectAuthoringContext({
  cwd,
  run,
  plan,
  snapshot,
  task = null,
  config = null,
  includeFiles = [],
}) {
  const state = { truncated: false };
  const includedFileEntries = await collectIncludedFiles({
    cwd,
    includeFiles,
    state,
  });
  return buildAuthoringContext({
    run,
    plan,
    snapshot,
    task,
    config,
    includedFileEntries,
    state,
  });
}

export function computeAuthoringContextHash(text) {
  return sha256Text(String(text ?? ""));
}
