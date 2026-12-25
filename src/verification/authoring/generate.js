import { safeEndpointDisplay } from "../../cli/endpoints.js";
import { readProjectConfig } from "../../config.js";
import { buildRequirementScopeItems } from "../../requirements/scope.js";
import { validateBrowserRecipe } from "../browser/recipe.js";
import { MAX_RECIPE_BYTES } from "../browser/policy.js";
import { VERIFICATION_METHODS, VERIFICATION_RUN_STATUS } from "../constants.js";
import { VerificationError } from "../errors.js";
import {
  checkProjectPathPolicy,
  resolveProjectFile,
  validateRelativeProjectPath,
} from "../methods/file-inspection.js";
import { redactSecrets } from "../redact.js";
import { testCommandKey, testIdentity } from "../reverification.js";
import {
  criterionStateHash,
  findPlanCriterion,
  proposalSignature,
  sha256Text,
  validateProposalCandidate,
} from "./apply.js";
import { collectAuthoringContext } from "./context.js";
import {
  PROPOSAL_STATUS,
  loadRunAuthoringState,
  nextProposalId,
  readProposalDocument,
  supersedePendingProposals,
  writeProposalDocument,
} from "./proposals.js";
import {
  AUTHORING_JSON_SCHEMA,
  buildAuthoringMessages,
  parseProposalsJson,
  validateParsedProposalEnvelope,
} from "./schema.js";
import {
  isCloudAuthoringProvider,
  resolveAuthoringSettings,
} from "./settings.js";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function boundedText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function rejectedRecord({
  id,
  timestamp,
  requirementId = null,
  criterionIndex = null,
  targetCriterion = null,
  method = null,
  rationale = "",
  reason,
}) {
  const cleanReason = boundedText(String(reason ?? "The proposal is not valid."), 1000);
  return {
    id,
    requirementId: typeof requirementId === "string" && requirementId ? requirementId : null,
    criterionIndex: Number.isInteger(criterionIndex) && criterionIndex >= 0 ? criterionIndex : null,
    targetCriterion: typeof targetCriterion === "string" ? targetCriterion : null,
    method: typeof method === "string" ? method : null,
    rationale,
    status: PROPOSAL_STATUS.REJECTED,
    rejectedBy: "validator",
    rejectionReason: cleanReason,
    staleReason: null,
    reviewedAt: timestamp,
    appliedCheckId: null,
    validation: {
      valid: false,
      errors: [cleanReason],
      checkedAt: timestamp,
      browserBaseUrlConfigured: null,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

async function normalizeRawProposal({
  raw,
  cwd,
  prepared,
  id,
  timestamp,
  seenSignatures,
}) {
  const { run, snapshot, plan } = prepared;
  if (!isPlainObject(raw)) {
    return rejectedRecord({
      id,
      timestamp,
      reason: "The proposal is not a JSON object.",
    });
  }
  const rationale = redactSecrets(
    boundedText(
      typeof raw.rationale === "string" ? raw.rationale.replace(/\s+/g, " ").trim() : "",
      1000,
    ),
  );
  const requirementId =
    typeof raw.requirementId === "string" ? raw.requirementId.trim().slice(0, 120) : "";
  if (!requirementId) {
    return rejectedRecord({
      id,
      timestamp,
      rationale,
      reason: "requirementId must be a non-empty string.",
    });
  }
  const requirement = (Array.isArray(snapshot.requirements) ? snapshot.requirements : []).find(
    (entry) => entry.id === requirementId,
  );
  if (!requirement) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      rationale,
      reason: `Requirement ${requirementId} is not in the approved requirement set for this run.`,
    });
  }
  const criteria = Array.isArray(requirement.acceptanceCriteria)
    ? requirement.acceptanceCriteria
    : [];
  if (
    !Number.isInteger(raw.criterionNumber) ||
    raw.criterionNumber < 1 ||
    raw.criterionNumber > criteria.length
  ) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      rationale,
      reason: `criterionNumber must be an integer from 1 to ${criteria.length} for ${requirementId}.`,
    });
  }
  const criterionIndex = raw.criterionNumber - 1;
  const targetCriterion = criteria[criterionIndex];
  const rawMethod = typeof raw.method === "string" ? raw.method.trim() : "";
  if (rawMethod === VERIFICATION_METHODS.MANUAL_REVIEW) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: "Proposals cannot assign manual-review. Leave the criterion in manual review.",
    });
  }
  if (
    rawMethod !== VERIFICATION_METHODS.PROJECT_TESTS &&
    rawMethod !== VERIFICATION_METHODS.BROWSER &&
    rawMethod !== VERIFICATION_METHODS.FILE_INSPECTION
  ) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod || null,
      rationale,
      reason:
        'method must be "project-tests", "browser", or "file-inspection". Arbitrary commands and unsupported methods are not allowed.',
    });
  }
  const material = buildRequirementScopeItems(snapshot, requirement).filter(
    (item) => item.material === true,
  );
  if (material.length > 0) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: `Requirement ${requirementId} has unresolved material scope questions and must stay in manual review: ${material
        .map((item) => item.text)
        .join(" | ")}`,
    });
  }
  const found = findPlanCriterion(plan, requirementId, criterionIndex);
  if (!found) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: `Requirement ${requirementId} criterion ${criterionIndex + 1} is not in the plan.`,
    });
  }
  if (found.criterion.method !== VERIFICATION_METHODS.MANUAL_REVIEW) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: `The criterion already has an executable check (${found.criterion.method}). Proposals only cover criteria that need a check.`,
    });
  }

  const proposal = {
    id,
    requirementId,
    criterionIndex,
    targetCriterion,
    method: rawMethod,
    rationale: rationale || "No rationale provided.",
    status: PROPOSAL_STATUS.PENDING,
    rejectedBy: null,
    rejectionReason: null,
    staleReason: null,
    reviewedAt: null,
    appliedCheckId: null,
    baseCriterionHash: criterionStateHash(found.criterion),
    validation: {
      valid: true,
      errors: [],
      checkedAt: timestamp,
      browserBaseUrlConfigured: null,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  if (rawMethod === VERIFICATION_METHODS.PROJECT_TESTS) {
    const testId = typeof raw.testId === "string" ? raw.testId.trim() : "";
    if (!testId) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: "testId is required for a project-tests proposal.",
      });
    }
    const catalog = Array.isArray(plan.testCatalog) ? plan.testCatalog : [];
    const entry = catalog.find((item) => item?.id === testId);
    if (!entry) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `testId does not reference an existing discovered test in testCatalog: ${testId}.`,
      });
    }
    const identity = testIdentity(entry);
    const commandKey = testCommandKey(entry);
    if (!identity || !commandKey) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: "The referenced project test has no safe identity and command.",
      });
    }
    proposal.testId = testId;
    proposal.baseTestIdentity = identity;
    proposal.baseTestCommandHash = sha256Text(commandKey);
  } else if (rawMethod === VERIFICATION_METHODS.BROWSER) {
    const recipe = raw.browserRecipe;
    const recipeValidation = validateBrowserRecipe(recipe);
    if (!recipeValidation.valid) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `Browser recipe is not valid: ${recipeValidation.errors.join(" ")}`,
      });
    }
    const serialized = JSON.stringify(recipe);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RECIPE_BYTES) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `Browser recipe must be ${MAX_RECIPE_BYTES} bytes or smaller.`,
      });
    }
    if (redactSecrets(serialized) !== serialized) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason:
          "The browser recipe contains secret-like data. Use synthetic test data only.",
      });
    }
    proposal.recipe = JSON.parse(serialized);
  } else if (rawMethod === VERIFICATION_METHODS.FILE_INSPECTION) {
    const fileCheck = raw.fileCheck;
    if (!isPlainObject(fileCheck)) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: "fileCheck must be an object with type, path, and optional text.",
      });
    }
    if (fileCheck.type !== "file-exists" && fileCheck.type !== "file-contains") {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: 'fileCheck.type must be "file-exists" or "file-contains".',
      });
    }
    const pathValidation = validateRelativeProjectPath(fileCheck.path);
    if (!pathValidation.valid) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `fileCheck.path is not safe: ${pathValidation.error}`,
      });
    }
    const policy = checkProjectPathPolicy(pathValidation.normalized);
    if (!policy.allowed) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `fileCheck.path is not allowed: ${policy.message}`,
      });
    }
    if (
      fileCheck.type === "file-contains" &&
      (typeof fileCheck.text !== "string" ||
        fileCheck.text.length === 0 ||
        fileCheck.text.includes("\0") ||
        fileCheck.text.length > 5000)
    ) {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason:
          "fileCheck.text must be a non-empty string of 5000 characters or fewer without null bytes.",
      });
    }
    const resolved = await resolveProjectFile(cwd, pathValidation.normalized);
    if (resolved.status === "blocked") {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `fileCheck.path is not allowed: ${resolved.message}`,
      });
    }
    if (resolved.status === "not-file") {
      return rejectedRecord({
        id,
        timestamp,
        requirementId,
        criterionIndex,
        targetCriterion,
        method: rawMethod,
        rationale,
        reason: `fileCheck.path is not a regular file: ${pathValidation.normalized}.`,
      });
    }
    proposal.fileCheck = {
      type: fileCheck.type,
      path: pathValidation.normalized,
      ...(fileCheck.type === "file-contains" ? { text: fileCheck.text } : {}),
    };
  }

  const signature = proposalSignature(proposal);
  if (seenSignatures.has(signature)) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: "Duplicate proposal for the same criterion and check.",
    });
  }

  const validation = validateProposalCandidate({
    snapshot,
    plan,
    proposal,
    runId: run.id,
    taskId: run.taskId,
    contentHash: run.requirementSet.contentHash,
    allowMissingBrowserBaseUrl: true,
  });
  if (!validation.valid) {
    return rejectedRecord({
      id,
      timestamp,
      requirementId,
      criterionIndex,
      targetCriterion,
      method: rawMethod,
      rationale,
      reason: `Proposal failed validation: ${validation.errors.join(" ")}`,
    });
  }
  if (rawMethod === VERIFICATION_METHODS.BROWSER) {
    proposal.validation.browserBaseUrlConfigured = validation.browserBaseUrlMissing !== true;
  }
  seenSignatures.add(signature);
  return proposal;
}

