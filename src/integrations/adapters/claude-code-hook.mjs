#!/usr/bin/env node
// Hook script installed by the Agent QA Claude Code integration.
// It receives a Claude Code hook payload on stdin and writes a minimal event.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_ID = "claude-code";

function projectDirectory(input) {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  if (typeof input?.cwd === "string" && input.cwd) return input.cwd;
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

function eventType(hookEventName) {
  if (hookEventName === "Stop") return "agent.turn-end";
  if (hookEventName === "SessionEnd") return "session.end";
  return `claude.${String(hookEventName ?? "event").toLowerCase()}`;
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

  const cwd = projectDirectory(input);
  const hookEvent = typeof input.hook_event_name === "string" ? input.hook_event_name : null;
  const event = {
    schemaVersion: 1,
    type: eventType(hookEvent),
    agent: AGENT_ID,
    sessionId: typeof input.session_id === "string" ? input.session_id : null,
    cwd,
    timestamp: new Date().toISOString(),
    details: { hookEvent },
  };

  const eventsDir = join(cwd, ".agent-qa", "events");
  await mkdir(eventsDir, { recursive: true });
  const safeType = event.type.replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40);
  const stamp = event.timestamp.replace(/[:.]/g, "-");
  const name = `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
  await writeFile(join(eventsDir, name), `${JSON.stringify(event, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

main().catch(() => {
  // Never block Claude Code if the hook fails.
  process.exitCode = 0;
});
