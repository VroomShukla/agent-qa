import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isStorageSafetyError, readProjectFileSafe, writeFileAtomic } from "../storage/safe-storage.js";

export const HOOK_RUNTIME_VERSION = 4;

const CONFIG_MARKER = "/* __AGENT_QA_AGENT_CONFIG__ */ null";
const VERSION_MARKER = "/* __AGENT_QA_RUNTIME_VERSION__ */ 0";
const SAFE_STORAGE_MARKER = "/* __SAFE_STORAGE_RUNTIME__ */";
const SAFE_STORAGE_START = "// __SAFE_STORAGE_RUNTIME_START__";
const SAFE_STORAGE_END = "// __SAFE_STORAGE_RUNTIME_END__";

async function safeStorageRuntimeSource() {
  const source = await readFile(new URL("../storage/safe-storage.js", import.meta.url), "utf8");
  const start = source.indexOf(SAFE_STORAGE_START);
  const end = source.indexOf(SAFE_STORAGE_END);
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("The shared safe-storage module is missing its runtime markers.");
  }
  return source.slice(start + SAFE_STORAGE_START.length, end).trim();
}

export async function renderAgentHookScript(config) {
  const template = await readFile(new URL("./hook-runtime-template.mjs", import.meta.url), "utf8");
  const runtime = await safeStorageRuntimeSource();
  const configText = JSON.stringify(config, null, 2);
  if (
    !template.includes(CONFIG_MARKER) ||
    !template.includes(VERSION_MARKER) ||
    !template.includes(SAFE_STORAGE_MARKER)
  ) {
    throw new Error("The shared hook runtime template is missing its config markers.");
  }
  const rendered = template
    .replace(SAFE_STORAGE_MARKER, () => runtime)
    .replace(CONFIG_MARKER, () => configText)
    .replace(VERSION_MARKER, () => String(HOOK_RUNTIME_VERSION));
  if (rendered.includes("__AGENT_QA_") || rendered.includes("__SAFE_STORAGE_RUNTIME_")) {
    throw new Error("The shared hook runtime template still contains an unresolved marker.");
  }
  return rendered;
}

export async function isRenderedHookScriptCurrent(scriptText, config) {
  return scriptText === (await renderAgentHookScript(config));
}

async function readOptionalProjectFileSafe(cwd, path) {
  try {
    return await readProjectFileSafe(cwd, path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeHookScriptIfChanged(cwd, scriptPath, config) {
  const script = await renderAgentHookScript(config);
  const existing = await readOptionalProjectFileSafe(cwd, scriptPath);
  if (existing === script) return false;
  await writeFileAtomic(cwd, scriptPath, script);
  return true;
}

export async function writeHookSettingsIfChanged(
  cwd,
  settingsPath,
  currentSettings,
  nextSettings,
) {
  if (isDeepStrictEqual(currentSettings, nextSettings)) return false;
  await writeFileAtomic(cwd, settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`);
  return true;
}

export async function runHookSelfTest({
  projectRoot,
  scriptPath,
  relativeScriptPath,
  agentId,
  expectedType,
  payload,
  env = null,
}) {
  const tempDir = await mkdtemp(join(os.tmpdir(), `agent-qa-${agentId}-hook-`));
  try {
    if (typeof projectRoot !== "string" || !projectRoot.trim()) {
      throw new Error("Hook self-test requires a project root.");
    }
    const original = await readProjectFileSafe(projectRoot, scriptPath, { encoding: "utf8" });
    const tempScript = join(tempDir, ...relativeScriptPath.split("/"));
    await writeFileAtomic(tempDir, tempScript, original);

    const testPayload = typeof payload === "function" ? payload(tempDir) : payload;
    const extraEnv = typeof env === "function" ? env(tempDir) : env ?? {};
    const result = spawnSync(process.execPath, [tempScript], {
      cwd: tempDir,
      encoding: "utf8",
      input: JSON.stringify(testPayload),
      env: { ...process.env, ...extraEnv },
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
    return event.agent === agentId && event.type === expectedType;
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    return false;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
