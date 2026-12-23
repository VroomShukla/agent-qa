#!/usr/bin/env node
// Hook script installed by Agent QA.
// This file is a shared runtime template. Each adapter injects its agent mapping.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_CONFIG = /* __AGENT_QA_AGENT_CONFIG__ */ null;
const AGENT_QA_RUNTIME_VERSION = /* __AGENT_QA_RUNTIME_VERSION__ */ 0;
let currentHookEvent = null;

function projectDirectory() {
  return resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

function firstString(input, fields) {
  if (!Array.isArray(fields)) return null;
  for (const field of fields) {
    const value = input?.[field];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function firstStringOrArray(input, fields) {
  if (!Array.isArray(fields)) return null;
  for (const field of fields) {
    const value = input?.[field];
    if (typeof value === "string" && value.trim()) return value;
    if (Array.isArray(value)) {
      const found = value.find((item) => typeof item === "string" && item.trim());
      if (found) return found;
    }
  }
  return null;
}

function eventCwd(input, projectRoot) {
  if (AGENT_CONFIG.envProjectDir) {
    const value = process.env[AGENT_CONFIG.envProjectDir];
    if (typeof value === "string" && value.trim()) return value;
  }
  return (
    firstString(input, AGENT_CONFIG.cwdFields) ||
    firstStringOrArray(input, AGENT_CONFIG.workspaceRootFields) ||
    projectRoot
  );
}

function eventType(hookEventName) {
  if (hookEventName === AGENT_CONFIG.turnEndEvent) return "agent.turn-end";
  if (AGENT_CONFIG.sessionEndEvent && hookEventName === AGENT_CONFIG.sessionEndEvent) {
    return "session.end";
  }
  return `${AGENT_CONFIG.eventPrefix}.${String(hookEventName ?? "event").toLowerCase()}`;
}

function writeOutput(hookEvent) {
  if (AGENT_CONFIG.output === "cursor") {
    if (hookEvent === AGENT_CONFIG.promptEvent) process.stdout.write('{"continue":true}\n');
    else process.stdout.write("{}\n");
  } else if (AGENT_CONFIG.output === "antigravity") {
    if (hookEvent === AGENT_CONFIG.turnEndEvent) process.stdout.write('{"decision":"allow"}\n');
    else process.stdout.write("{}\n");
  } else if (AGENT_CONFIG.output === "gemini") {
    process.stdout.write("{}\n");
  }
}

function writeFailureOutput() {
  if (AGENT_CONFIG.output === "cursor") {
    process.stdout.write('{"continue":true}\n');
  } else if (AGENT_CONFIG.output === "antigravity") {
    if (currentHookEvent === AGENT_CONFIG.turnEndEvent) process.stdout.write('{"decision":"allow"}\n');
    else process.stdout.write("{}\n");
  } else if (AGENT_CONFIG.output === "gemini") {
    process.stdout.write("{}\n");
  }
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
      .filter((task) => task.agent === AGENT_CONFIG.id && task.sessionId === sessionId)
      .sort((left, right) => String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")))[0] ?? null
  );
}

async function capturePrompt({ projectRoot, config, sessionId, prompt, promptId = null, turnId = null, timestamp }) {
  if (config?.promptCapture?.enabled !== true) return;
  if (!sessionId || typeof prompt !== "string" || !prompt.trim()) return;
  const dedupeKey = promptId
    ? `prompt:${sessionId}:${promptId}`
    : turnId
      ? `turn:${sessionId}:${turnId}`
      : null;

  await withTaskLock(projectRoot, async () => {
    const task = findTask(await loadTasks(projectRoot), sessionId);
    if (task) {
      const followUps = Array.isArray(task.followUps) ? task.followUps : [];
      const dedupeKeys = Array.isArray(task.dedupeKeys) ? task.dedupeKeys : [];
      if (dedupeKey && dedupeKeys.includes(dedupeKey)) return;
      const lastPrompt = followUps.at(-1) ?? task.originalPrompt;
      // Agents without prompt or turn IDs can repeat the same last input.
      // Suppress that repeat until the session ends.
      if (!dedupeKey && lastPrompt?.text === prompt && task.status !== "session-ended") return;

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
      agent: AGENT_CONFIG.id,
      agentName: AGENT_CONFIG.name,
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
  const hookEvent = firstString(input, AGENT_CONFIG.eventNameFields);
  currentHookEvent = hookEvent;
  const sessionId = firstString(input, AGENT_CONFIG.sessionIdFields);
  const timestamp = new Date().toISOString();

  if (hookEvent && hookEvent === AGENT_CONFIG.promptEvent) {
    try {
      await capturePrompt({
        projectRoot,
        config: await readProjectConfig(projectRoot),
        sessionId,
        prompt: firstString(input, AGENT_CONFIG.promptFields),
        promptId: firstString(input, AGENT_CONFIG.promptIdFields),
        turnId: firstString(input, AGENT_CONFIG.turnIdFields),
        timestamp,
      });
    } catch {}
    writeOutput(hookEvent);
    return;
  }

  if (!hookEvent) {
    writeOutput(hookEvent);
    return;
  }

  if (
    AGENT_CONFIG.turnEndRequiresFullyIdle &&
    hookEvent === AGENT_CONFIG.turnEndEvent &&
    input.fullyIdle !== true
  ) {
    writeOutput(hookEvent);
    return;
  }

  const event = {
    schemaVersion: 1,
    type: eventType(hookEvent),
    agent: AGENT_CONFIG.id,
    sessionId,
    cwd: eventCwd(input, projectRoot),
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
  void AGENT_QA_RUNTIME_VERSION;
}

main().catch(() => {
  writeFailureOutput();
  process.exitCode = 0;
});
