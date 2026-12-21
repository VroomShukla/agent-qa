import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export const TASK_SCHEMA_VERSION = 1;

export const TASK_STATUS = Object.freeze({
  ACTIVE: "active",
  WAITING: "waiting",
  SESSION_ENDED: "session-ended",
});

const ASSOCIATED_EVENT_TYPES = new Set(["agent.turn-end", "session.end"]);

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function tasksDirectory(cwd) {
  return join(cwd, ".agent-qa", "tasks");
}

export function isValidTaskId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && !id.includes("..");
}

export async function withTaskLock(cwd, action) {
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
      } catch {
        // The lock disappeared between checks. Try again.
      }
      await sleep(25);
    }
  }

  if (!handle) {
    throw new Error("Timed out waiting to update task storage.");
  }

  try {
    return await action();
  } finally {
    await handle.close().catch(() => {});
    await rm(lockPath, { force: true }).catch(() => {});
  }
}

async function loadTaskEntries(cwd) {
  const directory = tasksDirectory(cwd);
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const entries = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const task = JSON.parse(await readFile(join(directory, file), "utf8"));
      if (task && typeof task === "object" && typeof task.id === "string") {
        entries.push({ file, task });
      }
    } catch {
      // Skip unreadable task files so one bad file does not break the list.
    }
  }
  return entries;
}

export async function listTasks(cwd) {
  const entries = await loadTaskEntries(cwd);
  return entries
    .map(({ task }) => task)
    .sort((left, right) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")));
}

async function saveTask(cwd, task) {
  const directory = tasksDirectory(cwd);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${task.id}.json`);
  await writeFile(path, `${JSON.stringify(task, null, 2)}\n`, "utf8");
  return path;
}

export async function readTask(cwd, id) {
  if (!isValidTaskId(id)) return null;
  try {
    const task = JSON.parse(await readFile(join(tasksDirectory(cwd), `${id}.json`), "utf8"));
    return task && typeof task === "object" ? task : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Could not read task ${id}: ${error.message}`);
  }
}

function promptEntry({ prompt, timestamp, promptId = null, turnId = null, dedupeKey = null }) {
  return {
    id: `prompt-${randomUUID()}`,
    text: prompt,
    timestamp,
    promptId: promptId ?? null,
    turnId: turnId ?? null,
    dedupeKey: dedupeKey ?? null,
  };
}

function dedupeKeyFor(sessionId, promptId, turnId) {
  if (promptId) return `prompt:${sessionId ?? "none"}:${promptId}`;
  if (turnId) return `turn:${sessionId ?? "none"}:${turnId}`;
  return null;
}

