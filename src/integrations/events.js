import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

export async function storeEvent({ cwd, event, directory = join(cwd, ".agent-qa", "events") }) {
  try {
    await associateEventWithTask(cwd, event);
  } catch {
    // Storing the event still succeeds if task association fails.
  }
  await mkdir(directory, { recursive: true });
  const safeType = event.type.replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40);
  const stamp = event.timestamp.replace(/[:.]/g, "-");
  const name = `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
  const path = join(directory, name);
  await writeFile(path, `${JSON.stringify(event, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  return path;
}
