import { join } from "node:path";
import { computeRequirementSetHash } from "../../requirements/store.js";
import {
  isStorageSafetyError,
  readStorageFile,
  writeFileAtomic,
} from "../../storage/safe-storage.js";
import { validateRequirementSet } from "../../requirements/validate.js";
import { readTask } from "../../tasks/store.js";
import { VERIFICATION_RUN_STATUS, VERIFICATION_METHODS, VERIFICATION_SCHEMA_VERSION } from "../constants.js";
import { VerificationError } from "../errors.js";
import { validatePlan } from "../planner.js";
import { redactSecrets } from "../redact.js";
import { testCommandKey, testIdentity } from "../reverification.js";
import {
  readRunPlan,
  readVerificationRun,
  runDirectory,
  runPlanPath,
  runSnapshotPath,
  serializeJson,
} from "../store.js";
import {
  criterionStateHash,
  findPlanCriterion,
  proposalCheckMatchesCriterion,
  sha256Text,
  validateProposalCandidate,
} from "./apply.js";

export const RUN_PROPOSALS_FILE = "proposals.json";
export const PROPOSAL_SCHEMA_VERSION = 1;

export const PROPOSAL_STATUS = Object.freeze({
  PENDING: "pending",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
  STALE: "stale",
});

const STATUS_VALUES = new Set(Object.values(PROPOSAL_STATUS));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function proposalsPath(cwd, runId) {
  return join(runDirectory(cwd, runId), RUN_PROPOSALS_FILE);
}

export function createEmptyProposalDocument({ run, snapshot, createdAt }) {
  return {
    schemaVersion: PROPOSAL_SCHEMA_VERSION,
    runId: run.id,
    taskId: run.taskId,
    requirementSet: {
      version: snapshot.version,
      contentHash: run.requirementSet?.contentHash ?? null,
    },
    createdAt,
    updatedAt: createdAt,
    context: null,
    history: [],
    proposals: [],
  };
}

function validateProposalDocumentEnvelope(doc, runId) {
  if (!isPlainObject(doc)) {
    throw new VerificationError(
      `Proposal data for run ${runId} must be a JSON object.`,
      "PROPOSALS_INVALID",
    );
  }
  if (doc.schemaVersion !== PROPOSAL_SCHEMA_VERSION) {
    throw new VerificationError(
      `Proposal data for run ${runId} has an unsupported schemaVersion.`,
      "PROPOSALS_INVALID",
    );
  }
  if (doc.runId !== runId) {
    throw new VerificationError(
      `Proposal data run ID does not match the requested run ${runId}.`,
      "PROPOSALS_INVALID",
    );
  }
  if (!Array.isArray(doc.proposals)) {
    throw new VerificationError(
      `Proposal data for run ${runId} has no proposals array.`,
      "PROPOSALS_INVALID",
    );
  }
  if (!Array.isArray(doc.history)) {
    throw new VerificationError(
      `Proposal data for run ${runId} has no history array.`,
      "PROPOSALS_INVALID",
    );
  }
  const seenIds = new Set();
  for (const proposal of doc.proposals) {
    if (!isPlainObject(proposal) || typeof proposal.id !== "string" || !proposal.id) {
      throw new VerificationError(
        `Proposal data for run ${runId} contains an invalid proposal record.`,
        "PROPOSALS_INVALID",
      );
    }
    if (seenIds.has(proposal.id)) {
      throw new VerificationError(
        `Proposal data for run ${runId} contains duplicate proposal ID ${proposal.id}.`,
        "PROPOSALS_INVALID",
      );
    }
    seenIds.add(proposal.id);
    if (!STATUS_VALUES.has(proposal.status)) {
      throw new VerificationError(
        `Proposal ${proposal.id} for run ${runId} has an invalid status.`,
        "PROPOSALS_INVALID",
      );
    }
  }
}

