import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.js";
import { listIntegrations } from "../src/integrations/index.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

const agentCases = [
  {
    id: "claude-code",
    name: "Claude Code",
    script: ".claude/hooks/agent-qa-claude-code.mjs",
    eventType: "session.end",
    promptPayload: (cwd, sessionId, text, suffix = "a") => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      prompt_id: `${sessionId}-${suffix}`,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId) => ({
      hook_event_name: "Stop",
      session_id: sessionId,
      cwd,
      prompt: "SENSITIVE USER PROMPT",
      last_assistant_message: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({
      hook_event_name: "SessionEnd",
      session_id: sessionId,
      cwd,
    }),
    env: (cwd) => ({ CLAUDE_PROJECT_DIR: cwd }),
  },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    script: ".codex/hooks/agent-qa-codex.mjs",
    eventType: "session.end",
    promptPayload: (cwd, sessionId, text, suffix = "a") => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      turn_id: `${sessionId}-${suffix}`,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId) => ({
      hook_event_name: "Stop",
      session_id: sessionId,
      turn_id: "turn-end",
      cwd,
      prompt: "SENSITIVE USER PROMPT",
      last_assistant_message: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({
      hook_event_name: "SessionEnd",
      session_id: sessionId,
      cwd,
    }),
  },
  {
    id: "cursor",
    name: "Cursor",
    script: ".cursor/hooks/agent-qa-cursor.mjs",
    eventType: "session.end",
    promptPayload: (cwd, sessionId, text, suffix = "a") => ({
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: sessionId,
      generation_id: `${sessionId}-${suffix}`,
      workspace_roots: [cwd],
      prompt: text,
    }),
    completionPayload: (cwd, sessionId) => ({
      hook_event_name: "stop",
      conversation_id: sessionId,
      generation_id: `${sessionId}-end`,
      workspace_roots: [cwd],
      prompt: "SENSITIVE USER PROMPT",
      text: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({
      hook_event_name: "sessionEnd",
      conversation_id: sessionId,
      session_id: sessionId,
      workspace_roots: [cwd],
    }),
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    script: ".gemini/hooks/agent-qa-gemini-cli.mjs",
    eventType: "session.end",
    promptPayload: (cwd, sessionId, text) => ({
      hook_event_name: "BeforeAgent",
      session_id: sessionId,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId) => ({
      hook_event_name: "AfterAgent",
      session_id: sessionId,
      cwd,
      prompt: "SENSITIVE USER PROMPT",
      prompt_response: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({
      hook_event_name: "SessionEnd",
      session_id: sessionId,
      cwd,
    }),
  },
  {
    id: "google-antigravity",
    name: "Google Antigravity",
    script: ".agents/hooks/agent-qa-antigravity.mjs",
    eventType: "agent.turn-end",
    promptPayload: (cwd, sessionId, text) => ({
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd,
      workspacePaths: [cwd],
      lastUserInput: text,
      invocationNum: 0,
    }),
    completionPayload: (cwd, sessionId) => ({
      hookEventName: "Stop",
      conversationId: sessionId,
      cwd,
      workspacePaths: [cwd],
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "SENSITIVE USER PROMPT",
    }),
    sessionEndPayload: null,
  },
];

const expectedCapabilities = {
  "claude-code": {
    promptCapture: true,
    turnEnd: true,
    sessionEnd: true,
    promptId: true,
    turnId: false,
    captureTiming: "prompt-submit",
  },
  "openai-codex": {
    promptCapture: true,
    turnEnd: true,
    sessionEnd: true,
    promptId: false,
    turnId: true,
    captureTiming: "prompt-submit",
  },
  cursor: {
    promptCapture: true,
    turnEnd: true,
    sessionEnd: true,
    promptId: true,
    turnId: false,
    captureTiming: "prompt-submit",
  },
  "gemini-cli": {
    promptCapture: true,
    turnEnd: true,
    sessionEnd: true,
    promptId: false,
    turnId: false,
    captureTiming: "prompt-submit",
  },
  "google-antigravity": {
    promptCapture: true,
    turnEnd: true,
    sessionEnd: false,
    promptId: false,
    turnId: false,
    captureTiming: "model-invocation",
  },
};

function captureOutput() {
  let text = "";
  return {
    write(chunk) {
      text += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    },
    get text() {
      return text;
    },
  };
}

async function runCli(args, cwd) {
  const stdout = captureOutput();
  const stderr = captureOutput();
  const status = await run(args, { stdout, stderr }, cwd);
  return { status, stdout: stdout.text, stderr: stderr.text };
}

async function tempDir(t, prefix = "agent-qa-parity-") {
  const dir = await mkdtemp(join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeProject(cwd, name = "parity-app") {
  await writeFile(
    join(cwd, "package.json"),
    `${JSON.stringify({ name, version: "1.0.0" }, null, 2)}\n`,
  );
  await writeFile(join(cwd, "README.md"), "# Parity App\n");
}

function runHook(caseData, projectCwd, payload, options = {}) {
  const scriptPath = join(projectCwd, ...caseData.script.split("/"));
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: projectCwd,
    encoding: "utf8",
    input: options.rawInput ?? JSON.stringify(payload),
    env: {
      ...process.env,
      ...(caseData.env ? caseData.env(projectCwd) : {}),
      ...(options.env ?? {}),
    },
  });
  assert.equal(result.status, 0, `${caseData.name} hook failed: ${result.stderr}`);
  return result;
}

async function readJsonDirectory(cwd, folder) {
  const directory = join(cwd, ".agent-qa", folder);
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const file of files.sort()) {
    if (!file.endsWith(".json")) continue;
    const text = await readFile(join(directory, file), "utf8");
    entries.push({ file, text, data: JSON.parse(text) });
  }
  return entries;
}

async function readTasks(cwd) {
  return (await readJsonDirectory(cwd, "tasks")).map((entry) => entry.data);
}

async function startMockOllama(t) {
  const requests = [];
  const rawExtraction = {
    requirements: [
      {
        id: "REQ-001",
        description: "The README file exists.",
        source: {
          type: "original-prompt",
          followUpIndex: 0,
          quote: "README file exists",
        },
        classification: "explicit",
        acceptanceCriteria: ["The file `README.md` exists."],
        verificationApproach: "Check that README.md exists.",
        priority: "high",
        assumptions: [],
        ambiguity: "",
        missingInformation: "",
        ambiguityImpact: "",
        missingInformationImpact: "",
      },
    ],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      requests.push({ method: req.method, url: req.url, body });
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "mock-model:latest", model: "mock-model:latest" }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: body?.model ?? "mock-model",
            message: { role: "assistant", content: JSON.stringify(rawExtraction) },
            done: true,
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });
  return { endpoint, requests };
}

const legacyHookTemplateUrl = new URL(
  "./fixtures/legacy-hook-runtime-v1.txt",
  import.meta.url,
);

async function renderLegacyRuntimeV1Script(currentScript) {
  const template = await readFile(legacyHookTemplateUrl, "utf8");
  const match = currentScript.match(
    /const AGENT_CONFIG = (\{[\s\S]*?\});\r?\nconst AGENT_QA_RUNTIME_VERSION = \d+;/,
  );
  assert.ok(match, "current hook script must contain AGENT_CONFIG");
  const script = template
    .replace("/* __AGENT_QA_AGENT_CONFIG__ */ null", () => match[1])
    .replace("/* __AGENT_QA_RUNTIME_VERSION__ */ 0", () => "1");
  assert.equal(script.includes("__AGENT_QA_"), false);
  assert.match(script, /const AGENT_QA_RUNTIME_VERSION = 1;/);
  assert.equal(script.includes("readStorageFile"), false);
  return script;
}

function addCustomUserHook(settings, agentId) {
  const next = { ...settings, userCustom: { keep: "YES-SETTINGS-KEEP" } };
  if (agentId === "cursor") {
    next.hooks = { ...(settings.hooks ?? {}) };
    next.hooks.beforeSubmitPrompt = [
      ...(next.hooks.beforeSubmitPrompt ?? []),
      { command: "echo user-hook" },
    ];
  } else if (agentId === "google-antigravity") {
    const entry = { ...(settings["agent-qa"] ?? {}) };
    entry.PreInvocation = [
      ...(entry.PreInvocation ?? []),
      { type: "command", command: "echo user-hook" },
    ];
    next["agent-qa"] = entry;
  } else {
    next.hooks = { ...(settings.hooks ?? {}) };
    next.hooks.UserPromptSubmit = [
      ...(next.hooks.UserPromptSubmit ?? []),
      { hooks: [{ type: "command", command: "echo user-hook" }] },
    ];
  }
  return next;
}

function legacyHookScript(caseData) {
  return `#!/usr/bin/env node
// LEGACY_MARKER
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk.toString());
let input = {};
try { input = JSON.parse(chunks.join("")); } catch {}
const event = {
  schemaVersion: 1,
  type: ${JSON.stringify(caseData.eventType)},
  agent: ${JSON.stringify(caseData.id)},
  sessionId: input.session_id ?? input.conversation_id ?? input.conversationId ?? "legacy",
  cwd: root,
  timestamp: new Date().toISOString(),
  details: { hookEvent: input.hook_event_name ?? input.hookEventName ?? null },
};
const directory = join(root, ".agent-qa", "events");
await mkdir(directory, { recursive: true });
await writeFile(join(directory, \`legacy-\${Date.now()}.json\`), JSON.stringify(event), "utf8");
`;
}

async function collectJsFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectJsFiles(path)));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(path);
  }
  return files;
}

