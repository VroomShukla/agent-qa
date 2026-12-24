import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { isStorageSafetyError, readStorageFile } from "../storage/safe-storage.js";
import { associateEventWithTask } from "../tasks/store.js";
import { IntegrationError } from "./adapter.js";

export const EVENT_TYPES = Object.freeze({
  TURN_END: "agent.turn-end",
  SESSION_END: "session.end",
  AGENT_IDLE: "agent.idle",
});

export function createEvent({ type, agent = null, sessionId = null, cwd = null, details = {} } = {}) {
  if (typeof type !== "string" || !type.trim()) {
    throw new IntegrationError("Event type must be a non-empty string.", "INVALID_EVENT");
  }

  return {
    schemaVersion: 1,
    type,
    agent,
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    details,
  };
}

function identityValue(event, fields) {
  const details = event.details && typeof event.details === "object" ? event.details : {};
  for (const field of fields) {
    for (const source of [details, event]) {
      const value = source?.[field];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return null;
}

export function eventDedupeKey(event) {
  if (!event || typeof event !== "object") return null;
  const details = event.details && typeof event.details === "object" ? event.details : {};
  const hookEvent = typeof details.hookEvent === "string" ? details.hookEvent : "";
  const prefix = `${event.agent ?? ""}:${event.type ?? ""}:${event.sessionId ?? ""}:${hookEvent}`;
  const explicit = identityValue(event, ["eventId", "dedupeKey"]);
  if (explicit) return `event:${prefix}:${explicit}`;
  const promptId = identityValue(event, ["promptId", "generationId"]);
  if (promptId) return `prompt:${prefix}:${promptId}`;
  const turnId = identityValue(event, ["turnId"]);
  if (turnId) return `turn:${prefix}:${turnId}`;
  return null;
}

export function eventFileName(event, dedupeKey = eventDedupeKey(event)) {
  const safeType = String(event.type ?? "event").replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40);
  if (dedupeKey) {
    const digest = createHash("sha256").update(dedupeKey).digest("hex").slice(0, 16);
    return `${safeSession}-${safeType}-${digest}.json`;
  }
  const stamp = String(event.timestamp ?? new Date().toISOString()).replace(/[:.]/g, "-");
  return `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
}

export async function storeEvent({ cwd, event, directory = null }) {
  const root = resolve(cwd);
  const eventDirectory = directory === null ? join(root, ".agent-qa", "events") : resolve(root, directory);
  const path = join(eventDirectory, eventFileName(event));
  try {
    await associateEventWithTask(root, event, { eventFilePath: path });
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    // Storing the event still succeeds if the event file was written but task association failed.
    let eventStored = false;
    try {
      await readStorageFile(root, path, { encoding: "utf8" });
      eventStored = true;
    } catch (readError) {
      if (isStorageSafetyError(readError)) throw readError;
      eventStored = false;
    }
    if (!eventStored) throw error;
  }
  return path;
}
