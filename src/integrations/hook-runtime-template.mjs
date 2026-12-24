#!/usr/bin/env node
// Hook script installed by Veriqo.
// This file is a shared runtime template. Each adapter injects its agent mapping.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_CONFIG = /* __AGENT_QA_AGENT_CONFIG__ */ null;
const AGENT_QA_RUNTIME_VERSION = /* __AGENT_QA_RUNTIME_VERSION__ */ 0;
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
const MAX_PROMPT_CHARS = 100000;
const MAX_FIELD_CHARS = 256;
const MAX_EVENT_FIELD_CHARS = 128;
const MAX_CWD_CHARS = 4096;
let currentHookEvent = null;

/* __SAFE_STORAGE_RUNTIME__ */

function projectDirectory() {
  return resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

function boundedField(input, fields, { allowArray = false, maxLength = MAX_FIELD_CHARS } = {}) {
  if (!Array.isArray(fields)) return { ok: true, value: null };
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue;
    const value = input[field];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      if (value.length > maxLength) return { ok: false, value: null };
      if (value.trim()) return { ok: true, value };
      continue;
    }
    if (allowArray) {
      if (!Array.isArray(value)) return { ok: false, value: null };
      for (const item of value) {
        if (typeof item !== "string") return { ok: false, value: null };
        if (item.length > maxLength) return { ok: false, value: null };
      }
      const found = value.find((item) => item.trim());
      if (found) return { ok: true, value: found };
      continue;
    }
    return { ok: false, value: null };
  }
  return { ok: true, value: null };
}

function eventCwd(projectRoot, payloadCwd, workspaceRoot) {
  if (AGENT_CONFIG.envProjectDir) {
    const value = process.env[AGENT_CONFIG.envProjectDir];
    if (typeof value === "string" && value.trim() && value.length <= MAX_CWD_CHARS) return value;
  }
  return payloadCwd || workspaceRoot || projectRoot;
}

function eventType(hookEventName) {
  if (hookEventName === AGENT_CONFIG.turnEndEvent) return "agent.turn-end";
  if (AGENT_CONFIG.sessionEndEvent && hookEventName === AGENT_CONFIG.sessionEndEvent) {
    return "session.end";
  }
  return `${AGENT_CONFIG.eventPrefix}.${String(hookEventName ?? "event").toLowerCase()}`;
}

function hookEventDedupeKey({ type, sessionId, hookEvent, promptId, turnId }) {
  const prefix = `${AGENT_CONFIG.id}:${type}:${sessionId ?? ""}:${hookEvent}`;
  if (promptId) return `prompt:${prefix}:${promptId}`;
  if (turnId) return `turn:${prefix}:${turnId}`;
  return null;
}

function eventFileName(event, dedupeKey) {
  const safeType = String(event.type ?? "event").replace(/[^a-z0-9._-]/gi, "-");
  const safeSession = String(event.sessionId ?? "session")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .slice(0, 40);
  if (dedupeKey) {
    const digest = createHash("sha256").update(dedupeKey).digest("hex").slice(0, 16);
    return `${safeSession}-${safeType}-${digest}.json`;
  }
  const stamp = String(event.timestamp ?? new Date().toISOString()).replace(/[:.]/g, "-");
  return `${stamp}-${safeSession}-${safeType}-${randomUUID().slice(0, 8)}.json`;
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
    if (currentHookEvent === AGENT_CONFIG.turnEndEvent) {
      process.stdout.write('{"decision":"allow"}\n');
    } else {
      process.stdout.write("{}\n");
    }
  } else if (AGENT_CONFIG.output === "gemini") {
    process.stdout.write("{}\n");
  }
}