export async function prepareProposalContext({
  cwd,
  runId,
  includeFiles = [],
  config = null,
}) {
  let projectConfig = config;
  if (!projectConfig) {
    try {
      projectConfig = await readProjectConfig(cwd);
    } catch (error) {
      throw new VerificationError(error.message, "CONFIG_READ_FAILED");
    }
  }
  if (!projectConfig) {
    throw new VerificationError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  const selected = resolveAuthoringSettings(projectConfig);
  const state = await loadRunAuthoringState({ cwd, runId });
  if (state.run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} is ${state.run.status}. Proposals can only be generated for planned runs. Create a new plan with 'veriqo verify plan ${state.run.taskId}'.`,
      "RUN_NOT_EDITABLE",
    );
  }
  const contextResult = await collectAuthoringContext({
    cwd,
    run: state.run,
    plan: state.plan,
    snapshot: state.snapshot,
    task: state.task,
    config: projectConfig,
    includeFiles,
  });
  const cloud = isCloudAuthoringProvider(selected.provider, selected.settings.endpoint);
  const cloudWarning = cloud
    ? `Warning: project context will be sent to ${selected.provider.name} at ${safeEndpointDisplay(
        selected.settings.endpoint,
        { fallback: "the provider endpoint" },
      )}. Review the context preview before sending it.`
    : null;
  return {
    ...state,
    config: projectConfig,
    selected,
    contextResult,
    cloud,
    cloudWarning,
  };
}

export async function generateAndSaveProposals({
  cwd,
  runId,
  prepared,
  provider = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = () => new Date(),
}) {
  const selectedProvider = provider ?? prepared.selected.provider;
  const { settings } = prepared.selected;
  await selectedProvider.check({
    endpoint: settings.endpoint,
    model: settings.model,
    fetchImpl,
    env,
  });
  const messages = buildAuthoringMessages(prepared.contextResult.text);
  const result = await selectedProvider.generate({
    endpoint: settings.endpoint,
    model: settings.model,
    messages,
    schema: AUTHORING_JSON_SCHEMA,
    fetchImpl,
    env,
  });
  if (!result || typeof result.text !== "string") {
    throw new VerificationError(
      "Verification authoring failed: the AI provider returned no text. No proposals were saved.",
      "INVALID_AI_RESPONSE",
    );
  }
  const parsed = parseProposalsJson(result.text);
  const rawProposals = validateParsedProposalEnvelope(parsed);

  const timestamp = toIso(now);
  const existing = await readProposalDocument({
    cwd,
    runId,
    run: prepared.run,
    snapshot: prepared.snapshot,
    plan: prepared.plan,
    persist: false,
    now,
  });
  const doc = existing.doc;
  supersedePendingProposals(doc, {
    timestamp,
    reason:
      "New proposals were generated after this proposal. Review the newer proposals.",
  });

  let nextNumber = Number(nextProposalId(doc).slice("PROP-".length));
  const allocateId = () => {
    const id = `PROP-${String(nextNumber).padStart(3, "0")}`;
    nextNumber += 1;
    return id;
  };

  const seenSignatures = new Set();
  let pendingCount = 0;
  let rejectedCount = 0;
  for (const raw of rawProposals) {
    const id = allocateId();
    const outcome = await normalizeRawProposal({
      raw,
      cwd,
      prepared,
      id,
      timestamp,
      seenSignatures,
    });
    doc.proposals.push(outcome);
    if (outcome.status === PROPOSAL_STATUS.PENDING) {
      pendingCount += 1;
      doc.history.push({
        at: timestamp,
        action: "generated",
        proposalId: id,
        requirementId: outcome.requirementId,
        criterionIndex: outcome.criterionIndex,
        by: "model",
        reason: null,
      });
    } else {
      rejectedCount += 1;
      doc.history.push({
        at: timestamp,
        action: "rejected",
        proposalId: id,
        requirementId: outcome.requirementId ?? null,
        criterionIndex: Number.isInteger(outcome.criterionIndex)
          ? outcome.criterionIndex
          : null,
        by: "validator",
        reason: outcome.rejectionReason,
      });
    }
  }

  doc.requirementSet = {
    version: prepared.snapshot.version,
    contentHash: prepared.run.requirementSet.contentHash,
  };
  doc.context = {
    hash: prepared.contextResult.hash,
    contextChars: prepared.contextResult.metadata.chars,
    includedFileCount: prepared.contextResult.metadata.includedFileCount,
    includedFiles: prepared.contextResult.metadata.includedFiles,
    truncated: prepared.contextResult.metadata.truncated,
    redacted: prepared.contextResult.metadata.redacted,
    provider: {
      id: selectedProvider.id ?? settings.provider,
      name: selectedProvider.name ?? settings.provider,
      model:
        typeof result.model === "string" && result.model.trim()
          ? result.model.trim()
          : settings.model,
      ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    },
    generatedAt: timestamp,
  };
  doc.history.push({
    at: timestamp,
    action: "generated-batch",
    proposalId: null,
    requirementId: null,
    criterionIndex: null,
    by: "system",
    contextHash: prepared.contextResult.hash,
    reason: `Generated ${rawProposals.length} model proposals (${pendingCount} pending, ${rejectedCount} rejected).`,
  });
  doc.updatedAt = timestamp;
  await writeProposalDocument(cwd, runId, doc);
  return {
    doc,
    added: pendingCount,
    rejected: rejectedCount,
    total: rawProposals.length,
    contextResult: prepared.contextResult,
    provider: doc.context.provider,
    path: existing.path,
  };
}

export async function proposeVerification({
  cwd,
  runId,
  includeFiles = [],
  allowCloud = false,
  preview = false,
  config = null,
  provider = null,
  fetchImpl = undefined,
  env = undefined,
  now = () => new Date(),
} = {}) {
  const prepared = await prepareProposalContext({
    cwd,
    runId,
    includeFiles,
    config,
  });
  const requiresCloudConfirmation = prepared.cloud === true && allowCloud !== true;
  if (preview) {
    return { preview: true, requiresCloudConfirmation, prepared };
  }
  if (requiresCloudConfirmation) {
    return { preview: false, requiresCloudConfirmation: true, prepared };
  }
  const options = {
    cwd,
    runId,
    prepared,
    provider,
    now,
  };
  if (fetchImpl !== undefined) options.fetchImpl = fetchImpl;
  if (env !== undefined) options.env = env;
  const generated = await generateAndSaveProposals(options);
  return {
    preview: false,
    requiresCloudConfirmation: false,
    prepared,
    ...generated,
  };
}