export async function loadRunAuthoringState({ cwd, runId }) {
  const run = await readVerificationRun(cwd, runId);
  const requirementSet = isPlainObject(run.requirementSet) ? run.requirementSet : null;
  if (!requirementSet) {
    throw new VerificationError(
      `Verification run ${runId} has no requirement set record.`,
      "RUN_INVALID",
    );
  }
  let snapshotText;
  try {
    snapshotText = await readStorageFile(cwd, runSnapshotPath(cwd, runId), {
      encoding: "utf8",
    });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read the requirement snapshot for run ${runId}: ${error.code ?? "read error"}`,
      "SNAPSHOT_READ_FAILED",
    );
  }
  if (computeRequirementSetHash(snapshotText) !== requirementSet.contentHash) {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} does not match its recorded hash.`,
      "SNAPSHOT_HASH_MISMATCH",
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(snapshotText);
  } catch {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} is not valid JSON.`,
      "SNAPSHOT_INVALID",
    );
  }
  let task = null;
  try {
    task = await readTask(cwd, run.taskId);
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    task = null;
  }
  const requirementValidation = validateRequirementSet(snapshot, { task });
  if (!requirementValidation.valid) {
    throw new VerificationError(
      `The requirement snapshot for run ${runId} is not valid: ${requirementValidation.errors
        .slice(0, 3)
        .join(" ")}`,
      "SNAPSHOT_INVALID",
    );
  }
  const planResult = await readRunPlan(cwd, runId);
  const plan = planResult.data;
  const planValidation = validatePlan(plan, {
    runId,
    taskId: run.taskId,
    snapshot,
    contentHash: requirementSet.contentHash,
  });
  if (!planValidation.valid) {
    throw new VerificationError(
      `The verification plan for run ${runId} is not valid: ${planValidation.errors
        .slice(0, 5)
        .join(" ")}`,
      "PLAN_INVALID",
    );
  }
  return { run, snapshot, snapshotText, task, plan, planText: planResult.text };
}

function refreshProposalStates({ doc, run, plan, snapshot, now }) {
  let changed = false;
  const timestamp = toIso(now);
  const markStale = (proposal, reason) => {
    if (proposal.status === PROPOSAL_STATUS.REJECTED) return;
    if (proposal.status === PROPOSAL_STATUS.STALE && proposal.staleReason === reason) return;
    proposal.status = PROPOSAL_STATUS.STALE;
    proposal.staleReason = reason;
    proposal.updatedAt = timestamp;
    doc.history.push({
      at: timestamp,
      action: "marked-stale",
      proposalId: proposal.id,
      requirementId: typeof proposal.requirementId === "string" ? proposal.requirementId : null,
      criterionIndex: Number.isInteger(proposal.criterionIndex) ? proposal.criterionIndex : null,
      by: "system",
      reason,
    });
    changed = true;
  };

  const requirementSetMismatch =
    doc.requirementSet?.version !== snapshot.version ||
    doc.requirementSet?.contentHash !== run.requirementSet?.contentHash;

  for (const proposal of doc.proposals) {
    if (proposal.status === PROPOSAL_STATUS.REJECTED) continue;
    if (requirementSetMismatch) {
      markStale(proposal, "The requirement set for this run does not match the proposal.");
      continue;
    }
    const found = findPlanCriterion(plan, proposal.requirementId, proposal.criterionIndex);
    if (proposal.status === PROPOSAL_STATUS.ACCEPTED) {
      if (!found) {
        markStale(proposal, "The target requirement or criterion is no longer in the plan.");
        continue;
      }
      if (proposal.targetCriterion !== found.criterion.criterion) {
        markStale(proposal, "The target criterion text no longer matches the proposal.");
        continue;
      }
      if (!proposalCheckMatchesCriterion(proposal, found.criterion)) {
        markStale(proposal, "The accepted check was removed or changed in the plan.");
      }
      continue;
    }
    if (proposal.status !== PROPOSAL_STATUS.PENDING) continue;
    if (run.status === VERIFICATION_RUN_STATUS.COMPLETED) {
      markStale(
        proposal,
        "The verification run is completed. Pending proposals can no longer be accepted.",
      );
      continue;
    }
    if (!found) {
      markStale(proposal, "The target requirement or criterion is no longer in the plan.");
      continue;
    }
    if (proposal.targetCriterion !== found.criterion.criterion) {
      markStale(proposal, "The target criterion text no longer matches the proposal.");
      continue;
    }
    if (proposal.baseCriterionHash !== criterionStateHash(found.criterion)) {
      markStale(
        proposal,
        "The target criterion was changed after this proposal was created.",
      );
      continue;
    }
    if (proposal.method === VERIFICATION_METHODS.PROJECT_TESTS) {
      const catalog = Array.isArray(plan.testCatalog) ? plan.testCatalog : [];
      const entry = catalog.find((item) => item?.id === proposal.testId);
      if (!entry) {
        markStale(
          proposal,
          "The referenced project test is no longer in the plan test catalog.",
        );
        continue;
      }
      const identity = testIdentity(entry);
      const commandKey = testCommandKey(entry);
      const commandHash = commandKey ? sha256Text(commandKey) : null;
      if (
        !identity ||
        !commandHash ||
        identity !== proposal.baseTestIdentity ||
        commandHash !== proposal.baseTestCommandHash
      ) {
        markStale(
          proposal,
          "The referenced project test command changed after this proposal was created.",
        );
      }
    }
  }
  return changed;
}

export async function readProposalDocument({
  cwd,
  runId,
  run,
  snapshot,
  plan,
  persist = false,
  now = () => new Date(),
}) {
  const path = proposalsPath(cwd, runId);
  let text;
  try {
    text = await readStorageFile(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") {
      const doc = createEmptyProposalDocument({
        run,
        snapshot,
        createdAt: toIso(now),
      });
      return { doc, path, exists: false, changed: false, persisted: false };
    }
    if (isStorageSafetyError(error)) throw error;
    throw new VerificationError(
      `Could not read proposal data for run ${runId}: ${error.code ?? "read error"}.`,
      "PROPOSALS_READ_FAILED",
    );
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new VerificationError(
      `Proposal data for run ${runId} is not valid JSON.`,
      "PROPOSALS_INVALID",
    );
  }
  validateProposalDocumentEnvelope(doc, runId);
  const changed = refreshProposalStates({ doc, run, plan, snapshot, now });
  if (changed) {
    doc.updatedAt = toIso(now);
    if (persist && run.status === VERIFICATION_RUN_STATUS.PLANNED) {
      await writeFileAtomic(cwd, path, serializeJson(doc));
      return { doc, path, exists: true, changed: true, persisted: true };
    }
  }
  return { doc, path, exists: true, changed, persisted: false };
}

export async function writeProposalDocument(cwd, runId, doc) {
  const path = proposalsPath(cwd, runId);
  await writeFileAtomic(cwd, path, serializeJson(doc));
  return path;
}

export function supersedePendingProposals(doc, { timestamp, reason }) {
  let count = 0;
  for (const proposal of doc.proposals) {
    if (proposal?.status !== PROPOSAL_STATUS.PENDING) continue;
    proposal.status = PROPOSAL_STATUS.STALE;
    proposal.staleReason = reason;
    proposal.updatedAt = timestamp;
    doc.history.push({
      at: timestamp,
      action: "marked-stale",
      proposalId: proposal.id,
      requirementId: typeof proposal.requirementId === "string" ? proposal.requirementId : null,
      criterionIndex: Number.isInteger(proposal.criterionIndex) ? proposal.criterionIndex : null,
      by: "system",
      reason,
    });
    count += 1;
  }
  doc.updatedAt = timestamp;
  return count;
}

export function nextProposalId(doc) {
  let max = 0;
  for (const proposal of Array.isArray(doc?.proposals) ? doc.proposals : []) {
    const match = /^PROP-(\d+)$/.exec(String(proposal?.id ?? ""));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `PROP-${String(max + 1).padStart(3, "0")}`;
}

export async function acceptProposal({
  cwd,
  runId,
  proposalId,
  now = () => new Date(),
}) {
  const state = await loadRunAuthoringState({ cwd, runId });
  const { run, snapshot, plan } = state;
  if (run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} cannot accept proposals because it is ${run.status}. Create a new plan with 'veriqo verify plan ${run.taskId}'.`,
      "RUN_NOT_EDITABLE",
    );
  }
  const loaded = await readProposalDocument({
    cwd,
    runId,
    run,
    snapshot,
    plan,
    persist: true,
    now,
  });
  const doc = loaded.doc;
  const proposal = doc.proposals.find((entry) => entry.id === proposalId);
  if (!proposal) {
    throw new VerificationError(
      `Proposal not found: ${proposalId} for run ${runId}.`,
      "PROPOSAL_NOT_FOUND",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.REJECTED) {
    throw new VerificationError(
      `Proposal ${proposalId} was rejected and cannot be accepted. Reason: ${proposal.rejectionReason ?? "not recorded"}.`,
      "PROPOSAL_REJECTED",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.ACCEPTED) {
    throw new VerificationError(
      `Proposal ${proposalId} was already accepted${proposal.appliedCheckId ? ` as check ${proposal.appliedCheckId}` : ""}.`,
      "PROPOSAL_ALREADY_ACCEPTED",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.STALE) {
    throw new VerificationError(
      `Proposal ${proposalId} is stale and cannot be accepted: ${proposal.staleReason ?? "The proposal is outdated."} Run 'veriqo verify propose ${runId}' to generate fresh proposals.`,
      "PROPOSAL_STALE",
    );
  }
  if (proposal.status !== PROPOSAL_STATUS.PENDING) {
    throw new VerificationError(
      `Proposal ${proposalId} has an invalid status and cannot be accepted.`,
      "PROPOSALS_INVALID",
    );
  }

  const at = toIso(now);
  const validation = validateProposalCandidate({
    snapshot,
    plan,
    proposal,
    runId,
    taskId: run.taskId,
    contentHash: run.requirementSet.contentHash,
  });
  if (!validation.valid) {
    const reason = validation.errors.join(" ").slice(0, 1000);
    doc.history.push({
      at,
      action: "validation-failed",
      proposalId,
      requirementId: proposal.requirementId ?? null,
      criterionIndex: Number.isInteger(proposal.criterionIndex)
        ? proposal.criterionIndex
        : null,
      by: "system",
      reason,
    });
    doc.updatedAt = at;
    await writeProposalDocument(cwd, runId, doc);
    throw new VerificationError(
      `Proposal ${proposalId} failed validation and was not accepted. ${validation.errors.join(" ")}`,
      "PROPOSAL_INVALID",
    );
  }

  proposal.status = PROPOSAL_STATUS.ACCEPTED;
  proposal.reviewedAt = at;
  proposal.updatedAt = at;
  proposal.staleReason = null;
  proposal.appliedCheckId = validation.checkId;
  proposal.validation = {
    valid: true,
    errors: [],
    checkedAt: at,
    browserBaseUrlConfigured:
      proposal.method === VERIFICATION_METHODS.BROWSER
        ? true
        : proposal.validation?.browserBaseUrlConfigured ?? null,
  };
  doc.history.push({
    at,
    action: "accepted",
    proposalId,
    requirementId: proposal.requirementId,
    criterionIndex: proposal.criterionIndex,
    by: "human",
    reason: null,
    appliedCheckId: validation.checkId,
  });
  doc.updatedAt = at;

  await writeFileAtomic(cwd, runPlanPath(cwd, runId), serializeJson(validation.plan));
  await writeProposalDocument(cwd, runId, doc);
  return {
    proposal,
    plan: validation.plan,
    checkId: validation.checkId,
    run,
    doc,
    path: proposalsPath(cwd, runId),
  };
}

export async function rejectProposal({
  cwd,
  runId,
  proposalId,
  reason,
  now = () => new Date(),
}) {
  const state = await loadRunAuthoringState({ cwd, runId });
  const { run, snapshot, plan } = state;
  if (run.status !== VERIFICATION_RUN_STATUS.PLANNED) {
    throw new VerificationError(
      `Verification run ${runId} cannot reject proposals because it is ${run.status}. Only planned runs can be reviewed.`,
      "RUN_NOT_EDITABLE",
    );
  }
  const cleanedReason =
    typeof reason === "string"
      ? redactSecrets(reason.replace(/\s+/g, " ").trim()).slice(0, 1000)
      : "";
  if (!cleanedReason) {
    throw new VerificationError(
      "A rejection reason is required. Use --reason <text>.",
      "REJECTION_REASON_REQUIRED",
    );
  }
  const loaded = await readProposalDocument({
    cwd,
    runId,
    run,
    snapshot,
    plan,
    persist: true,
    now,
  });
  const doc = loaded.doc;
  const proposal = doc.proposals.find((entry) => entry.id === proposalId);
  if (!proposal) {
    throw new VerificationError(
      `Proposal not found: ${proposalId} for run ${runId}.`,
      "PROPOSAL_NOT_FOUND",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.REJECTED) {
    throw new VerificationError(
      `Proposal ${proposalId} was already rejected.`,
      "PROPOSAL_ALREADY_REJECTED",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.ACCEPTED) {
    throw new VerificationError(
      `Proposal ${proposalId} was already accepted and cannot be rejected.`,
      "PROPOSAL_ALREADY_ACCEPTED",
    );
  }
  if (proposal.status === PROPOSAL_STATUS.STALE) {
    throw new VerificationError(
      `Proposal ${proposalId} is stale and cannot be rejected: ${proposal.staleReason ?? "The proposal is outdated."}`,
      "PROPOSAL_STALE",
    );
  }
  if (proposal.status !== PROPOSAL_STATUS.PENDING) {
    throw new VerificationError(
      `Proposal ${proposalId} has an invalid status.`,
      "PROPOSALS_INVALID",
    );
  }
  const at = toIso(now);
  proposal.status = PROPOSAL_STATUS.REJECTED;
  proposal.rejectedBy = "human";
  proposal.rejectionReason = cleanedReason;
  proposal.reviewedAt = at;
  proposal.updatedAt = at;
  proposal.staleReason = null;
  doc.history.push({
    at,
    action: "rejected",
    proposalId,
    requirementId: proposal.requirementId,
    criterionIndex: proposal.criterionIndex,
    by: "human",
    reason: cleanedReason,
  });
  doc.updatedAt = at;
  await writeProposalDocument(cwd, runId, doc);
  return { proposal, doc, plan, path: proposalsPath(cwd, runId) };
}
