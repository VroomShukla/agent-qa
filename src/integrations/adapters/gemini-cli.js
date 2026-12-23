import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createAdapter } from "../adapter.js";
import { createEvent, storeEvent } from "../events.js";
import {
  HOOK_RUNTIME_VERSION,
  isRenderedHookScriptCurrent,
  renderAgentHookScript,
  runHookSelfTest,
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

  const script = await renderAgentHookScript(HOOK_SPEC);
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, script, "utf8");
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

async function selfTest(scriptPath, scriptText = null) {
  return runHookSelfTest({
    scriptPath,
    scriptText,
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
    scriptText = await readFile(scriptPath, "utf8");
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
  const current = installed ? await isRenderedHookScriptCurrent(scriptText, HOOK_SPEC) : false;
  const working = installed ? await selfTest(scriptPath, scriptText) : false;
  const disabled = settings.hooksConfig?.enabled === false;

  let state = "not-installed";
  let message = "Gemini CLI integration is not installed. Run 'agent-qa integrations install' to install it.";
  if (installed && disabled) {
    state = "disabled";
    message = 'Gemini CLI hooks are disabled in .gemini/settings.json ("hooksConfig.enabled" is false).';
  } else if (installed && working && current) {
    state = "installed";
    message = `Gemini CLI hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed && !working) {
    state = "not-working";
    message = "Gemini CLI hooks are registered but the hook script self-test failed. Run 'agent-qa integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Gemini CLI hooks are registered but the hook script is older than the bundled Agent QA runtime. Run 'agent-qa integrations install' to update it.";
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
