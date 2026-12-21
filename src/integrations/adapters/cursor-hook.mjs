#!/usr/bin/env node
// Hook script installed by the Agent QA Cursor integration.
// It receives a Cursor hook payload on stdin and writes a minimal event.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_ID = "cursor";

function projectDirectory() {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

function eventType(hookEventName) {
  if (hookEventName === "stop") return "agent.turn-end";
  if (hookEventName === "sessionEnd") return "session.end";
  return `cursor.${String(hookEventName ?? "event").toLowerCase()}`;
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk.toString());

  let input = {};
  try {
    const parsed = JSON.parse(chunks.join(""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
  } catch {
    input = {};
  }

  const projectRoot = projectDirectory();
  const hookEvent = typeof input.hook_event_name === "string" ? input.hook_event_name : null;
  const workspaceRoot = Array.isArray(input.workspace_roots)
    ? input.workspace_roots.find((root) => typeof root === "string")
    : null;
  const sessionId =
    typeof input.conversation_id === "string"
      ? input.conversation_id
      : typeof input.session_id === "string"
        ? input.session_id
        : null;

  const event = {
    schemaVersion: 1,
    type: eventType(hookEvent),
    agent: AGENT_ID,
    sessionId,
    cwd: workspaceRoot || projectRoot,
    timestamp: new Date().toISOString(),
    details: { hookEvent },
  };

  const eventsDir = join(projectRoot, ".agent-qa", "events");
  await mkdir(eventsDir, { recursive: true });
  const safeType = event.type.replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40);
  const stamp = event.timestamp.replace(/[:.]/g, "-");
  const name = `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
  await writeFile(join(eventsDir, name), `${JSON.stringify(event, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  process.stdout.write("{}\n");
}

main().catch(() => {
  // Never block Cursor if the hook fails.
  process.stdout.write("{}\n");
  process.exitCode = 0;
});