test("shared integration model reports accurate capability descriptions", () => {
  const integrations = listIntegrations();
  assert.deepEqual(
    integrations.map((adapter) => adapter.id),
    ["claude-code", "openai-codex", "cursor", "gemini-cli", "google-antigravity"],
  );
  for (const adapter of integrations) {
    assert.deepEqual(adapter.capabilities, expectedCapabilities[adapter.id]);
  }
  const byId = new Map(integrations.map((adapter) => [adapter.id, adapter]));
  assert.equal(byId.get("openai-codex").activation, "automatic after trust");
  assert.match(byId.get("openai-codex").trustNote, /trust the Veriqo hooks/);
  assert.equal(byId.get("google-antigravity").capabilities.sessionEnd, false);
});

test("unified setup keeps prompt capture opt-in and status and doctor report consistent health", async (t) => {
  const cwd = await tempDir(t);
  await writeProject(cwd);

  let result = await runCli(["setup", "--agent", "OpenAI Codex", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  let setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.created, true);
  assert.equal(setup.agent.id, "openai-codex");
  assert.equal(setup.promptCaptureEnabled, false);
  assert.equal(setup.integration.state, "installed");
  assert.equal(setup.integration.installed, true);
  assert.equal(setup.integration.working, true);
  assert.equal(setup.integration.current, true);
  assert.equal(setup.integration.capabilities.sessionEnd, true);
  assert.match(setup.note, /trust/i);

  const configPath = join(cwd, ".agent-qa", "config.json");
  let config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.codingAgent.name, "OpenAI Codex");
  assert.equal(config.codingAgent.id, "openai-codex");
  assert.equal(config.promptCapture, undefined);

  result = await runCli(["integrations", "status", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.id, "openai-codex");
  assert.equal(status.installed, true);
  assert.equal(status.working, true);
  assert.equal(status.current, true);
  assert.equal(status.promptCaptureEnabled, false);
  assert.equal(status.matchesConfiguredAgent, true);
  assert.deepEqual(status.capabilities, expectedCapabilities["openai-codex"]);

  result = await runCli(["integrations", "doctor", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  let doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.promptCaptureEnabled, false);
  assert.equal(doctor.checks.find((check) => check.id === "prompt-capture").level, "warning");
  assert.equal(doctor.checks.find((check) => check.id === "hook-runtime-current").ok, true);

  result = await runCli(["setup", "--enable-prompt-capture", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.created, false);
  assert.equal(setup.promptCaptureEnabled, true);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.codingAgent.id, "openai-codex");
  assert.equal(config.promptCapture.enabled, true);

  result = await runCli(["integrations", "doctor", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.checks.find((check) => check.id === "prompt-capture").ok, true);
});

test("legacy configurations and old hook installations migrate cleanly for every agent", async (t) => {
  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempDir(t);
      await writeProject(cwd);

      let result = await runCli(["setup", "--agent", caseData.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);

      const configPath = join(cwd, ".agent-qa", "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      delete config.codingAgent.id;
      config.customSetting = { keep: true };
      config.developmentServer = { command: "npm run dev", source: "detected" };
      config.promptCapture = { enabled: false };
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

      const scriptPath = join(cwd, ...caseData.script.split("/"));
      await writeFile(scriptPath, legacyHookScript(caseData), "utf8");
      const legacyTaskPath = join(cwd, ".agent-qa", "tasks", "task-legacy.json");
      await mkdir(dirname(legacyTaskPath), { recursive: true });
      const legacyTaskText = '{"schemaVersion":1,"id":"task-legacy","marker":"keep-me"}\n';
      await writeFile(legacyTaskPath, legacyTaskText, "utf8");
      const legacyEventPath = join(cwd, ".agent-qa", "events", "legacy-event.json");
      await mkdir(dirname(legacyEventPath), { recursive: true });
      const legacyEventText = '{"marker":"keep-event"}\n';
      await writeFile(legacyEventPath, legacyEventText, "utf8");

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      let status = JSON.parse(result.stdout);
      assert.equal(status.state, "outdated");
      assert.equal(status.installed, true);
      assert.equal(status.current, false);
      assert.equal(status.working, true);

      result = await runCli(["integrations", "doctor", "--json"], cwd);
      assert.equal(result.status, 1);
      let doctor = JSON.parse(result.stdout);
      assert.equal(doctor.ok, false);
      assert.equal(doctor.checks.find((check) => check.id === "hook-runtime-current").ok, false);

      result = await runCli(["setup", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const migrated = JSON.parse(result.stdout);
      assert.equal(migrated.ok, true);

      const migratedConfig = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(migratedConfig.codingAgent.id, caseData.id);
      assert.equal(migratedConfig.codingAgent.name, caseData.name);
      assert.deepEqual(migratedConfig.customSetting, { keep: true });
      assert.equal(migratedConfig.developmentServer.command, "npm run dev");
      assert.equal(migratedConfig.promptCapture.enabled, false);
      assert.equal(await readFile(legacyTaskPath, "utf8"), legacyTaskText);
      assert.equal(await readFile(legacyEventPath, "utf8"), legacyEventText);

      const scriptText = await readFile(scriptPath, "utf8");
      assert.match(scriptText, /const AGENT_QA_RUNTIME_VERSION = 4;/);
      assert.doesNotMatch(scriptText, /LEGACY_MARKER/);

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      status = JSON.parse(result.stdout);
      assert.equal(status.state, "installed");
      assert.equal(status.current, true);

      result = await runCli(["integrations", "doctor", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      doctor = JSON.parse(result.stdout);
      assert.equal(doctor.ok, true);
    });
  }
});

test("real legacy runtime v1 hooks upgrade via setup and integrations install for every agent", async (t) => {
  for (const repairMode of ["setup", "install"]) {
    for (const caseData of agentCases) {
      await t.test(`${repairMode}: ${caseData.name}`, async (t) => {
        const cwd = await tempDir(t, "agent-qa-legacy-runtime-");
        await writeProject(cwd);

        let result = await runCli(["setup", "--agent", caseData.name, "--json"], cwd);
        assert.equal(result.status, 0, result.stderr);
        const initialStatus = JSON.parse(
          (await runCli(["integrations", "status", "--json"], cwd)).stdout,
        );
        const scriptPath = join(cwd, ...caseData.script.split("/"));
        assert.equal(initialStatus.scriptPath, scriptPath);
        const currentScript = await readFile(scriptPath, "utf8");
        await writeFile(scriptPath, await renderLegacyRuntimeV1Script(currentScript), "utf8");

        const configPath = join(cwd, ".agent-qa", "config.json");
        const config = JSON.parse(await readFile(configPath, "utf8"));
        config.customSetting = { keep: "YES-CONFIG-KEEP" };
        config.developmentServer = { command: "npm run dev", source: "detected" };
        await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

        const settingsPath = initialStatus.settingsPath ?? initialStatus.hooksPath;
        const settingsBefore = addCustomUserHook(
          JSON.parse(await readFile(settingsPath, "utf8")),
          caseData.id,
        );
        await writeFile(settingsPath, `${JSON.stringify(settingsBefore, null, 2)}\n`);

        const legacyTaskPath = join(cwd, ".agent-qa", "tasks", "task-legacy.json");
        await mkdir(dirname(legacyTaskPath), { recursive: true });
        const legacyTaskText =
          '{"schemaVersion":1,"id":"task-legacy","marker":"keep-me"}\n';
        await writeFile(legacyTaskPath, legacyTaskText, "utf8");
        const legacyEventPath = join(cwd, ".agent-qa", "events", "legacy-event.json");
        await mkdir(dirname(legacyEventPath), { recursive: true });
        const legacyEventText = '{"marker":"keep-event"}\n';
        await writeFile(legacyEventPath, legacyEventText, "utf8");

        result = await runCli(["integrations", "status", "--json"], cwd);
        assert.equal(result.status, 0, result.stderr);
        let status = JSON.parse(result.stdout);
        assert.equal(status.state, "outdated");
        assert.equal(status.installed, true);
        assert.equal(status.current, false);
        assert.equal(status.working, true);

        result = await runCli(["integrations", "doctor", "--json"], cwd);
        assert.equal(result.status, 1);
        let doctor = JSON.parse(result.stdout);
        assert.equal(doctor.ok, false);
        assert.equal(
          doctor.checks.find((check) => check.id === "hook-runtime-current").ok,
          false,
        );

        result = await runCli(
          repairMode === "setup"
            ? ["setup", "--json"]
            : ["integrations", "install", caseData.name, "--json"],
          cwd,
        );
        assert.equal(result.status, 0, result.stderr);
        if (repairMode === "setup") assert.equal(JSON.parse(result.stdout).ok, true);

        const repairedScript = await readFile(scriptPath, "utf8");
        assert.equal(repairedScript, currentScript);
        assert.match(repairedScript, /const AGENT_QA_RUNTIME_VERSION = 4;/);
        assert.equal(repairedScript.includes("const AGENT_QA_RUNTIME_VERSION = 1;"), false);

        const migratedConfig = JSON.parse(await readFile(configPath, "utf8"));
        assert.equal(migratedConfig.codingAgent.id, caseData.id);
        assert.equal(migratedConfig.codingAgent.name, caseData.name);
        assert.deepEqual(migratedConfig.customSetting, { keep: "YES-CONFIG-KEEP" });
        assert.equal(migratedConfig.developmentServer.command, "npm run dev");
        assert.equal(await readFile(legacyTaskPath, "utf8"), legacyTaskText);
        assert.equal(await readFile(legacyEventPath, "utf8"), legacyEventText);
        const settingsAfter = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.deepEqual(settingsAfter.userCustom, { keep: "YES-SETTINGS-KEEP" });
        assert.equal(JSON.stringify(settingsAfter).includes("echo user-hook"), true);
        assert.equal(
          JSON.stringify(settingsAfter).includes(caseData.script.split("/").at(-1)),
          true,
        );

        result = await runCli(["integrations", "status", "--json"], cwd);
        assert.equal(result.status, 0, result.stderr);
        status = JSON.parse(result.stdout);
        assert.equal(status.state, "installed");
        assert.equal(status.current, true);
        assert.equal(status.working, true);

        result = await runCli(["integrations", "doctor", "--json"], cwd);
        assert.equal(result.status, 0, result.stderr);
        doctor = JSON.parse(result.stdout);
        assert.equal(doctor.ok, true);
        assert.equal(
          doctor.checks.find((check) => check.id === "hook-runtime-current").ok,
          true,
        );
      });
    }
  }
});

test("hooks keep task and event writes inside the intended project and ignore malformed input", async (t) => {
  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempDir(t);
      const outside = await tempDir(t, "agent-qa-outside-");
      await writeProject(cwd);

      let result = await runCli(
        ["setup", "--agent", caseData.name, "--enable-prompt-capture", "--json"],
        cwd,
      );
      assert.equal(result.status, 0, result.stderr);

      const sessionId = `${caseData.id}-safe-session`;
      const outsideEnv = caseData.id === "claude-code" ? { CLAUDE_PROJECT_DIR: outside } : {};
      runHook(
        caseData,
        cwd,
        caseData.promptPayload(outside, sessionId, "Build a safe feature", "a"),
        { env: outsideEnv },
      );
      let tasks = await readTasks(cwd);
      assert.equal(tasks.length, 1);
      assert.equal(await realpath(tasks[0].project.directory), await realpath(cwd));
      assert.equal(tasks[0].sessionId, sessionId);
      assert.equal(await exists(join(outside, ".agent-qa")), false);

      runHook(
        caseData,
        cwd,
        caseData.completionPayload(outside, sessionId),
        { env: outsideEnv },
      );
      const events = await readJsonDirectory(cwd, "events");
      assert.equal(events.length, 1);
      assert.equal(events[0].data.agent, caseData.id);
      assert.equal(await exists(join(outside, ".agent-qa")), false);
      assert.doesNotMatch(events[0].text, /SENSITIVE ASSISTANT RESPONSE/);

      const taskEntries = await readJsonDirectory(cwd, "tasks");
      const eventsBefore = events.length;
      const malformed = runHook(caseData, cwd, null, { rawInput: "not json" });
      assert.equal((await readJsonDirectory(cwd, "tasks")).length, taskEntries.length);
      assert.equal((await readJsonDirectory(cwd, "events")).length, eventsBefore);
      if (caseData.id === "cursor" || caseData.id === "gemini-cli" || caseData.id === "google-antigravity") {
        assert.doesNotThrow(() => JSON.parse(malformed.stdout));
      } else {
        assert.equal(malformed.stdout, "");
      }

      tasks = await readTasks(cwd);
      assert.doesNotMatch(JSON.stringify(tasks), /SENSITIVE ASSISTANT RESPONSE/);
    });
  }
});

test("Antigravity records turn end only when fully idle and keeps stable prompt dedupe", async (t) => {
  const cwd = await tempDir(t);
  const caseData = agentCases.find((entry) => entry.id === "google-antigravity");
  await writeProject(cwd);
  const setup = await runCli(
    ["setup", "--agent", "Google Antigravity", "--enable-prompt-capture", "--json"],
    cwd,
  );
  assert.equal(setup.status, 0, setup.stderr);

  const sessionId = "antigravity-edge-session";
  const original = "Build a settings screen for the project.";
  runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, original));

  const nonIdle = caseData.completionPayload(cwd, sessionId);
  nonIdle.fullyIdle = false;
  const nonIdleResult = runHook(caseData, cwd, nonIdle);
  assert.equal(JSON.parse(nonIdleResult.stdout).decision, "allow");
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);
  let task = (await readTasks(cwd))[0];
  assert.equal(task.status, "active");
  assert.equal(task.events.length, 0);

  runHook(caseData, cwd, caseData.completionPayload(cwd, sessionId));
  let events = await readJsonDirectory(cwd, "events");
  assert.equal(events.length, 1);
  assert.equal(events[0].data.type, "agent.turn-end");
  task = (await readTasks(cwd))[0];
  assert.equal(task.status, "waiting");

  runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, original));
  task = (await readTasks(cwd))[0];
  assert.equal(task.followUps.length, 0);

  runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, "Add a dark theme toggle."));
  task = (await readTasks(cwd))[0];
  assert.equal(task.followUps.length, 1);
  assert.equal(task.followUps[0].text, "Add a dark theme toggle.");
  assert.equal(task.status, "active");
  assert.equal(await exists(join(cwd, ".agent-qa", "events")), true);
});