function findTaskForSession(tasks, agent, sessionId) {
  if (!sessionId) return null;
  return (
    tasks
      .filter((task) => task.agent === agent && task.sessionId === sessionId)
      .sort((left, right) => String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")))[0] ??
    null
  );
}

export async function recordPrompt(
  cwd,
  {
    agent,
    agentName = agent,
    sessionId = null,
    prompt,
    timestamp = new Date().toISOString(),
    promptId = null,
    turnId = null,
    config = null,
    source = "automatic",
  } = {},
) {
  if (typeof agent !== "string" || !agent.trim()) {
    throw new Error("Task agent must be a non-empty string.");
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Prompt must be a non-empty string.");
  }

  const dedupeKey = dedupeKeyFor(sessionId, promptId, turnId);

  return withTaskLock(cwd, async () => {
    const entries = await loadTaskEntries(cwd);
    const tasks = entries.map(({ task }) => task);
    const task = sessionId === null ? null : findTaskForSession(tasks, agent, sessionId);

    if (task) {
      const followUps = Array.isArray(task.followUps) ? task.followUps : [];
      const dedupeKeys = Array.isArray(task.dedupeKeys) ? task.dedupeKeys : [];
      if (dedupeKey && dedupeKeys.includes(dedupeKey)) {
        return { task, added: false, duplicate: true, original: false };
      }

      const lastPrompt = followUps.at(-1) ?? task.originalPrompt;
      if (!dedupeKey && task.status === TASK_STATUS.ACTIVE && lastPrompt?.text === prompt) {
        return { task, added: false, duplicate: true, original: false };
      }

      const entry = promptEntry({ prompt, timestamp, promptId, turnId, dedupeKey });
      task.followUps = [...followUps, entry];
      if (dedupeKey) task.dedupeKeys = [...new Set([...dedupeKeys, dedupeKey])];
      task.status = TASK_STATUS.ACTIVE;
      task.updatedAt = timestamp;
      await saveTask(cwd, task);
      return { task, added: true, duplicate: false, original: false };
    }

    const projectName =
      typeof config?.project?.name === "string" && config.project.name.trim()
        ? config.project.name
        : basename(resolve(cwd));
    const originalPrompt = promptEntry({ prompt, timestamp, promptId, turnId, dedupeKey });
    const newTask = {
      schemaVersion: TASK_SCHEMA_VERSION,
      id: `task-${randomUUID()}`,
      project: {
        name: projectName,
        directory: resolve(cwd),
      },
      agent,
      agentName,
      sessionId: sessionId ?? null,
      status: TASK_STATUS.ACTIVE,
      source,
      createdAt: timestamp,
      updatedAt: timestamp,
      originalPrompt,
      followUps: [],
      dedupeKeys: dedupeKey ? [dedupeKey] : [],
      events: [],
    };
    await saveTask(cwd, newTask);
    return { task: newTask, added: true, duplicate: false, original: true };
  });
}

export async function associateEventWithTask(cwd, event) {
  if (!event || typeof event !== "object") return null;
  if (!ASSOCIATED_EVENT_TYPES.has(event.type)) return null;
  if (!event.agent || !event.sessionId) return null;

  return withTaskLock(cwd, async () => {
    const entries = await loadTaskEntries(cwd);
    const tasks = entries.map(({ task }) => task);
    const task = findTaskForSession(tasks, event.agent, event.sessionId);
    if (!task) return null;

    event.taskId = task.id;
    const events = Array.isArray(task.events) ? task.events : [];
    const timestamp = typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString();
    const hookEvent =
      event.details && typeof event.details === "object" && typeof event.details.hookEvent === "string"
        ? event.details.hookEvent
        : null;
    const alreadyRecorded = events.some((item) => item.type === event.type && item.timestamp === timestamp);
    if (!alreadyRecorded) {
      events.push({ type: event.type, timestamp, hookEvent });
    }
    task.events = events;
    task.status = event.type === "session.end" ? TASK_STATUS.SESSION_ENDED : TASK_STATUS.WAITING;
    task.updatedAt = timestamp;
    await saveTask(cwd, task);
    return task.id;
  });
}

export async function associateExistingEvents(cwd) {
  const eventsDirectory = join(cwd, ".agent-qa", "events");
  let files;
  try {
    files = await readdir(eventsDirectory);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  const initialEntries = await loadTaskEntries(cwd);
  if (initialEntries.length === 0) return;

  await withTaskLock(cwd, async () => {
    const entries = await loadTaskEntries(cwd);
    if (entries.length === 0) return;
    const tasks = entries.map(({ task }) => task);
    const changed = new Set();

    for (const file of files) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      const path = join(eventsDirectory, file);
      let event;
      try {
        event = JSON.parse(await readFile(path, "utf8"));
      } catch {
        continue;
      }
      if (!event || typeof event !== "object" || event.taskId) continue;
      if (!ASSOCIATED_EVENT_TYPES.has(event.type)) continue;
      const task = findTaskForSession(tasks, event.agent, event.sessionId);
      if (!task) continue;

      event.taskId = task.id;
      await writeFile(path, `${JSON.stringify(event, null, 2)}\n`, "utf8");
      const taskEvents = Array.isArray(task.events) ? task.events : [];
      const timestamp = typeof event.timestamp === "string" ? event.timestamp : null;
      if (!taskEvents.some((item) => item.type === event.type && item.timestamp === timestamp)) {
        taskEvents.push({
          type: event.type,
          timestamp,
          hookEvent:
            event.details && typeof event.details === "object" && typeof event.details.hookEvent === "string"
              ? event.details.hookEvent
              : null,
        });
      }
      task.events = taskEvents;
      task.status = event.type === "session.end" ? TASK_STATUS.SESSION_ENDED : TASK_STATUS.WAITING;
      task.updatedAt = timestamp ?? task.updatedAt;
      changed.add(task.id);
    }

    for (const task of tasks) {
      if (changed.has(task.id)) await saveTask(cwd, task);
    }
  });
}
