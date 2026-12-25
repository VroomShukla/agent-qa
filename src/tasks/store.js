import { randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import {
  isStorageSafetyError,
  readStorageDirectory,
  readStorageFile,
  withStorageLock,
  writeFileAtomic,
  writeFileExclusive,
} from "../storage/safe-storage.js";

export const TASK_SCHEMA_VERSION = 1;

export const TASK_STATUS = Object.freeze({
  ACTIVE: "active",
  WAITING: "waiting",
  SESSION_ENDED: "session-ended",
});

const ASSOCIATED_EVENT_TYPES = new Set(["agent.turn-end", "session.end"]);

export function tasksDirectory(cwd) {
  return join(cwd, ".agent-qa", "tasks");
}

export function isValidTaskId(id) {
  return (
    typeof id === "string" &&
    /^[A-Za-z0-9._-]+$/.test(id) &&
    !id.includes("..") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
  );
}

export async function withTaskLock(cwd, action, options = {}) {
  return withStorageLock(cwd, action, options);
}

async function loadTaskEntries(cwd) {
  const directory = tasksDirectory(cwd);
  let files;
  try {
    files = await readStorageDirectory(cwd, directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const entries = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith(".")) continue;
    try {
      const task = JSON.parse(
        await readStorageFile(cwd, join(directory, file), { encoding: "utf8" }),
      );
      if (
        task &&
        typeof task === "object" &&
        isValidTaskId(task.id) &&
        file === `${task.id}.json`
      ) {
        entries.push({ file, task });
      }
    } catch (error) {
      if (isStorageSafetyError(error)) throw error;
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
  if (!isValidTaskId(task?.id)) {
    const error = new Error(`Invalid task ID: ${String(task?.id)}`);
    error.code = "INVALID_TASK_ID";
    throw error;
  }
  const root = resolve(cwd);
  const directory = tasksDirectory(root);
  const path = join(directory, `${task.id}.json`);
  await writeFileAtomic(root, path, `${JSON.stringify(task, null, 2)}\n`, {
    boundaryPath: directory,
  });
  return path;
}

export async function readTask(cwd, id) {
  if (!isValidTaskId(id)) return null;
  try {
    const task = JSON.parse(
      await readStorageFile(cwd, join(tasksDirectory(cwd), `${id}.json`), {
        encoding: "utf8",
      }),
    );
    return task && typeof task === "object" && task.id === id ? task : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (isStorageSafetyError(error)) throw error;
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
      if (!dedupeKey && task.status !== TASK_STATUS.SESSION_ENDED && lastPrompt?.text === prompt) {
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

    if (!sessionId && !dedupeKey) {
      const duplicateOriginal = tasks
        .filter(
          (candidate) =>
            candidate.agent === agent &&
            (candidate.sessionId === null || candidate.sessionId === undefined) &&
            candidate.status !== TASK_STATUS.SESSION_ENDED,
        )
        .filter((candidate) => {
          const followUps = Array.isArray(candidate.followUps) ? candidate.followUps : [];
          const latest = followUps.at(-1) ?? candidate.originalPrompt;
          return latest?.text === prompt;
        })
        .sort((left, right) =>
          String(right.updatedAt ?? right.createdAt ?? "").localeCompare(
            String(left.updatedAt ?? left.createdAt ?? ""),
          ),
        )[0];
      if (duplicateOriginal) {
        return { task: duplicateOriginal, added: false, duplicate: true, original: false };
      }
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

async function linkEventToTask(cwd, task, event, eventFile) {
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
  if (!changed) return false;
  task.events = events;
  task.status = event.type === "session.end" ? TASK_STATUS.SESSION_ENDED : TASK_STATUS.WAITING;
  task.updatedAt = timestamp;
  await saveTask(cwd, task);
  return true;
}

export async function associateEventWithTask(cwd, event, options = {}) {
  const eventFilePath = typeof options.eventFilePath === "string" ? options.eventFilePath : null;
  if (!event || typeof event !== "object") return null;
  const canAssociate =
    ASSOCIATED_EVENT_TYPES.has(event.type) && Boolean(event.agent) && Boolean(event.sessionId);
  if (!canAssociate && !eventFilePath) return null;

  return withTaskLock(cwd, async () => {
    let entries = [];
    if (canAssociate) entries = await loadTaskEntries(cwd);
    let task = null;
    if (canAssociate) {
      const tasks = entries.map(({ task: entry }) => entry);
      task = findTaskForSession(tasks, event.agent, event.sessionId);
    }
    if (task) event.taskId = task.id;

    if (eventFilePath) {
      const eventFile = basename(eventFilePath);
      let storedEvent = event;
      let eventAlreadyStored = false;
      try {
        await writeFileExclusive(cwd, eventFilePath, `${JSON.stringify(event, null, 2)}\n`);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        eventAlreadyStored = true;
        try {
          storedEvent = JSON.parse(
            await readStorageFile(cwd, eventFilePath, { encoding: "utf8" }),
          );
        } catch (error) {
          if (isStorageSafetyError(error)) throw error;
          return task?.id ?? null;
        }
        if (!storedEvent || typeof storedEvent !== "object" || Array.isArray(storedEvent)) {
          return task?.id ?? null;
        }
        if (!task && typeof storedEvent.taskId === "string" && isValidTaskId(storedEvent.taskId)) {
          if (entries.length === 0) entries = await loadTaskEntries(cwd);
          task = entries.map(({ task: entry }) => entry).find((entry) => entry.id === storedEvent.taskId) ?? null;
        }
        if (
          !task &&
          ASSOCIATED_EVENT_TYPES.has(storedEvent.type) &&
          Boolean(storedEvent.agent) &&
          Boolean(storedEvent.sessionId)
        ) {
          if (entries.length === 0) entries = await loadTaskEntries(cwd);
          task = findTaskForSession(
            entries.map(({ task: entry }) => entry),
            storedEvent.agent,
            storedEvent.sessionId,
          );
        }
      }
      if (!task) return null;
      if (storedEvent.taskId !== task.id) {
        storedEvent = { ...storedEvent, taskId: task.id };
        if (eventAlreadyStored) {
          await writeFileAtomic(cwd, eventFilePath, `${JSON.stringify(storedEvent, null, 2)}\n`);
        }
      }
      await linkEventToTask(cwd, task, storedEvent, eventFile);
      return task.id;
    }

    if (!task) return null;
    const events = Array.isArray(task.events) ? task.events : [];
    const timestamp = typeof event.timestamp === "string" ? event.timestamp : new Date().toISOString();
    const hookEvent =
      event.details && typeof event.details === "object" && typeof event.details.hookEvent === "string"
        ? event.details.hookEvent
        : null;
    events.push({ type: event.type, timestamp, hookEvent });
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
    files = await readStorageDirectory(cwd, eventsDirectory);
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
    const tasksById = new Map(tasks.map((task) => [task.id, task]));

    for (const file of [...files].sort()) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      const path = join(eventsDirectory, file);
      let event;
      try {
        event = JSON.parse(await readStorageFile(cwd, path, { encoding: "utf8" }));
      } catch (error) {
        if (isStorageSafetyError(error)) throw error;
        continue;
      }
      if (!event || typeof event !== "object" || Array.isArray(event)) continue;
      if (!ASSOCIATED_EVENT_TYPES.has(event.type)) continue;
      let task = null;
      if (typeof event.taskId === "string" && isValidTaskId(event.taskId)) {
        task = tasksById.get(event.taskId) ?? null;
      }
      if (!task) task = findTaskForSession(tasks, event.agent, event.sessionId);
      if (!task) continue;

      let storedEvent = event;
      if (storedEvent.taskId !== task.id) {
        storedEvent = { ...storedEvent, taskId: task.id };
        await writeFileAtomic(cwd, path, `${JSON.stringify(storedEvent, null, 2)}\n`);
      }
      await linkEventToTask(cwd, task, storedEvent, file);
    }
  });
}
