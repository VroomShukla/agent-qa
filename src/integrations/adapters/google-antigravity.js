import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { createAdapter } from "../adapter.js";
import { createEvent, storeEvent } from "../events.js";

const HOOK_KEY = "agent-qa";
const HOOK_SCRIPT_NAME = "agent-qa-antigravity.mjs";
const HOOK_EVENTS = ["PreInvocation", "Stop"];
const HOOK_COMMAND = `node .agents/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_TIMEOUT_SECONDS = 10;
const ACTIVATION = "automatic after workspace trust";
const TRUST_NOTE =
  "Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project.";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hooksPathFor(cwd) {
  return join(cwd, ".agents", "hooks.json");
}

function scriptPathFor(cwd) {
  return join(cwd, ".agents", "hooks", HOOK_SCRIPT_NAME);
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

function readAgentQaEntry(settings, path) {
  if (settings[HOOK_KEY] === undefined) return {};
  if (!isPlainObject(settings[HOOK_KEY])) {
    throw new Error(`Could not update ${path}: "${HOOK_KEY}" must be a JSON object.`);
  }
  return { ...settings[HOOK_KEY] };
}

function stripAgentQaHandlers(handlers, path, eventName) {
  if (handlers === undefined) return [];
  if (!Array.isArray(handlers)) {
    throw new Error(`Could not update ${path}: "${HOOK_KEY}.${eventName}" must be an array.`);
  }
  return handlers.filter((handler) => !isAgentQaHandler(handler));
}

function hasAgentQaHandler(settings, eventName) {
  const entry = settings[HOOK_KEY];
  const handlers = isPlainObject(entry) ? entry[eventName] : undefined;
  return Array.isArray(handlers) && handlers.some(isAgentQaHandler);
}

function newHandler() {
  return { type: "command", command: HOOK_COMMAND, timeout: HOOK_TIMEOUT_SECONDS };
}

async function install({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings } = await loadHooksFile(hooksPath);
  const entry = readAgentQaEntry(settings, hooksPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHandlers(entry[eventName], hooksPath, eventName);
    entry[eventName] = [...existing, newHandler()];
  }

  const template = await readFile(new URL("./google-antigravity-hook.mjs", import.meta.url), "utf8");
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, template, "utf8");
  await mkdir(dirname(hooksPath), { recursive: true });
  await writeFile(hooksPath, `${JSON.stringify({ ...settings, [HOOK_KEY]: entry }, null, 2)}\n`, "utf8");

  return { installed: true, hooksPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadHooksFile(hooksPath);

  if (exists && settings[HOOK_KEY] !== undefined) {
    const entry = readAgentQaEntry(settings, hooksPath);
    let changed = false;

    for (const eventName of HOOK_EVENTS) {
      if (entry[eventName] === undefined) continue;
      const before = entry[eventName];
      const after = stripAgentQaHandlers(before, hooksPath, eventName);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changed = true;
      if (after.length === 0) delete entry[eventName];
      else entry[eventName] = after;
    }

    if (changed) {
      if (Object.keys(entry).length === 0) delete settings[HOOK_KEY];
      else settings[HOOK_KEY] = entry;
      await writeFile(hooksPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    }
  }

  await rm(scriptPath, { force: true });
  return { removed: true, hooksPath, scriptPath };
}

async function selfTest(scriptPath) {
  const tempDir = await mkdtemp(join(os.tmpdir(), "agent-qa-antigravity-hook-"));
  try {
    const tempHookDir = join(tempDir, ".agents", "hooks");
    await mkdir(tempHookDir, { recursive: true });
    const tempScript = join(tempHookDir, HOOK_SCRIPT_NAME);
    await writeFile(tempScript, await readFile(scriptPath, "utf8"), "utf8");

    const result = spawnSync(process.execPath, [tempScript], {
      cwd: tempDir,
      encoding: "utf8",
      input: JSON.stringify({
        hookEventName: "Stop",
        conversationId: "agent-qa-status",
        cwd: tempDir,
        workspacePaths: [tempDir],
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      }),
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
    return event.agent === "google-antigravity" && event.type === "agent.turn-end";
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
      id: "google-antigravity",
      name: "Google Antigravity",
      implemented: true,
      installed: false,
      working: false,
      activation: ACTIVATION,
      state: "invalid-settings",
      message: error.message,
    };
  }

  const configuredEvents = HOOK_EVENTS.filter((eventName) => hasAgentQaHandler(settings, eventName));
  const configured = configuredEvents.length === HOOK_EVENTS.length;
  const installed = configured && scriptExists;
  const working = installed ? await selfTest(scriptPath) : false;

  let state = "not-installed";
  let message = "Google Antigravity integration is not installed. Run 'agent-qa integrations install' to install it.";
  if (installed && working) {
    state = "installed";
    message = `Antigravity hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed) {
    state = "not-working";
    message = "Antigravity hooks are registered but the hook script self-test failed. Run 'agent-qa integrations install' to repair it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The Google Antigravity integration is incomplete. Run 'agent-qa integrations install' to repair it.";
  }

  return {
    id: "google-antigravity",
    name: "Google Antigravity",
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
  const event = createEvent({ type, agent: "google-antigravity", sessionId, cwd, details });
  const path = await storeEvent({ cwd, event });
  return { event, path };
}

export const googleAntigravityAdapter = createAdapter({
  id: "google-antigravity",
  name: "Google Antigravity",
  aliases: ["antigravity", "googleantigravity"],
  description: "Connects Google Antigravity through project-level PreInvocation and Stop hooks.",
  implemented: true,
  status,
  install,
  remove,
  sendEvent,
});

export default googleAntigravityAdapter;
