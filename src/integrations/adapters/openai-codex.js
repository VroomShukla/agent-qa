import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { createAdapter } from "../adapter.js";
import { createEvent, storeEvent } from "../events.js";

const HOOK_SCRIPT_NAME = "agent-qa-codex.mjs";
const HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionEnd"];
const HOOK_COMMAND = `node ".codex/hooks/${HOOK_SCRIPT_NAME}"`;
const ACTIVATION = "automatic after trust";
const TRUST_NOTE =
  "Codex loads project hooks only when the project is trusted. Open /hooks in Codex and trust the Agent QA hooks.";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hooksPathFor(cwd) {
  return join(cwd, ".codex", "hooks.json");
}

function scriptPathFor(cwd) {
  return join(cwd, ".codex", "hooks", HOOK_SCRIPT_NAME);
}

function isAgentQaHandler(handler) {
  return isPlainObject(handler) && typeof handler.command === "string" && handler.command.includes(HOOK_SCRIPT_NAME);
}

async function loadHooksFile(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { settings: {}, exists: false };
    throw error;
  }

  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error.message}`);
  }
  if (!isPlainObject(settings)) {
    throw new Error(`Could not read ${path}: it must contain a JSON object.`);
  }
  return { settings, exists: true };
}

function readHooks(settings, path) {
  if (settings.hooks === undefined) return {};
  if (!isPlainObject(settings.hooks)) {
    throw new Error(`Could not update ${path}: "hooks" must be a JSON object.`);
  }
  return { ...settings.hooks };
}

function stripAgentQaHooks(groups, path, eventName) {
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) {
    throw new Error(`Could not update ${path}: "hooks.${eventName}" must be an array.`);
  }

  const kept = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group);
      continue;
    }
    const hooks = group.hooks.filter((handler) => !isAgentQaHandler(handler));
    if (hooks.length === group.hooks.length) {
      kept.push(group);
    } else if (hooks.length > 0) {
      kept.push({ ...group, hooks });
    }
  }
  return kept;
}

function hasAgentQaHandler(groups) {
  return (
    Array.isArray(groups) &&
    groups.some(
      (group) => isPlainObject(group) && Array.isArray(group.hooks) && group.hooks.some(isAgentQaHandler),
    )
  );
}

function newHandler(eventName) {
  const handler = { type: "command", command: HOOK_COMMAND };
  if (eventName === "SessionEnd") handler.timeout = 3;
  if (eventName === "UserPromptSubmit") handler.timeout = 10;
  return handler;
}

async function install({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings } = await loadHooksFile(hooksPath);
  const hooks = readHooks(settings, hooksPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHooks(hooks[eventName], hooksPath, eventName);
    hooks[eventName] = [...existing, { hooks: [newHandler(eventName)] }];
  }

  const template = await readFile(new URL("./openai-codex-hook.mjs", import.meta.url), "utf8");
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, template, "utf8");
  await mkdir(dirname(hooksPath), { recursive: true });
  await writeFile(hooksPath, `${JSON.stringify({ ...settings, hooks }, null, 2)}\n`, "utf8");

  return { installed: true, hooksPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadHooksFile(hooksPath);

  if (exists) {
    const hooks = readHooks(settings, hooksPath);
    let changed = false;

    for (const eventName of HOOK_EVENTS) {
      if (hooks[eventName] === undefined) continue;
      const before = hooks[eventName];
      const after = stripAgentQaHooks(before, hooksPath, eventName);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changed = true;
      if (after.length === 0) delete hooks[eventName];
      else hooks[eventName] = after;
    }

    if (changed) {
      if (Object.keys(hooks).length === 0) delete settings.hooks;
      else settings.hooks = hooks;
      await writeFile(hooksPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    }
  }

  await rm(scriptPath, { force: true });
  return { removed: true, hooksPath, scriptPath };
}

async function selfTest(scriptPath) {
  const tempDir = await mkdtemp(join(os.tmpdir(), "agent-qa-codex-hook-"));
  try {
    const tempHookDir = join(tempDir, ".codex", "hooks");
    await mkdir(tempHookDir, { recursive: true });
    const tempScript = join(tempHookDir, HOOK_SCRIPT_NAME);
    await writeFile(tempScript, await readFile(scriptPath, "utf8"), "utf8");

    const result = spawnSync(process.execPath, [tempScript], {
      cwd: tempDir,
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "agent-qa-status", cwd: tempDir }),
      timeout: 10000,
    });
    if (result.status !== 0) return false;

    const eventsDir = join(tempDir, ".agent-qa", "events");
    let files;
    try {
      files = await readdir(eventsDir);
    } catch {
      return false;
    }
    if (files.length !== 1) return false;

    const event = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
    return event.agent === "openai-codex" && event.type === "session.end";
  } catch {
    return false;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function status({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  let scriptExists = true;
  try {
    await access(scriptPath);
  } catch {
    scriptExists = false;
  }

  let settings;
  try {
    ({ settings } = await loadHooksFile(hooksPath));
  } catch (error) {
    return {
      id: "openai-codex",
      name: "OpenAI Codex",
      implemented: true,
      installed: false,
      working: false,
      activation: ACTIVATION,
      state: "invalid-settings",
      message: error.message,
    };
  }

  const hooks = isPlainObject(settings.hooks) ? settings.hooks : {};
  const configuredEvents = HOOK_EVENTS.filter((eventName) => hasAgentQaHandler(hooks[eventName]));
  const configured = configuredEvents.length === HOOK_EVENTS.length;
  const installed = configured && scriptExists;
  const working = installed ? await selfTest(scriptPath) : false;

  let state = "not-installed";
  let message = "OpenAI Codex integration is not installed. Run 'agent-qa integrations install' to install it.";
  if (installed && working) {
    state = "installed";
    message = `Codex hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed) {
    state = "not-working";
    message = "Codex hooks are registered but the hook script self-test failed. Run 'agent-qa integrations install' to repair it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The OpenAI Codex integration is incomplete. Run 'agent-qa integrations install' to repair it.";
  }

  return {
    id: "openai-codex",
    name: "OpenAI Codex",
    implemented: true,
    installed,
    working,
    activation: ACTIVATION,
    state,
    message,
    hooksPath,
    scriptPath,
    events: HOOK_EVENTS,
  };
}

async function sendEvent({ type, sessionId = null, cwd = process.cwd(), details = {} }) {
  const event = createEvent({ type, agent: "openai-codex", sessionId, cwd, details });
  const path = await storeEvent({ cwd, event });
  return { event, path };
}

export const openaiCodexAdapter = createAdapter({
  id: "openai-codex",
  name: "OpenAI Codex",
  aliases: ["codex", "openaicodex"],
  description: "Connects OpenAI Codex through project-level UserPromptSubmit, Stop, and SessionEnd hooks.",
  implemented: true,
  status,
  install,
  remove,
  sendEvent,
});

export default openaiCodexAdapter;