async function readProjectConfig(projectRoot) {
  try {
    const parsed = JSON.parse(
      await readStorageFile(projectRoot, join(projectRoot, ".agent-qa", "config.json"), {
        encoding: "utf8",
      }),
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isValidTaskId(id) {
  return (
    typeof id === "string" &&
    /^[A-Za-z0-9._-]+$/.test(id) &&
    !id.includes("..") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
  );
}

async function loadTasks(projectRoot) {
  const directory = join(projectRoot, ".agent-qa", "tasks");
  let files;
  try {
    files = await readStorageDirectory(projectRoot, directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const tasks = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const task = JSON.parse(
        await readStorageFile(projectRoot, join(directory, file), { encoding: "utf8" }),
      );
      if (
        task &&
        typeof task === "object" &&
        isValidTaskId(task.id) &&
        file === `${task.id}.json`
      ) {
        tasks.push(task);
      }
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
    }
  }
  return tasks;
}

async function saveTask(projectRoot, task) {
  if (!isValidTaskId(task?.id)) {
    const error = new Error(`Invalid task ID: ${String(task?.id)}`);
    error.code = "INVALID_TASK_ID";
    throw error;
  }
  const tasksDirectory = join(projectRoot, ".agent-qa", "tasks");
  const path = join(tasksDirectory, `${task.id}.json`);
  await writeFileAtomic(projectRoot, path, `${JSON.stringify(task, null, 2)}\n`, {
    boundaryPath: tasksDirectory,
  });
}

function findTask(tasks, sessionId) {
  if (!sessionId) return null;
  return (
    tasks
      .filter((task) => task.agent === AGENT_CONFIG.id && task.sessionId === sessionId)
      .sort((left, right) =>
        String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")),
      )[0] ?? null
  );
}

async function capturePrompt({
  projectRoot,
  config,
  sessionId,
  prompt,
  promptId = null,
  turnId = null,
  timestamp,
}) {
  if (config?.promptCapture?.enabled !== true) return;
  if (!sessionId || typeof prompt !== "string" || !prompt.trim()) return;
  const dedupeKey = promptId
    ? `prompt:${sessionId}:${promptId}`
    : turnId
      ? `turn:${sessionId}:${turnId}`
      : null;

  await withStorageLock(projectRoot, async () => {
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

async function linkEventToTask(projectRoot, task, event, eventFile) {
  const timestamp = typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString();
  const hookEvent =
    event.details && typeof event.details === "object" && typeof event.details.hookEvent === "string"
      ? event.details.hookEvent
      : null;
  const events = Array.isArray(task.events) ? task.events : [];
  let changed = false;
  let entryIndex = events.findIndex((entry) => entry && entry.eventFile === eventFile);
  if (entryIndex === -1) {
    entryIndex = events.findIndex(
      (entry) =>
        entry &&
        !entry.eventFile &&
        entry.type === event.type &&
        entry.timestamp === timestamp &&
        (entry.hookEvent ?? null) === hookEvent,
    );
    if (entryIndex >= 0) {
      events[entryIndex] = { ...events[entryIndex], eventFile };
      changed = true;
    } else {
      events.push({ type: event.type, timestamp, hookEvent, eventFile });
      changed = true;
    }
  }
  if (changed) {
    task.events = events;
    task.status = event.type === "session.end" ? "session-ended" : "waiting";
    task.updatedAt = timestamp;
    await saveTask(projectRoot, task);
  }
}

async function storeHookEvent(projectRoot, event, dedupeKey) {
  const eventsDirectory = join(projectRoot, ".agent-qa", "events");
  const fileName = eventFileName(event, dedupeKey);
  const filePath = join(eventsDirectory, fileName);
  await withStorageLock(projectRoot, async () => {
    const canAssociate =
      Boolean(event.sessionId) &&
      (event.type === "agent.turn-end" || event.type === "session.end");
    let task = canAssociate ? findTask(await loadTasks(projectRoot), event.sessionId) : null;
    if (task) event.taskId = task.id;

    let storedEvent = event;
    let eventAlreadyStored = false;
    try {
      await writeFileExclusive(projectRoot, filePath, `${JSON.stringify(event, null, 2)}\n`, {
        boundaryPath: eventsDirectory,
      });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      eventAlreadyStored = true;
      try {
        storedEvent = JSON.parse(
          await readStorageFile(projectRoot, filePath, { encoding: "utf8" }),
        );
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        return;
      }
    }

    if (!task && storedEvent?.taskId && isValidTaskId(storedEvent.taskId)) {
      task = (await loadTasks(projectRoot)).find((candidate) => candidate.id === storedEvent.taskId) ?? null;
    }
    if (!task) return;
    if (storedEvent && typeof storedEvent === "object" && storedEvent.taskId !== task.id) {
      storedEvent = { ...storedEvent, taskId: task.id };
      if (eventAlreadyStored) {
        await writeFileAtomic(projectRoot, filePath, `${JSON.stringify(storedEvent, null, 2)}\n`, {
          boundaryPath: eventsDirectory,
        });
      }
    }
    await linkEventToTask(projectRoot, task, storedEvent, fileName);
  });
}

async function readStdinBounded() {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buffer.length;
      if (total > MAX_HOOK_INPUT_BYTES) return { ok: false, oversized: true };
      chunks.push(buffer);
    }
  } catch {
    return { ok: false, oversized: false };
  }
  return { ok: true, oversized: false, text: Buffer.concat(chunks).toString("utf8") };
}

async function main() {
  const received = await readStdinBounded();
  if (!received.ok) {
    writeFailureOutput();
    return;
  }
  const raw = received.text;
  if (!raw.trim()) {
    writeFailureOutput();
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    writeFailureOutput();
    return;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    writeFailureOutput();
    return;
  }

  const eventName = boundedField(input, AGENT_CONFIG.eventNameFields, {
    maxLength: MAX_EVENT_FIELD_CHARS,
  });
  const session = boundedField(input, AGENT_CONFIG.sessionIdFields);
  const promptId = boundedField(input, AGENT_CONFIG.promptIdFields);
  const turnId = boundedField(input, AGENT_CONFIG.turnIdFields);
  const prompt = boundedField(input, AGENT_CONFIG.promptFields, {
    maxLength: MAX_PROMPT_CHARS,
  });
  const payloadCwd = boundedField(input, AGENT_CONFIG.cwdFields, { maxLength: MAX_CWD_CHARS });
  const workspaceRoot = boundedField(input, AGENT_CONFIG.workspaceRootFields, {
    allowArray: true,
    maxLength: MAX_CWD_CHARS,
  });
  if (
    !eventName.ok ||
    !session.ok ||
    !promptId.ok ||
    !turnId.ok ||
    !prompt.ok ||
    !payloadCwd.ok ||
    !workspaceRoot.ok
  ) {
    writeFailureOutput();
    return;
  }

  const projectRoot = projectDirectory();
  const hookEvent = eventName.value;
  currentHookEvent = hookEvent;
  const timestamp = new Date().toISOString();
  if (!hookEvent) {
    writeOutput(hookEvent);
    return;
  }

  if (hookEvent === AGENT_CONFIG.promptEvent) {
    try {
      await capturePrompt({
        projectRoot,
        config: await readProjectConfig(projectRoot),
        sessionId: session.value,
        prompt: prompt.value,
        promptId: promptId.value,
        turnId: turnId.value,
        timestamp,
      });
    } catch {}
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

  const type = eventType(hookEvent);
  const event = {
    schemaVersion: 1,
    type,
    agent: AGENT_CONFIG.id,
    sessionId: session.value,
    cwd: eventCwd(projectRoot, payloadCwd.value, workspaceRoot.value),
    timestamp,
    details: { hookEvent },
  };
  const dedupeKey = hookEventDedupeKey({
    type,
    sessionId: event.sessionId,
    hookEvent,
    promptId: promptId.value,
    turnId: turnId.value,
  });
  try {
    await storeHookEvent(projectRoot, event, dedupeKey);
  } catch {}
  writeOutput(hookEvent);
  void AGENT_QA_RUNTIME_VERSION;
}

main().catch(() => {
  writeFailureOutput();
  process.exitCode = 0;
});
