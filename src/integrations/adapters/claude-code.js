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

const HOOK_SCRIPT_NAME = "agent-qa-claude-code.mjs";
const HOOK_SCRIPT_RELATIVE_PATH = `.claude/hooks/${HOOK_SCRIPT_NAME}`;
const HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionEnd"];
const HOOK_COMMAND = `node "\${CLAUDE_PROJECT_DIR}/.claude/hooks/${HOOK_SCRIPT_NAME}"`;
const HOOK_SPEC = Object.freeze({
  id: "claude-code",
  name: "Claude Code",
  eventPrefix: "claude",
  promptEvent: "UserPromptSubmit",
  turnEndEvent: "Stop",
  sessionEndEvent: "SessionEnd",
  eventNameFields: ["hook_event_name"],
  sessionIdFields: ["session_id"],
  promptFields: ["prompt"],
  promptIdFields: ["prompt_id"],
  turnIdFields: [],
  cwdFields: ["cwd"],
  workspaceRootFields: [],
  envProjectDir: "CLAUDE_PROJECT_DIR",
  output: "none",
  turnEndRequiresFullyIdle: false,
});
const CAPABILITIES = Object.freeze({
  promptCapture: true,
  turnEnd: true,
  sessionEnd: true,
  promptId: true,
  turnId: false,
  captureTiming: "prompt-submit",
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function settingsPathFor(cwd) {
  return join(cwd, ".claude", "settings.json");
}

function scriptPathFor(cwd) {
  return join(cwd, ".claude", "hooks", HOOK_SCRIPT_NAME);
}

function isAgentQaHandler(handler) {
  return isPlainObject(handler) && typeof handler.command === "string" && handler.command.includes(HOOK_SCRIPT_NAME);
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

async function install({ cwd }) {
  const settingsPath = settingsPathFor(cwd);
  const scriptPath = scriptPathFor(cwd);
  const { settings } = await loadSettings(cwd, settingsPath);
  const hooks = readHooks(settings, settingsPath);

  for (const eventName of HOOK_EVENTS) {
    const existing = stripAgentQaHooks(hooks[eventName], settingsPath, eventName);
    hooks[eventName] = [...existing, { hooks: [{ type: "command", command: HOOK_COMMAND }] }];
  }

  const nextSettings = { ...settings, hooks };
  await writeHookScriptIfChanged(cwd, scriptPath, HOOK_SPEC);
  await writeHookSettingsIfChanged(cwd, settingsPath, settings, nextSettings);

  return { installed: true, settingsPath, scriptPath, events: HOOK_EVENTS };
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
    agentId: "claude-code",
    expectedType: "session.end",
    payload: (tempDir) => ({
      hook_event_name: "SessionEnd",
      session_id: "agent-qa-status",
      cwd: tempDir,
    }),
    env: (tempDir) => ({ CLAUDE_PROJECT_DIR: tempDir }),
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
      id: "claude-code",
      name: "Claude Code",
      implemented: true,
      installed: false,
      working: false,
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
  let message = "Claude Code integration is not installed. Run 'veriqo integrations install' to install it.";
  if (installed && working && current) {
    state = "installed";
    message = "Claude Code hooks are registered and the hook script works.";
  } else if (installed && !working) {
    state = "not-working";
    message = "Claude Code hooks are registered but the hook script self-test failed. Run 'veriqo integrations install' to repair it.";
  } else if (installed && !current) {
    state = "outdated";
    message = "Claude Code hooks are registered but the hook script is older than the bundled Veriqo runtime. Run 'veriqo integrations install' to update it.";
  } else if (configuredEvents.length > 0 || scriptExists) {
    state = "partial";
    message = "The Claude Code integration is incomplete. Run 'veriqo integrations install' to repair it.";
  }

  return {
    id: "claude-code",
    name: "Claude Code",
    implemented: true,
    installed,
    working,
    current,
    templateVersion: HOOK_RUNTIME_VERSION,
    scriptExists,
    state,
    message,
    settingsPath,
    scriptPath,
    events: HOOK_EVENTS,
    capabilities: CAPABILITIES,
  };
}

async function sendEvent({ type, sessionId = null, cwd = process.cwd(), details = {} }) {
  const event = createEvent({ type, agent: "claude-code", sessionId, cwd, details });
  const path = await storeEvent({ cwd, event });
  return { event, path };
}

export const claudeCodeAdapter = createAdapter({
  id: "claude-code",
  name: "Claude Code",
  aliases: ["claude", "claudecode"],
  description: "Connects Claude Code through project-level UserPromptSubmit, Stop, and SessionEnd hooks.",
  implemented: true,
  capabilities: CAPABILITIES,
  status,
  install,
  remove,
  sendEvent,
});

export default claudeCodeAdapter;