test("agents without prompt IDs suppress repeated input after a turn ends", async (t) => {
  for (const id of ["gemini-cli", "google-antigravity"]) {
    await t.test(id, async (t) => {
      const cwd = await tempDir(t);
      const caseData = agentCases.find((entry) => entry.id === id);
      await writeProject(cwd);
      const setup = await runCli(
        ["setup", "--agent", caseData.name, "--enable-prompt-capture", "--json"],
        cwd,
      );
      assert.equal(setup.status, 0, setup.stderr);
      const sessionId = `${id}-dedupe-session`;
      const text = "Build the same request again.";
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, text));
      runHook(caseData, cwd, caseData.completionPayload(cwd, sessionId));
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, text));
      const task = (await readTasks(cwd))[0];
      assert.equal(task.followUps.length, 0);
      assert.equal(task.originalPrompt.text, text);
    });
  }
});

test("shared offline end-to-end flow passes for all five agents with identical verdicts", async (t) => {
  const mock = await startMockOllama(t);
  const outcomes = [];

  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempDir(t);
      await writeProject(cwd, `parity-${caseData.id}`);

      let result = await runCli(
        ["setup", "--agent", caseData.name, "--enable-prompt-capture", "--json"],
        cwd,
      );
      assert.equal(result.status, 0, result.stderr);

      const sessionId = `${caseData.id}-e2e-session`;
      const original = "The README file exists and the project is ready.";
      const followUp = "Add a short project note.";
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, original, "a"));
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, original, "a"));
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, followUp, "b"));
      runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, followUp, "b"));
      runHook(caseData, cwd, caseData.completionPayload(cwd, sessionId));
      if (caseData.sessionEndPayload) {
        runHook(caseData, cwd, caseData.sessionEndPayload(cwd, sessionId));
      }

      const tasks = await readTasks(cwd);
      assert.equal(tasks.length, 1);
      const [task] = tasks;
      assert.equal(task.agent, caseData.id);
      assert.equal(task.agentName, caseData.name);
      assert.equal(task.originalPrompt.text, original);
      assert.equal(task.followUps.length, 1);
      assert.equal(task.followUps[0].text, followUp);
      const events = await readJsonDirectory(cwd, "events");
      assert.equal(events.length, caseData.sessionEndPayload ? 2 : 1);
      assert.equal(await realpath(task.project.directory), await realpath(cwd));

      result = await runCli(
        [
          "requirements",
          "configure",
          "--provider",
          "ollama",
          "--model",
          "mock-model",
          "--endpoint",
          mock.endpoint,
        ],
        cwd,
      );
      assert.equal(result.status, 0, result.stderr);

      result = await runCli(["requirements", "generate", task.id], cwd);
      assert.equal(result.status, 0, result.stderr);
      result = await runCli(["requirements", "approve", task.id], cwd);
      assert.equal(result.status, 0, result.stderr);

      result = await runCli(["verify", "plan", task.id], cwd);
      assert.equal(result.status, 0, result.stderr);
      const runMatch = result.stdout.match(/Verification run planned: (run-[0-9a-f-]+)/);
      assert.ok(runMatch, result.stdout);
      const runId = runMatch[1];

      result = await runCli(["verify", "run", runId], cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Overall result: PASS|PASS/);

      result = await runCli(["verify", "completion", task.id, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const completion = JSON.parse(result.stdout);
      assert.equal(completion.result, "COMPLETE");
      assert.equal(completion.latestCompletedRun.overallResult, "PASS");
      assert.equal(completion.evidence.valid, true);
      assert.equal(completion.workspaceFreshness.matches, true);
      assert.equal(completion.trace.requirements[0].verdict, "PASS");

      outcomes.push({
        result: completion.result,
        overallResult: completion.latestCompletedRun.overallResult,
        requirements: completion.trace.requirements.map((entry) => ({
          requirementId: entry.requirementId,
          verdict: entry.verdict,
        })),
        sourcePrompts: completion.trace.sourcePrompts.map((entry) => entry.text),
      });
    });
  }

  assert.equal(outcomes.length, 5);
  for (const outcome of outcomes) {
    assert.deepEqual(outcome, outcomes[0]);
    assert.equal(outcome.result, "COMPLETE");
    assert.equal(outcome.overallResult, "PASS");
  }
  assert.equal(mock.requests.filter((entry) => entry.url === "/api/tags").length, 5);
  assert.equal(mock.requests.filter((entry) => entry.url === "/api/chat").length, 5);
});

