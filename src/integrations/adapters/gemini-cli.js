import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { createAdapter } from "../adapter.js";
import { createEvent, storeEvent } from "../events.js";

const HOOK_SCRIPT_NAME = "agent-qa-gemini-cli.mjs";
const HOOK_NAME = "agent-qa-gemini-cli";
const HOOK_EVENTS = ["BeforeAgent", "AfterAgent", "SessionEnd"];
const HOOK_COMMAND = `node ".gemini/hooks/${HOOK_SCRIPT_NAME}"`;
const HOOK_TIMEOUT_MS = 10000;
const ACTIVATION = "automatic after first-run hook warning";
const TRUST_NOTE =
  "Gemini CLI warns when it sees a new project hook, then runs it. Review the hook command before trusting it.";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function settingsPathFor(cwd) {
  return join(cwd, ".gemini", "settings.json");
}

function scriptPathFor(cwd) {
  return join(cwd, ".gemini", "hooks", HOOK_SCRIPT_NAME);
}

function isAgentQaHandler(handler) {
  return (
    isPlainObject(handler) &&
    (handler.name === HOOK_NAME ||
      (typeof handler.command === "string" && handler.command.includes(HOOK_SCRIPT_NAME)))
  );
}

async function loadSettings(path) {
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

function newHandler() {
  return {
    name: HOOK_NAME,
    type: "command",
    command: HOOK_COMMAND,
    timeout: HOOK_TIMEOUT_MS,
    description: "Notifies Agent QA about Gemini CLI prompt, turn, and session events.",
  };
}

async function install({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings } = await loadSettings(settingsPath);
  const hooks = readHooks(settings, settingsPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHooks(hooks[eventName], settingsPath, eventName);
    hooks[eventName] = [...existing, { hooks: [newHandler()] }];
  }

  const template = await readFile(new URL("./gemini-cli-hook.mjs", import.meta.url), "utf8");
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, template, "utf8");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify({ ...settings, hooks }, null, 2)}\n`, "utf8");

  return { installed: true, settingsPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadSettings(settingsPath);

  if (exists) {
    const hooks = readHooks(settings, settingsPath);
    let changed = false;

    for (const eventName of HOOK_EVENTS) {
      if (hooks[eventName] === undefined) continue;
      const before = hooks[eventName];
      const after = stripAgentQaHooks(before, settingsPath, eventName);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changed = true;
      if (after.length === 0) delete hooks[eventName];
      else hooks[eventName] = after;
    }

    if (changed) {
      if (Object.keys(hooks).length === 0) delete settings.hooks;
      else settings.hooks = hooks;
      await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    }
  }

  await rm(scriptPath, { force: true });
  return { removed: true, settingsPath, scriptPath };
}

async function selfTest(scriptPath) {
  const tempDir = await mkdtemp(join(os.tmpdir(), "agent-qa-gemini-hook-"));
  try {
    const tempHookDir = join(tempDir, ".gemini", "hooks");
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
    return event.agent === "gemini-cli" && event.type === "session.end";
  } catch {
    return false;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function status({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  let scriptExists = true;
  try {
    await access(scriptPath);
  } catch {
    scriptExists = false;
  }

  let settings;
  try {
    ({ settings } = await loadSettings(settingsPath));
  } catch (error) {
    return {
      id: "gemini-cli",
      name: "Gemini CLI",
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
  const disabled = settings.hooksConfig?.enabled === false;

  let state = "not-installed";
  let message = "Gemini CLI integration is not installed. Run 'agent-qa integrations install' to install it.";
  if (installed && disabled) {
    state = "disabled";
    message = 'Gemini CLI hooks are disabled in .gemini/settings.json ("hooksConfig.enabled" is false).';
  } else if (installed && working) {
    state = "installed";
    message = `Gemini CLI hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed) {
    state = "not-working";
    message = "Gemini CLI hooks are registered but the hook script self-test failed. Run 'agent-qa integrations install' to repair it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The Gemini CLI integration is incomplete. Run 'agent-qa integrations install' to repair it.";
  }

  return {
    id: "gemini-cli",
    name: "Gemini CLI",
    implemented: true,
    installed,
    working,
    activation: ACTIVATION,
    state,
    message,
    settingsPath,
    scriptPath,
    events: HOOK_EVENTS,
  };
}

async function sendEvent({ type, sessionId = null, cwd = process.cwd(), details = {} }) {
  const event = createEvent({ type, agent: "gemini-cli", sessionId, cwd, details });
  const path = await storeEvent({ cwd, event });
  return { event, path };
}

export const geminiCliAdapter = createAdapter({
  id: "gemini-cli",
  name: "Gemini CLI",
  aliases: ["gemini", "geminicli"],
  description: "Connects Gemini CLI through project-level BeforeAgent, AfterAgent, and SessionEnd hooks.",
  implemented: true,
  status,
  install,
  remove,
  sendEvent,
});

export default geminiCliAdapter;
