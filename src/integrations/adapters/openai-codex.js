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

const HOOK_SCRIPT_NAME = "agent-qa-codex.mjs";
const HOOK_SCRIPT_RELATIVE_PATH = `.codex/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionEnd"];
const HOOK_COMMAND = `node ".codex/hooks/${HOOK_SCRIPT_NAME}"`;
const ACTIVATION = "automatic after trust";
const TRUST_NOTE =
  "Codex loads project hooks only when the project is trusted. Open /hooks in Codex and trust the Agent QA hooks.";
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

  const script = await renderAgentHookScript(HOOK_SPEC);
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, script, "utf8");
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

async function selfTest(scriptPath, scriptText = null) {
  return runHookSelfTest({
    scriptPath,
    scriptText,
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
    scriptText = await readFile(scriptPath, "utf8");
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
  const current = installed ? await isRenderedHookScriptCurrent(scriptText, HOOK_SPEC) : false;
  const working = installed ? await selfTest(scriptPath, scriptText) : false;

  let state = "not-installed";
  let message = "OpenAI Codex integration is not installed. Run 'agent-qa integrations install' to install it.";
  if (installed && working && current) {
    state = "installed";
    message = `Codex hooks are registered and the hook script works. ${TRUST_NOTE}`;
  } else if (installed && !working) {
    state = "not-working";
    message = "Codex hooks are registered but the hook script self-test failed. Run 'agent-qa integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Codex hooks are registered but the hook script is older than the bundled Agent QA runtime. Run 'agent-qa integrations install' to update it.";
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
