import { join } from "node:path";
import {
  isStorageSafetyError,
  readProjectFileSafe,
  removeFileSafe,
  writeFileAtomic,
} from "../../storage/safe-storage.js";
import { createAdapter } from "../adapter.js";
import { createEvent, storeEvent } from "../events.js";
import {
  HOOK_RUNTIME_VERSION,
  isRenderedHookScriptCurrent,
  runHookSelfTest,
  writeHookScriptIfChanged,
  writeHookSettingsIfChanged,
} from "../hook-runtime.js";

const HOOK_SCRIPT_NAME = "agent-qa-codex.mjs";
const HOOK_SCRIPT_RELATIVE_PATH = `.codex/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionEnd"];
const HOOK_COMMAND = `node ".codex/hooks/${HOOK_SCRIPT_NAME}"`;
const ACTIVATION = "automatic after trust";
const TRUST_NOTE =
  "Codex loads project hooks only when the project is trusted. Open /hooks in Codex and trust the Veriqo hooks.";
const HOOK_SPEC = Object.freeze({
  id: "openai-codex",
  name: "OpenAI Codex",
  eventPrefix: "codex",
  promptEvent: "UserPromptSubmit",
  turnEndEvent: "Stop",
  sessionEndEvent: "SessionEnd",
  eventNameFields: ["hook_event_name"],
  sessionIdFields: ["session_id"],
  promptFields: ["prompt"],
  promptIdFields: [],
  turnIdFields: ["turn_id"],
  cwdFields: ["cwd"],
  workspaceRootFields: [],
  envProjectDir: null,
  output: "none",
  turnEndRequiresFullyIdle: false,
});
const CAPABILITIES = Object.freeze({
  promptCapture: true,
  turnEnd: true,
  sessionEnd: true,
  promptId: false,
  turnId: true,
  captureTiming: "prompt-submit",
});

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

async function loadHooksFile(cwd, path) {
  let text;
  try {
    text = await readProjectFileSafe(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return { settings: {}, exists: false };
    throw error;
  }

  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error(`Could not read ${path}: it is not valid JSON.`);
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
  const { settings } = await loadHooksFile(cwd, hooksPath);
  const hooks = readHooks(settings, hooksPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHooks(hooks[eventName], hooksPath, eventName);
    hooks[eventName] = [...existing, { hooks: [newHandler(eventName)] }];
  }

  const nextSettings = { ...settings, hooks };
  await writeHookScriptIfChanged(cwd, scriptPath, HOOK_SPEC);
  await writeHookSettingsIfChanged(cwd, hooksPath, settings, nextSettings);

  return { installed: true, hooksPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadHooksFile(cwd, hooksPath);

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
      await writeFileAtomic(cwd, hooksPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
  }

  await removeFileSafe(cwd, scriptPath);
  return { removed: true, hooksPath, scriptPath };
}

async function selfTest(cwd, scriptPath) {
  return runHookSelfTest({
    projectRoot: cwd,
    scriptPath,
    relativeScriptPath: HOOK_SCRIPT_RELATIVE_PATH,
    agentId: "openai-codex",
    expectedType: "session.end",
    payload: (tempDir) => ({
      hook_event_name: "SessionEnd",
      session_id: "agent-qa-status",
      cwd: tempDir,
    }),
  });
}

async function status({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  let scriptExists = true;
  let scriptText = null;
  try {
    scriptText = await readProjectFileSafe(cwd, scriptPath, { encoding: "utf8" });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    scriptExists = false;
  }

  let settings;
  try {
    ({ settings } = await loadHooksFile(cwd, hooksPath));
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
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
  const current = installed ? await isRenderedHookScriptCurrent(scriptText, HOOK_SPEC) : false;
  const working = installed ? await selfTest(cwd, scriptPath) : false;

  let state = "not-installed";
  let message = "OpenAI Codex integration is not installed. Run 'veriqo integrations install' to install it.";
  if (installed && working && current) {
    state = "installed";
    message = `Codex hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed && !working) {
    state = "not-working";
    message = "Codex hooks are registered but the hook script self-test failed. Run 'veriqo integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Codex hooks are registered but the hook script is older than the bundled Veriqo runtime. Run 'veriqo integrations install' to update it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The OpenAI Codex integration is incomplete. Run 'veriqo integrations install' to repair it.";
  }

  return {
    id: "openai-codex",
    name: "OpenAI Codex",
    implemented: true,
    installed,
    working,
    current,
    templateVersion: HOOK_RUNTIME_VERSION,
    scriptExists,
    activation: ACTIVATION,
    state,
    message,
    hooksPath,
    scriptPath,
    events: HOOK_EVENTS,
    capabilities: CAPABILITIES,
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
  capabilities: CAPABILITIES,
  activation: ACTIVATION,
  trustNote: TRUST_NOTE,
  status,
  install,
  remove,
  sendEvent,
});

export default openaiCodexAdapter;
