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

const HOOK_KEY = "agent-qa";
const HOOK_SCRIPT_NAME = "agent-qa-antigravity.mjs";
const HOOK_SCRIPT_RELATIVE_PATH = `.agents/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_EVENTS = ["PreInvocation", "Stop"];
const HOOK_COMMAND = `node .agents/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_TIMEOUT_SECONDS = 10;
const ACTIVATION = "automatic after workspace trust";
const TRUST_NOTE =
  "Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project.";
const HOOK_SPEC = Object.freeze({
  id: "google-antigravity",
  name: "Google Antigravity",
  eventPrefix: "antigravity",
  promptEvent: "PreInvocation",
  turnEndEvent: "Stop",
  sessionEndEvent: null,
  eventNameFields: ["hookEventName", "hook_event_name"],
  sessionIdFields: ["conversationId", "conversation_id"],
  promptFields: ["lastUserInput", "last_user_input"],
  promptIdFields: [],
  turnIdFields: [],
  cwdFields: ["cwd"],
  workspaceRootFields: ["workspacePaths"],
  envProjectDir: null,
  output: "antigravity",
  turnEndRequiresFullyIdle: true,
});
const CAPABILITIES = Object.freeze({
  promptCapture: true,
  turnEnd: true,
  sessionEnd: false,
  promptId: false,
  turnId: false,
  captureTiming: "model-invocation",
});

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
  const { settings } = await loadHooksFile(cwd, hooksPath);
  const entry = readAgentQaEntry(settings, hooksPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHandlers(entry[eventName], hooksPath, eventName);
    entry[eventName] = [...existing, newHandler()];
  }

  const nextSettings = { ...settings, [HOOK_KEY]: entry };
  await writeHookScriptIfChanged(cwd, scriptPath, HOOK_SPEC);
  await writeHookSettingsIfChanged(cwd, hooksPath, settings, nextSettings);

  return { installed: true, hooksPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const hooksPath = hooksPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadHooksFile(cwd, hooksPath);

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
    agentId: "google-antigravity",
    expectedType: "agent.turn-end",
    payload: (tempDir) => ({
      hookEventName: "Stop",
      conversationId: "agent-qa-status",
      cwd: tempDir,
      workspacePaths: [tempDir],
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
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
  const current = installed ? await isRenderedHookScriptCurrent(scriptText, HOOK_SPEC) : false;
  const working = installed ? await selfTest(cwd, scriptPath) : false;

  let state = "not-installed";
  let message = "Google Antigravity integration is not installed. Run 'veriqo integrations install' to install it.";
  if (installed && working && current) {
    state = "installed";
    message = `Antigravity hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed && !working) {
    state = "not-working";
    message = "Antigravity hooks are registered but the hook script self-test failed. Run 'veriqo integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Antigravity hooks are registered but the hook script is older than the bundled Veriqo runtime. Run 'veriqo integrations install' to update it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The Google Antigravity integration is incomplete. Run 'veriqo integrations install' to repair it.";
  }

  return {
    id: "google-antigravity",
    name: "Google Antigravity",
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
  capabilities: CAPABILITIES,
  activation: ACTIVATION,
  trustNote: TRUST_NOTE,
  status,
  install,
  remove,
  sendEvent,
});

export default googleAntigravityAdapter;