test("verification engine has no integration imports", async () => {
  const files = await collectJsFiles(join(process.cwd(), "src", "verification"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /from\s+["'][^"']*integrations/, file);
    assert.doesNotMatch(text, /import\s*\(\s*["'][^"']*integrations/, file);
  }
});

test("init detects all supported agent markers and does not select Codex from AGENTS.md alone", async (t) => {
  const runInit = (cwd) =>
    spawnSync(process.execPath, [cliPath, "init"], {
      cwd,
      encoding: "utf8",
      input: "\n\n\n",
    });

  for (const testCase of [
    { marker: ".agents/hooks.json", content: "{}\n", name: "Google Antigravity", id: "google-antigravity" },
    { marker: ".gemini/settings.json", content: "{}\n", name: "Gemini CLI", id: "gemini-cli" },
  ]) {
    await t.test(testCase.name, async (t) => {
      const cwd = await tempDir(t);
      const markerPath = join(cwd, ...testCase.marker.split("/"));
      await mkdir(dirname(markerPath), { recursive: true });
      await writeFile(markerPath, testCase.content);
      const result = runInit(cwd);
      assert.equal(result.status, 0, result.stderr);
      const config = JSON.parse(await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"));
      assert.equal(config.codingAgent.name, testCase.name);
      assert.equal(config.codingAgent.id, testCase.id);
    });
  }

  await t.test("AGENTS.md alone", async (t) => {
    const cwd = await tempDir(t);
    await writeFile(join(cwd, "AGENTS.md"), "# Instructions\n");
    const result = runInit(cwd);
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"));
    assert.notEqual(config.codingAgent.name, "OpenAI Codex");
    assert.notEqual(config.codingAgent.id, "openai-codex");
  });
});
