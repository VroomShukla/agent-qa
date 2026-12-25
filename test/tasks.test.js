import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import claudeCodeAdapter from "../src/integrations/adapters/claude-code.js";
import cursorAdapter from "../src/integrations/adapters/cursor.js";
import geminiCliAdapter from "../src/integrations/adapters/gemini-cli.js";
import googleAntigravityAdapter from "../src/integrations/adapters/google-antigravity.js";
import openaiCodexAdapter from "../src/integrations/adapters/openai-codex.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

const agentCases = [
  {
    id: "claude-code",
    name: "Claude Code",
    adapter: claudeCodeAdapter,
    script: join(".claude", "hooks", "agent-qa-claude-code.mjs"),
    env: (cwd) => ({ CLAUDE_PROJECT_DIR: cwd }),
    promptPayload: (cwd, sessionId, text, suffix) => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      prompt_id: `prompt-${suffix}`,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId, text = "SENSITIVE ASSISTANT RESPONSE") => ({
      hook_event_name: "Stop",
      session_id: sessionId,
      cwd,
      prompt: text,
      last_assistant_message: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({ hook_event_name: "SessionEnd", session_id: sessionId, cwd }),
    expectedPromptId: (suffix) => `prompt-${suffix}`,
    expectedTurnId: () => null,
    checkPromptOutput(result) {
      assert.equal(result.stdout, "");
    },
  },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    adapter: openaiCodexAdapter,
    script: join(".codex", "hooks", "agent-qa-codex.mjs"),
    promptPayload: (cwd, sessionId, text, suffix) => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      turn_id: `turn-${suffix}`,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId, text = "SENSITIVE ASSISTANT RESPONSE") => ({
      hook_event_name: "Stop",
      session_id: sessionId,
      turn_id: "turn-end",
      cwd,
      prompt: text,
      last_assistant_message: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({ hook_event_name: "SessionEnd", session_id: sessionId, cwd }),
    expectedPromptId: () => null,
    expectedTurnId: (suffix) => `turn-${suffix}`,
    checkPromptOutput(result) {
      assert.equal(result.stdout, "");
    },
  },
  {
    id: "cursor",
    name: "Cursor",
    adapter: cursorAdapter,
    script: join(".cursor", "hooks", "agent-qa-cursor.mjs"),
    promptPayload: (cwd, sessionId, text, suffix) => ({
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: sessionId,
      generation_id: `generation-${suffix}`,
      workspace_roots: [cwd],
      prompt: text,
    }),
    completionPayload: (cwd, sessionId, text = "SENSITIVE ASSISTANT RESPONSE") => ({
      hook_event_name: "stop",
      conversation_id: sessionId,
      generation_id: "generation-end",
      workspace_roots: [cwd],
      prompt: text,
      text: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({
      hook_event_name: "sessionEnd",
      conversation_id: sessionId,
      session_id: sessionId,
      workspace_roots: [cwd],
    }),
    expectedPromptId: (suffix) => `generation-${suffix}`,
    expectedTurnId: () => null,
    checkPromptOutput(result) {
      assert.equal(JSON.parse(result.stdout).continue, true);
    },
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    adapter: geminiCliAdapter,
    script: join(".gemini", "hooks", "agent-qa-gemini-cli.mjs"),
    promptPayload: (cwd, sessionId, text) => ({
      hook_event_name: "BeforeAgent",
      session_id: sessionId,
      cwd,
      prompt: text,
    }),
    completionPayload: (cwd, sessionId, text = "SENSITIVE ASSISTANT RESPONSE") => ({
      hook_event_name: "AfterAgent",
      session_id: sessionId,
      cwd,
      prompt: text,
      prompt_response: "SENSITIVE ASSISTANT RESPONSE",
    }),
    sessionEndPayload: (cwd, sessionId) => ({ hook_event_name: "SessionEnd", session_id: sessionId, cwd }),
    expectedPromptId: () => null,
    expectedTurnId: () => null,
    checkPromptOutput(result) {
      assert.equal(result.stdout.trim(), "{}");
    },
  },
  {
    id: "google-antigravity",
    name: "Google Antigravity",
    adapter: googleAntigravityAdapter,
    script: join(".agents", "hooks", "agent-qa-antigravity.mjs"),
    promptPayload: (cwd, sessionId, text) => ({
      hookEventName: "PreInvocation",
      conversationId: sessionId,
      cwd,
      workspacePaths: [cwd],
      lastUserInput: text,
      invocationNum: 0,
    }),
    completionPayload: (cwd, sessionId, text = "SENSITIVE ASSISTANT RESPONSE") => ({
      hookEventName: "Stop",
      conversationId: sessionId,
      cwd,
      workspacePaths: [cwd],
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: text,
    }),
    expectedPromptId: () => null,
    expectedTurnId: () => null,
    checkPromptOutput(result) {
      assert.equal(result.stdout.trim(), "{}");
    },
  },
];

const claudeCodeCase = agentCases[0];

function execute(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", ...options });
}

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-tasks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeConfig(cwd, { enabled = null, extra = {} } = {}) {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  const config = {
    schemaVersion: 1,
    project: { name: "Sample App" },
    codingAgent: { name: "Claude Code", source: "user" },
    developmentServer: { command: null, source: "not provided" },
    ...extra,
  };
  if (enabled !== null) config.promptCapture = { enabled };
  await writeFile(join(cwd, ".agent-qa", "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

function runHook(caseData, cwd, payload) {
  const scriptPath = join(cwd, caseData.script);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify(payload),
    env: caseData.env ? { ...process.env, ...caseData.env(cwd) } : process.env,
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
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const text = await readFile(join(directory, file), "utf8");
    entries.push({ file, text, data: JSON.parse(text) });
  }
  return entries;
}

async function readTasks(cwd) {
  return (await readJsonDirectory(cwd, "tasks")).map((entry) => entry.data);
}

async function readEvents(cwd) {
  return readJsonDirectory(cwd, "events");
}

async function readTaskTexts(cwd) {
  return (await readJsonDirectory(cwd, "tasks")).map((entry) => entry.text);
}

test("prompt capture saves a task for each supported coding agent", async (t) => {
  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempProject(t);
      await writeConfig(cwd, { enabled: true });
      await caseData.adapter.install({ cwd });

      const sessionId = `${caseData.id}-session-original`;
      const promptText = "Build a login page with email and password.";
      const result = runHook(caseData, cwd, caseData.promptPayload(cwd, sessionId, promptText, "a"));
      caseData.checkPromptOutput(result);
      assert.doesNotMatch(result.stdout, /Build a login page/);

      const tasks = await readTasks(cwd);
      assert.equal(tasks.length, 1);
      const [task] = tasks;
      assert.match(task.id, /^task-[0-9a-f-]+$/);
      assert.equal(task.agent, caseData.id);
      assert.equal(task.agentName, caseData.name);
      assert.equal(task.project.name, "Sample App");
      assert.equal(await realpath(task.project.directory), await realpath(cwd));
      assert.equal(task.sessionId, sessionId);
      assert.equal(task.status, "active");
      assert.equal(task.source, "automatic");
      assert.equal(task.originalPrompt.text, promptText);
      assert.match(task.originalPrompt.timestamp, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(task.originalPrompt.promptId, caseData.expectedPromptId("a"));
      assert.equal(task.originalPrompt.turnId, caseData.expectedTurnId("a"));
      assert.deepEqual(task.followUps, []);
      assert.equal((await readEvents(cwd)).length, 0);
    });
  }
});

test("prompt capture groups follow-ups, deduplicates events, separates sessions, and links completion events", async (t) => {
  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempProject(t);
      await writeConfig(cwd, { enabled: true });
      await caseData.adapter.install({ cwd });

      const session1 = `${caseData.id}-session-1`;
      const session2 = `${caseData.id}-session-2`;
      const originalText = "Build a login page with email and password.";
      const followUpText = "Add tests for the login form.";
      const secondSessionText = "Create a settings page.";

      const originalPayload = caseData.promptPayload(cwd, session1, originalText, "a");
      runHook(caseData, cwd, originalPayload);
      runHook(caseData, cwd, originalPayload);

      let tasks = await readTasks(cwd);
      assert.equal(tasks.length, 1);
      const firstTaskId = tasks[0].id;
      assert.equal(tasks[0].originalPrompt.text, originalText);
      assert.deepEqual(tasks[0].followUps, []);

      const followUpPayload = caseData.promptPayload(cwd, session1, followUpText, "b");
      runHook(caseData, cwd, followUpPayload);
      runHook(caseData, cwd, followUpPayload);

      tasks = await readTasks(cwd);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].id, firstTaskId);
      assert.equal(tasks[0].originalPrompt.text, originalText);
      assert.equal(tasks[0].followUps.length, 1);
      assert.equal(tasks[0].followUps[0].text, followUpText);

      runHook(caseData, cwd, caseData.promptPayload(cwd, session2, secondSessionText, "c"));
      tasks = await readTasks(cwd);
      assert.equal(tasks.length, 2);
      const secondTask = tasks.find((task) => task.sessionId === session2);
      assert.notEqual(secondTask.id, firstTaskId);
      assert.equal(secondTask.originalPrompt.text, secondSessionText);
      assert.deepEqual(secondTask.followUps, []);

      runHook(caseData, cwd, caseData.completionPayload(cwd, session1, originalText));
      const events = await readEvents(cwd);
      const turnEndEvent = events.find(
        ({ data }) => data.type === "agent.turn-end" && data.sessionId === session1,
      );
      assert.ok(turnEndEvent);
      assert.equal(turnEndEvent.data.taskId, firstTaskId);
      assert.equal(turnEndEvent.data.agent, caseData.id);
      assert.doesNotMatch(turnEndEvent.text, /SENSITIVE ASSISTANT/);
      assert.doesNotMatch(turnEndEvent.text, /Build a login page/);
      assert.doesNotMatch(turnEndEvent.text, /Add tests for the login form/);

      tasks = await readTasks(cwd);
      const updatedFirstTask = tasks.find((task) => task.id === firstTaskId);
      assert.equal(updatedFirstTask.status, "waiting");
      assert.notEqual(updatedFirstTask.status, "complete");
      assert.equal(updatedFirstTask.events.length, 1);
      assert.equal(updatedFirstTask.events[0].type, "agent.turn-end");
      assert.equal(updatedFirstTask.originalPrompt.text, originalText);
      assert.equal(updatedFirstTask.followUps.length, 1);

      for (const text of await readTaskTexts(cwd)) {
        assert.doesNotMatch(text, /SENSITIVE ASSISTANT/);
      }

      if (caseData.sessionEndPayload) {
        runHook(caseData, cwd, caseData.sessionEndPayload(cwd, session1));
        const afterSessionEnd = await readEvents(cwd);
        const sessionEndEvent = afterSessionEnd.find(
          ({ data }) => data.type === "session.end" && data.sessionId === session1,
        );
        assert.ok(sessionEndEvent);
        assert.equal(sessionEndEvent.data.taskId, firstTaskId);
        const finalTasks = await readTasks(cwd);
        const finalFirst = finalTasks.find((task) => task.id === firstTaskId);
        assert.equal(finalFirst.status, "session-ended");
        assert.notEqual(finalFirst.status, "complete");
        assert.equal(finalFirst.originalPrompt.text, originalText);
      }
    });
  }
});

