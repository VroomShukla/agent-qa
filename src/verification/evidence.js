import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import {
  createDirectoryExclusive,
  ensureSafeDirectory,
  isStorageSafetyError,
  readStorageFile,
  writeFileExclusive,
} from "../storage/safe-storage.js";
import { VERIFICATION_SCHEMA_VERSION } from "./constants.js";
import { VerificationError } from "./errors.js";
import { redactDeep } from "./redact.js";
import { evidenceBaseDirectory, serializeJson, writeJsonExclusive, writeTextExclusive } from "./store.js";

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function padNumber(value) {
  return String(value).padStart(4, "0");
}

export function evidenceDirectory(cwd, runId) {
  return join(evidenceBaseDirectory(cwd), runId);
}

export async function createEvidenceStore({ cwd, runId, now = () => new Date() }) {
  const base = evidenceBaseDirectory(cwd);
  await ensureSafeDirectory(cwd, base);
  const directory = join(base, runId);
  try {
    await createDirectoryExclusive(cwd, directory);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new VerificationError(
        `Evidence for verification run ${runId} already exists and was not overwritten.`,
        "EVIDENCE_EXISTS",
      );
    }
    throw error;
  }

  const createdAt = (typeof now === "function" ? now() : new Date()).toISOString();
  const items = [];
  const payloads = {};

  return {
    directory,
    async add({ kind, method, requirementIds, checkIds = [], criterionIndex = null, summary, data }) {
      const number = items.length + 1;
      const id = `EV-${padNumber(number)}`;
      const fileName = `ev-${padNumber(number)}.json`;
      const payload = redactDeep({
        schemaVersion: VERIFICATION_SCHEMA_VERSION,
        id,
        runId,
        kind,
        method,
        requirementIds,
        checkIds,
        criterionIndex,
        createdAt: (typeof now === "function" ? now() : new Date()).toISOString(),
        summary,
        data,
      });
      const text = serializeJson(payload);
      const path = join(directory, fileName);
      await writeTextExclusive(cwd, path, text);
      const contentHash = sha256Text(text);
      const item = {
        id,
        kind,
        method,
        requirementIds,
        checkIds,
        criterionIndex,
        createdAt: payload.createdAt,
        summary: payload.summary,
        file: fileName,
        contentHash,
        size: Buffer.byteLength(text, "utf8"),
      };
      items.push(item);
      payloads[id] = payload;
      return { item, payload };
    },
    async addArtifact({
      kind,
      method,
      requirementIds,
      checkIds = [],
      criterionIndex = null,
      summary,
      mediaType,
      extension = "png",
      data,
    }) {
      const buffer = Buffer.isBuffer(data)
        ? data
        : data instanceof Uint8Array
          ? Buffer.from(data)
          : null;
      if (!buffer || buffer.length === 0) {
        throw new VerificationError(
          "Evidence artifact data must be a non-empty buffer.",
          "INVALID_ARTIFACT",
        );
      }
      if (typeof mediaType !== "string" || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mediaType)) {
        throw new VerificationError(
          "Evidence artifact mediaType is not valid.",
          "INVALID_ARTIFACT",
        );
      }
      if (typeof extension !== "string" || !/^[a-z0-9]+$/i.test(extension)) {
        throw new VerificationError(
          "Evidence artifact extension is not valid.",
          "INVALID_ARTIFACT",
        );
      }
      const number = items.length + 1;
      const id = `EV-${padNumber(number)}`;
      const fileName = `artifact-${padNumber(number)}.${extension}`;
      const createdAt = (typeof now === "function" ? now() : new Date()).toISOString();
      const path = join(directory, fileName);
      await writeFileExclusive(cwd, path, buffer);
      const contentHash = sha256Buffer(buffer);
      const item = {
        id,
        kind,
        method,
        requirementIds,
        checkIds,
        criterionIndex,
        createdAt,
        summary: redactDeep(summary),
        file: fileName,
        contentHash,
        size: buffer.length,
        artifact: true,
        mediaType,
      };
      items.push(item);
      return { item };
    },
    async writeIndex() {
      const index = redactDeep({
        schemaVersion: VERIFICATION_SCHEMA_VERSION,
        runId,
        createdAt,
        items,
      });
      await writeJsonExclusive(cwd, join(directory, "index.json"), index);
      return index;
    },
    bundle() {
      return {
        index: {
          schemaVersion: VERIFICATION_SCHEMA_VERSION,
          runId,
          createdAt,
          items,
        },
        payloads,
      };
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSafeEvidenceFile(file) {
  return (
    typeof file === "string" &&
    file.length > 0 &&
    file === basename(file) &&
    !file.includes("..") &&
    !file.includes("/") &&
    !file.includes("\\")
  );
}

export async function verifyEvidenceIntegrity(cwd, runId) {
  const errors = [];
  const indexPath = join(evidenceDirectory(cwd, runId), "index.json");
  let indexText;
  try {
    indexText = await readStorageFile(cwd, indexPath, { encoding: "utf8" });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    return {
      valid: false,
      errors: [`Could not read evidence index for run ${runId}: ${error.code ?? error.message}`],
      index: null,
      payloads: {},
      artifacts: {},
    };
  }
  let index;
  try {
    index = JSON.parse(indexText);
  } catch {
    return {
      valid: false,
      errors: ["Evidence index is not valid JSON."],
      index: null,
      payloads: {},
      artifacts: {},
    };
  }
  if (!isPlainObject(index) || !Array.isArray(index.items)) {
    return {
      valid: false,
      errors: ["Evidence index must contain an items array."],
      index: null,
      payloads: {},
      artifacts: {},
    };
  }
  if (index.runId !== runId) errors.push("Evidence index runId does not match the requested run.");
  const payloads = {};
  const artifacts = {};
  const seenIds = new Set();
  for (const [position, item] of index.items.entries()) {
    const label = `items[${position}]`;
    if (!isPlainObject(item)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    if (typeof item.id !== "string" || !item.id) {
      errors.push(`${label}.id must be a non-empty string.`);
      continue;
    }
    if (seenIds.has(item.id)) {
      errors.push(`${label}.id is duplicated: ${item.id}.`);
      continue;
    }
    seenIds.add(item.id);
    if (!isSafeEvidenceFile(item.file)) {
      errors.push(`${label}.file must be a safe file name inside the evidence folder.`);
      continue;
    }
    if (item.artifact === true) {
      if (typeof item.mediaType !== "string" || item.mediaType.length === 0) {
        errors.push(`${label}.mediaType must be a non-empty string for an artifact.`);
      }
      let buffer;
      try {
        buffer = await readStorageFile(cwd, join(evidenceDirectory(cwd, runId), item.file));
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        errors.push(`Evidence file ${item.file} could not be read: ${error.code ?? "read error"}.`);
        continue;
      }
      const actualHash = sha256Buffer(buffer);
      if (actualHash !== item.contentHash) {
        errors.push(`Evidence file ${item.file} hash does not match the index.`);
        continue;
      }
      if (buffer.length !== item.size) {
        errors.push(`Evidence file ${item.file} size does not match the index.`);
      }
      artifacts[item.id] = {
        id: item.id,
        kind: item.kind,
        method: item.method,
        file: item.file,
        contentHash: item.contentHash,
        size: item.size,
        mediaType: item.mediaType,
        summary: item.summary,
      };
      continue;
    }
    let text;
    try {
      text = await readStorageFile(cwd, join(evidenceDirectory(cwd, runId), item.file), {
        encoding: "utf8",
      });
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
      errors.push(`Evidence file ${item.file} could not be read: ${error.code ?? "read error"}.`);
      continue;
    }
    const actualHash = sha256Text(text);
    if (actualHash !== item.contentHash) {
      errors.push(`Evidence file ${item.file} hash does not match the index.`);
      continue;
    }
    if (Buffer.byteLength(text, "utf8") !== item.size) {
      errors.push(`Evidence file ${item.file} size does not match the index.`);
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      errors.push(`Evidence file ${item.file} is not valid JSON.`);
      continue;
    }
    if (!isPlainObject(payload) || payload.id !== item.id || payload.runId !== runId) {
      errors.push(`Evidence file ${item.file} does not match its index entry.`);
      continue;
    }
    const metadataMatches =
      payload.kind === item.kind &&
      payload.method === item.method &&
      payload.criterionIndex === item.criterionIndex &&
      payload.createdAt === item.createdAt &&
      payload.summary === item.summary &&
      JSON.stringify(payload.requirementIds) === JSON.stringify(item.requirementIds) &&
      JSON.stringify(payload.checkIds) === JSON.stringify(item.checkIds);
    if (!metadataMatches) {
      errors.push(`Evidence file ${item.file} metadata does not match its index entry.`);
      continue;
    }
    payloads[item.id] = payload;
  }
  return { valid: errors.length === 0, errors, index, payloads, artifacts };
}
