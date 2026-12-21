#!/usr/bin/env node
// Hook script installed by the Agent QA Google Antigravity integration.
// It receives an Antigravity hook payload on stdin and writes a minimal event.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_ID = "google-antigravity";

function projectDirectory() {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

function eventType(hookEventName) {
  if (hookEventName === "Stop") return "agent.turn-end";
  return `antigravity.${String(hookEventName ?? "event").toLowerCase()}`;
}

function allowStop() {
  process.stdout.write('{"decision":"allow"}\n');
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
  const hookEvent =
    typeof input.hookEventName === "string"
      ? input.hookEventName
      : typeof input.hook_event_name === "string"
        ? input.hook_event_name
        : null;
  const sessionId =
    typeof input.conversationId === "string"
      ? input.conversationId
      : typeof input.conversation_id === "string"
        ? input.conversation_id
        : null;
  const workspacePath = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.find((path) => typeof path === "string")
    : null;
  const event = {
    schemaVersion: 1,
    type: eventType(hookEvent),
    agent: AGENT_ID,
    sessionId,
    cwd: typeof input.cwd === "string" && input.cwd ? input.cwd : workspacePath || projectRoot,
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
  allowStop();
}

main().catch(() => {
  // Never block Antigravity if the hook fails. Fail open with a valid stop decision.
  allowStop();
  process.exitCode = 0;
});