test("disabled prompt capture saves no prompts and completion events still work", async (t) => {
  for (const caseData of agentCases) {
    await t.test(caseData.name, async (t) => {
      const cwd = await tempProject(t);
      await writeConfig(cwd);
      await caseData.adapter.install({ cwd });

      const sessionId = `${caseData.id}-disabled`;
      const result = runHook(
        caseData,
        cwd,
        caseData.promptPayload(cwd, sessionId, "SECRET PROMPT THAT MUST NOT BE SAVED", "disabled"),
      );
      caseData.checkPromptOutput(result);
      assert.deepEqual(await readTasks(cwd), []);
      assert.equal((await readEvents(cwd)).length, 0);

      runHook(caseData, cwd, caseData.completionPayload(cwd, sessionId));
      const events = await readEvents(cwd);
      assert.equal(events.length, 1);
      assert.equal(events[0].data.type, "agent.turn-end");
      assert.equal(events[0].data.agent, caseData.id);
      assert.equal("taskId" in events[0].data, false);
      assert.doesNotMatch(events[0].text, /SECRET PROMPT/);

      await writeConfig(cwd, { enabled: false });
      runHook(caseData, cwd, caseData.promptPayload(cwd, `${sessionId}-2`, "ANOTHER SECRET PROMPT", "off"));
      assert.deepEqual(await readTasks(cwd), []);
    });
  }
});

