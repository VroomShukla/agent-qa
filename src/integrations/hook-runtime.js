import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";

export const HOOK_RUNTIME_VERSION = 1;

const CONFIG_MARKER = "/* __AGENT_QA_AGENT_CONFIG__ */ null";
const VERSION_MARKER = "/* __AGENT_QA_RUNTIME_VERSION__ */ 0";

export async function renderAgentHookScript(config) {
  const template = await readFile(new URL("./hook-runtime-template.mjs", import.meta.url), "utf8");
  const configText = JSON.stringify(config, null, 2);
  if (!template.includes(CONFIG_MARKER) || !template.includes(VERSION_MARKER)) {
    throw new Error("The shared hook runtime template is missing its config markers.");
  }
  const rendered = template
    .replace(CONFIG_MARKER, () => configText)
    .replace(VERSION_MARKER, () => String(HOOK_RUNTIME_VERSION));
  if (rendered.includes("__AGENT_QA_")) {
    throw new Error("The shared hook runtime template still contains an unresolved marker.");
  }
  return rendered;
}

export async function isRenderedHookScriptCurrent(scriptText, config) {
  return scriptText === (await renderAgentHookScript(config));
}

export async function runHookSelfTest({
  scriptPath,
  scriptText = null,
  relativeScriptPath,
  agentId,
  expectedType,
  payload,
  env = null,
}) {
  const tempDir = await mkdtemp(join(os.tmpdir(), `agent-qa-${agentId}-hook-`));
  try {
    const original = scriptText ?? (await readFile(scriptPath, "utf8"));
    const tempScript = join(tempDir, ...relativeScriptPath.split("/"));
    await mkdir(dirname(tempScript), { recursive: true });
    await writeFile(tempScript, original, "utf8");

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
  } catch {
    return false;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
