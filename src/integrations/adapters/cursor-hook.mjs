#!/usr/bin/env node
// Hook script installed by the Agent QA Cursor integration.
// It captures prompts when enabled and writes minimal turn and session events.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_ID = "cursor";
const AGENT_NAME = "Cursor";
const PROMPT_EVENTS = new Set(["beforeSubmitPrompt"]);

function projectDirectory() {
  return resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

function eventType(hookEventName) {
  if (hookEventName === "stop") return "agent.turn-end";
  if (hookEventName === "sessionEnd") return "session.end";
  return `cursor.${String(hookEventName ?? "event").toLowerCase()}`;
}

function writeOutput(hookEvent) {
  if (hookEvent === "beforeSubmitPrompt") process.stdout.write('{"continue":true}\n');
  else process.stdout.write("{}\n");
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function withTaskLock(cwd, action) {
  const key = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16);
  const lockPath = join(tmpdir(), `agent-qa-task-${key}.lock`);
  let handle = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      handle = await open(lockPath, "wx");
      await handle.writeFile(String(process.pid));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > 5000) await rm(lockPath, { force: true });
      } catch {}
      await sleep(25);
    }
  }
  if (!handle) throw new Error("Timed out waiting to update task storage.");
  try {
    return await action();
  } finally {
    await handle.close().catch(() => {});
    await rm(lockPath, { force: true }).catch(() => {});
  }
}

async function readProjectConfig(projectRoot) {
  try {
    const parsed = JSON.parse(await readFile(join(projectRoot, ".agent-qa", "config.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function loadTasks(projectRoot) {
  const directory = join(projectRoot, ".agent-qa", "tasks");
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const tasks = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const task = JSON.parse(await readFile(join(directory, file), "utf8"));
      if (task && typeof task === "object" && typeof task.id === "string") tasks.push(task);
    } catch {}
  }
  return tasks;
}

async function saveTask(projectRoot, task) {
  const directory = join(projectRoot, ".agent-qa", "tasks");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${task.id}.json`), `${JSON.stringify(task, null, 2)}\n`, "utf8");
}

function findTask(tasks, sessionId) {
  if (!sessionId) return null;
  return (
    tasks
      .filter((task) => task.agent === AGENT_ID && task.sessionId === sessionId)
      .sort((left, right) => String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")))[0] ?? null
  );
}

async function capturePrompt({ projectRoot, config, sessionId, prompt, promptId = null, turnId = null, timestamp }) {
  if (config?.promptCapture?.enabled !== true) return;
  if (!sessionId || typeof prompt !== "string" || !prompt.trim()) return;
  const dedupeKey = promptId ? `prompt:${sessionId}:${promptId}` : turnId ? `turn:${sessionId}:${turnId}` : null;

  await withTaskLock(projectRoot, async () => {
    const task = findTask(await loadTasks(projectRoot), sessionId);
    if (task) {
      const followUps = Array.isArray(task.followUps) ? task.followUps : [];
      const dedupeKeys = Array.isArray(task.dedupeKeys) ? task.dedupeKeys : [];
      if (dedupeKey && dedupeKeys.includes(dedupeKey)) return;
      const lastPrompt = followUps.at(-1) ?? task.originalPrompt;
      if (!dedupeKey && task.status === "active" && lastPrompt?.text === prompt) return;

      task.followUps = [
        ...followUps,
        {
          id: `prompt-${randomUUID()}`,
          text: prompt,
          timestamp,
          promptId: promptId ?? null,
          turnId: turnId ?? null,
          dedupeKey: dedupeKey ?? null,
        },
      ];
      if (dedupeKey) task.dedupeKeys = [...new Set([...dedupeKeys, dedupeKey])];
      task.status = "active";
      task.updatedAt = timestamp;
      await saveTask(projectRoot, task);
      return;
    }

    const projectName =
      typeof config.project?.name === "string" && config.project.name.trim()
        ? config.project.name
        : basename(projectRoot);
    await saveTask(projectRoot, {
      schemaVersion: 1,
      id: `task-${randomUUID()}`,
      project: { name: projectName, directory: resolve(projectRoot) },
      agent: AGENT_ID,
      agentName: AGENT_NAME,
      sessionId,
      status: "active",
      source: "automatic",
      createdAt: timestamp,
      updatedAt: timestamp,
      originalPrompt: {
        id: `prompt-${randomUUID()}`,
        text: prompt,
        timestamp,
        promptId: promptId ?? null,
        turnId: turnId ?? null,
        dedupeKey: dedupeKey ?? null,
      },
      followUps: [],
      dedupeKeys: dedupeKey ? [dedupeKey] : [],
      events: [],
    });
  });
}

async function associateEvent(projectRoot, event) {
  if (!event.sessionId || (event.type !== "agent.turn-end" && event.type !== "session.end")) return;
  await withTaskLock(projectRoot, async () => {
    const task = findTask(await loadTasks(projectRoot), event.sessionId);
    if (!task) return;
    event.taskId = task.id;
    const events = Array.isArray(task.events) ? task.events : [];
    const hookEvent = typeof event.details?.hookEvent === "string" ? event.details.hookEvent : null;
    if (!events.some((item) => item.type === event.type && item.timestamp === event.timestamp)) {
      events.push({ type: event.type, timestamp: event.timestamp, hookEvent });
    }
    task.events = events;
    task.status = event.type === "session.end" ? "session-ended" : "waiting";
    task.updatedAt = event.timestamp;
    await saveTask(projectRoot, task);
  });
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
  const timestamp = new Date().toISOString();

  if (hookEvent && PROMPT_EVENTS.has(hookEvent)) {
    try {
      await capturePrompt({
        projectRoot,
        config: await readProjectConfig(projectRoot),
        sessionId,
        prompt: typeof input.prompt === "string" ? input.prompt : null,
        promptId: typeof input.generation_id === "string" ? input.generation_id : null,
        timestamp,
      });
    } catch {}
    writeOutput(hookEvent);
    return;
  }

  const event = {
    schemaVersion: 1,
    type: eventType(hookEvent),
    agent: AGENT_ID,
    sessionId,
    cwd: workspaceRoot || projectRoot,
    timestamp,
    details: { hookEvent },
  };
  try {
    await associateEvent(projectRoot, event);
  } catch {}
  const eventsDir = join(projectRoot, ".agent-qa", "events");
  await mkdir(eventsDir, { recursive: true });
  const safeType = event.type.replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 40);
  const stamp = event.timestamp.replace(/[:.]/g, "-");
  const name = `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
  await writeFile(join(eventsDir, name), `${JSON.stringify(event, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  writeOutput(hookEvent);
}

main().catch(() => {
  // Never block Cursor if the hook fails. Allow the prompt or action to continue.
  process.stdout.write('{"continue":true}\n');
  process.exitCode = 0;
});