test("tasks CLI enables, disables, lists, shows, and preserves config", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd, { extra: { customSetting: { keep: true } } });
  await claudeCodeAdapter.install({ cwd });

  const statusBefore = execute(["tasks", "status"], cwd);
  assert.equal(statusBefore.status, 0, statusBefore.stderr);
  assert.match(statusBefore.stdout, /Prompt capture: disabled/);
  assert.match(statusBefore.stdout, /Tasks: 0/);

  const enable = execute(["tasks", "enable"], cwd);
  assert.equal(enable.status, 0, enable.stderr);
  assert.match(enable.stdout, /Prompt capture enabled/);

  const configAfterEnable = JSON.parse(await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"));
  assert.equal(configAfterEnable.promptCapture.enabled, true);
  assert.equal(configAfterEnable.project.name, "Sample App");
  assert.equal(configAfterEnable.codingAgent.name, "Claude Code");
  assert.deepEqual(configAfterEnable.customSetting, { keep: true });

  const originalText =
    "Build a customer dashboard with login, filters, charts, export, and a long description that exceeds the short preview length.";
  const followUpText = "Add CSV export.\nKeep the layout responsive.";
  const sessionId = "cli-session-1";
  runHook(claudeCodeCase, cwd, claudeCodeCase.promptPayload(cwd, sessionId, originalText, "cli-a"));
  runHook(claudeCodeCase, cwd, claudeCodeCase.promptPayload(cwd, sessionId, followUpText, "cli-b"));
  const [task] = await readTasks(cwd);

  const list = execute(["tasks", "list"], cwd);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(task.id));
  assert.match(list.stdout, /Agent: Claude Code \(claude-code\)/);
  assert.match(list.stdout, /Status: active/);
  assert.match(list.stdout, /Created: \d{4}-\d{2}-\d{2}T/);
  assert.match(list.stdout, /Preview: Build a customer dashboard/);
  assert.match(list.stdout, /\.\.\./);
  assert.doesNotMatch(list.stdout, /Keep the layout responsive\./);

  const show = execute(["tasks", "show", task.id], cwd);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, new RegExp(`Task: ${task.id}`));
  assert.match(
    show.stdout,
    /Build a customer dashboard with login, filters, charts, export, and a long description that exceeds the short preview length\./,
  );
  assert.match(show.stdout, /Add CSV export\./);
  assert.match(show.stdout, /Keep the layout responsive\./);
  assert.match(show.stdout, /Follow-up instructions \(1\):/);

  const statusDuring = execute(["tasks", "status"], cwd);
  assert.equal(statusDuring.status, 0, statusDuring.stderr);
  assert.match(statusDuring.stdout, /Prompt capture: enabled/);
  assert.match(statusDuring.stdout, /Tasks: 1/);
  assert.doesNotMatch(statusDuring.stdout, /customer dashboard/);

  const disable = execute(["tasks", "disable"], cwd);
  assert.equal(disable.status, 0, disable.stderr);
  const configAfterDisable = JSON.parse(await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"));
  assert.equal(configAfterDisable.promptCapture.enabled, false);
  assert.deepEqual(configAfterDisable.customSetting, { keep: true });
  const listAfterDisable = execute(["tasks", "list"], cwd);
  assert.equal(listAfterDisable.status, 0, listAfterDisable.stderr);
  assert.match(listAfterDisable.stdout, new RegExp(task.id));
});

