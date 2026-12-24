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

const HOOK_SCRIPT_NAME = "agent-qa-gemini-cli.mjs";
const HOOK_SCRIPT_RELATIVE_PATH = `.gemini/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_NAME = "agent-qa-gemini-cli";
const HOOK_EVENTS = ["BeforeAgent", "AfterAgent", "SessionEnd"];
const HOOK_COMMAND = `node ".gemini/hooks/${HOOK_SCRIPT_NAME}"`;
const HOOK_TIMEOUT_MS = 10000;
const ACTIVATION = "automatic after first-run hook warning";
const TRUST_NOTE =
  "Gemini CLI warns when it sees a new project hook, then runs it. Review the hook command before trusting it.";
const HOOK_SPEC = Object.freeze({
  id: "gemini-cli",
  name: "Gemini CLI",
  eventPrefix: "gemini",
  promptEvent: "BeforeAgent",
  turnEndEvent: "AfterAgent",
  sessionEndEvent: "SessionEnd",
  eventNameFields: ["hook_event_name"],
  sessionIdFields: ["session_id"],
  promptFields: ["prompt"],
  promptIdFields: [],
  turnIdFields: [],
  cwdFields: ["cwd"],
  workspaceRootFields: [],
  envProjectDir: null,
  output: "gemini",
  turnEndRequiresFullyIdle: false,
});
const CAPABILITIES = Object.freeze({
  promptCapture: true,
  turnEnd: true,
  sessionEnd: true,
  promptId: false,
  turnId: false,
  captureTiming: "prompt-submit",
});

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

async function loadSettings(cwd, path) {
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

function newHandler() {
  return {
    name: HOOK_NAME,
    type: "command",
    command: HOOK_COMMAND,
    timeout: HOOK_TIMEOUT_MS,
    description: "Notifies Veriqo about Gemini CLI prompt, turn, and session events.",
  };
}

async function install({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings } = await loadSettings(cwd, settingsPath);
  const hooks = readHooks(settings, settingsPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHooks(hooks[eventName], settingsPath, eventName);
    hooks[eventName] = [...existing, { hooks: [newHandler()] }];
  }

  const nextSettings = { ...settings, hooks };
  await writeHookScriptIfChanged(cwd, scriptPath, HOOK_SPEC);
  await writeHookSettingsIfChanged(cwd, settingsPath, settings, nextSettings);

  return { installed: true, settingsPath, scriptPath, events: HOOK_EVENTS, activation: ACTIVATION, note: TRUST_NOTE };
}

async function remove({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings, exists } = await loadSettings(cwd, settingsPath);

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
      await writeFileAtomic(cwd, settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
  }

  await removeFileSafe(cwd, scriptPath);
  return { removed: true, settingsPath, scriptPath };
}

async function selfTest(cwd, scriptPath) {
  return runHookSelfTest({
    projectRoot: cwd,
    scriptPath,
    relativeScriptPath: HOOK_SCRIPT_RELATIVE_PATH,
    agentId: "gemini-cli",
    expectedType: "session.end",
    payload: (tempDir) => ({
      hook_event_name: "SessionEnd",
      session_id: "agent-qa-status",
      cwd: tempDir,
    }),
  });
}

async function status({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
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
    ({ settings } = await loadSettings(cwd, settingsPath));
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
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
  const current = installed ? await isRenderedHookScriptCurrent(scriptText, HOOK_SPEC) : false;
  const working = installed ? await selfTest(cwd, scriptPath) : false;
  const disabled = settings.hooksConfig?.enabled === false;

  let state = "not-installed";
  let message = "Gemini CLI integration is not installed. Run 'veriqo integrations install' to install it.";
  if (installed && disabled) {
    state = "disabled";
    message = 'Gemini CLI hooks are disabled in .gemini/settings.json ("hooksConfig.enabled" is false).';
  } else if (installed && working && current) {
    state = "installed";
    message = `Gemini CLI hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed && !working) {
    state = "not-working";
    message = "Gemini CLI hooks are registered but the hook script self-test failed. Run 'veriqo integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Gemini CLI hooks are registered but the hook script is older than the bundled Veriqo runtime. Run 'veriqo integrations install' to update it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The Gemini CLI integration is incomplete. Run 'veriqo integrations install' to repair it.";
  }

  return {
    id: "gemini-cli",
    name: "Gemini CLI",
    implemented: true,
    installed,
    working,
    current,
    templateVersion: HOOK_RUNTIME_VERSION,
    scriptExists,
    activation: ACTIVATION,
    state,
    message,
    settingsPath,
    scriptPath,
    events: HOOK_EVENTS,
    capabilities: CAPABILITIES,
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
  capabilities: CAPABILITIES,
  activation: ACTIVATION,
  trustNote: TRUST_NOTE,
  status,
  install,
  remove,
  sendEvent,
});

export default geminiCliAdapter;