test("manual tasks add works as a fallback and keeps manual follow-ups in one task", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd, { enabled: false });

  const first = execute(
    ["tasks", "add", "--session", "manual-session", "--agent", "Cursor", "Build a manual request"],
    cwd,
  );
  assert.equal(first.status, 0, first.stderr);
  const idMatch = first.stdout.match(/task-[0-9a-f-]{36}/);
  assert.ok(idMatch);
  const taskId = idMatch[0];

  const second = execute(
    ["tasks", "add", "--session=manual-session", "--agent=Cursor", "Add a manual follow-up"],
    cwd,
  );
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`task ${taskId}`));

  const tasks = await readTasks(cwd);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, taskId);
  assert.equal(tasks[0].agent, "cursor");
  assert.equal(tasks[0].agentName, "Cursor");
  assert.equal(tasks[0].sessionId, "manual-session");
  assert.equal(tasks[0].source, "manual");
  assert.equal(tasks[0].originalPrompt.text, "Build a manual request");
  assert.equal(tasks[0].followUps.length, 1);
  assert.equal(tasks[0].followUps[0].text, "Add a manual follow-up");

  const fromStdin = execute(["tasks", "add"], cwd, { input: "Prompt from standard input\n" });
  assert.equal(fromStdin.status, 0, fromStdin.stderr);
  const allTasks = await readTasks(cwd);
  assert.equal(allTasks.length, 2);
  assert.ok(allTasks.some((task) => task.originalPrompt.text === "Prompt from standard input"));

  const missingShow = execute(["tasks", "show", "task-does-not-exist"], cwd);
  assert.equal(missingShow.status, 1);
  assert.match(missingShow.stderr, /Task not found/);
  const unknown = execute(["tasks", "bogus"], cwd);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown tasks command or option/);
});

test("tasks commands require an initialized project", async (t) => {
  const cwd = await tempProject(t);
  const status = execute(["tasks", "status"], cwd);
  assert.equal(status.status, 1);
  assert.match(status.stderr, /not initialized/i);

  const enable = execute(["tasks", "enable"], cwd);
  assert.equal(enable.status, 1);
  assert.match(enable.stderr, /not initialized/i);
});

test("task and event data are ignored by git", async () => {
  const gitignore = await readFile(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");
  assert.match(gitignore, /^\.agent-qa\/tasks\/$/m);
  assert.match(gitignore, /^\.agent-qa\/events\/$/m);
});
