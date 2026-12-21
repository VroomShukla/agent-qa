import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import openaiCodexAdapter from "../src/integrations/adapters/openai-codex.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-codex-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function execute(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8" });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeConfig(cwd, name = "OpenAI Codex") {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name } }),
  );
}

test("OpenAI Codex install writes project-level hooks.json and a hook script", async (t) => {
  const cwd = await tempProject(t);

  await openaiCodexAdapter.install({ cwd });

  const hooksPath = join(cwd, ".codex", "hooks.json");
  const hooksFile = JSON.parse(await readFile(hooksPath, "utf8"));
  for (const eventName of ["Stop", "SessionEnd"]) {
    assert.equal(Array.isArray(hooksFile.hooks[eventName]), true);
    assert.equal(hooksFile.hooks[eventName].length, 1);
    const handler = hooksFile.hooks[eventName][0].hooks[0];
    assert.equal(handler.type, "command");
    assert.match(handler.command, /agent-qa-codex\.mjs/);
  }
  assert.equal(await exists(join(cwd, ".codex", "hooks", "agent-qa-codex.mjs")), true);
});

test("OpenAI Codex install preserves unrelated hooks.json content", async (t) => {
  const cwd = await tempProject(t);
  const codexDir = join(cwd, ".codex");
  await mkdir(codexDir, { recursive: true });
  const existing = {
    description: "Existing workspace hooks",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre-tool" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo existing-stop" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
    },
  };
  await writeFile(join(codexDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await openaiCodexAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8"));
  assert.equal(hooksFile.description, existing.description);
  assert.deepEqual(hooksFile.hooks.PreToolUse, existing.hooks.PreToolUse);
  assert.deepEqual(hooksFile.hooks.SessionStart, existing.hooks.SessionStart);
  assert.equal(hooksFile.hooks.Stop.length, 2);
  assert.deepEqual(hooksFile.hooks.Stop[0], existing.hooks.Stop[0]);
});

test("OpenAI Codex install is safe to run more than once", async (t) => {
  const cwd = await tempProject(t);

  await openaiCodexAdapter.install({ cwd });
  await openaiCodexAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(cwd, ".codex", "hooks.json"), "utf8"));
  assert.equal(hooksFile.hooks.Stop.length, 1);
  assert.equal(hooksFile.hooks.SessionEnd.length, 1);
  assert.equal(hooksFile.hooks.Stop[0].hooks.length, 1);
});

test("OpenAI Codex install refuses to overwrite invalid hooks.json", async (t) => {
  const cwd = await tempProject(t);
  const codexDir = join(cwd, ".codex");
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, "hooks.json"), "not json\n");

  await assert.rejects(() => openaiCodexAdapter.install({ cwd }), /Could not read/);
  assert.equal(await readFile(join(codexDir, "hooks.json"), "utf8"), "not json\n");
});

test("OpenAI Codex remove deletes only Agent QA hooks and script", async (t) => {
  const cwd = await tempProject(t);
  const codexDir = join(cwd, ".codex");
  await mkdir(codexDir, { recursive: true });
  const existing = {
    description: "Existing workspace hooks",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo existing-stop" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
    },
  };
  await writeFile(join(codexDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await openaiCodexAdapter.install({ cwd });
  await openaiCodexAdapter.remove({ cwd });

  const hooksFile = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8"));
  assert.equal(hooksFile.description, existing.description);
  assert.deepEqual(hooksFile.hooks.Stop, existing.hooks.Stop);
  assert.deepEqual(hooksFile.hooks.PreToolUse, existing.hooks.PreToolUse);
  assert.equal(hooksFile.hooks.SessionEnd, undefined);
  assert.equal(await exists(join(codexDir, "hooks", "agent-qa-codex.mjs")), false);

  await openaiCodexAdapter.remove({ cwd });
});

test("OpenAI Codex status reports installation and working state", async (t) => {
  const cwd = await tempProject(t);

  assert.equal((await openaiCodexAdapter.status({ cwd })).installed, false);

  await openaiCodexAdapter.install({ cwd });
  const installed = await openaiCodexAdapter.status({ cwd });
  assert.equal(installed.installed, true);
  assert.equal(installed.working, true);
  assert.equal(installed.state, "installed");
  assert.equal(installed.activation, "automatic after trust");

  await rm(join(cwd, ".codex", "hooks", "agent-qa-codex.mjs"));
  const partial = await openaiCodexAdapter.status({ cwd });
  assert.equal(partial.installed, false);
  assert.equal(partial.working, false);
  assert.equal(partial.state, "partial");
});

test("OpenAI Codex status reports a broken hook script as not working", async (t) => {
  const cwd = await tempProject(t);
  await openaiCodexAdapter.install({ cwd });
  await writeFile(join(cwd, ".codex", "hooks", "agent-qa-codex.mjs"), "throw new Error('broken');\n");

  const status = await openaiCodexAdapter.status({ cwd });
  assert.equal(status.installed, true);
  assert.equal(status.working, false);
  assert.equal(status.state, "not-working");
});

test("OpenAI Codex hook script writes a minimal standardized event", async (t) => {
  const cwd = await tempProject(t);
  await openaiCodexAdapter.install({ cwd });
  const scriptPath = join(cwd, ".codex", "hooks", "agent-qa-codex.mjs");
  const payload = {
    hook_event_name: "Stop",
    session_id: "thread-123",
    turn_id: "turn-1",
    cwd,
    transcript_path: join(cwd, "transcript.jsonl"),
    last_assistant_message: "SENSITIVE ASSISTANT TEXT",
    prompt: "SENSITIVE USER PROMPT",
  };

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  assert.equal(files.length, 1);
  const text = await readFile(join(eventsDir, files[0]), "utf8");
  const event = JSON.parse(text);

  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "agent.turn-end");
  assert.equal(event.agent, "openai-codex");
  assert.equal(event.sessionId, "thread-123");
  assert.equal(event.cwd, cwd);
  assert.deepEqual(event.details, { hookEvent: "Stop" });
  assert.doesNotMatch(text, /SENSITIVE/);
});

test("OpenAI Codex hook script maps SessionEnd to a session event", async (t) => {
  const cwd = await tempProject(t);
  await openaiCodexAdapter.install({ cwd });
  const scriptPath = join(cwd, ".codex", "hooks", "agent-qa-codex.mjs");

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "thread-2", cwd }),
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  const event = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
  assert.equal(event.type, "session.end");
});

test("OpenAI Codex CLI install, status, and remove work end to end", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd);

  const install = execute(["integrations", "install"], cwd);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Installed OpenAI Codex integration/);
  assert.match(install.stdout, /Activation: automatic after trust/);
  assert.equal(await exists(join(cwd, ".codex", "hooks.json")), true);

  const status = execute(["integrations", "status"], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Working: yes/);
  assert.match(status.stdout, /State: installed/);

  const remove = execute(["integrations", "remove"], cwd);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /Removed OpenAI Codex integration/);

  const after = execute(["integrations", "status"], cwd);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /State: not-installed/);
});
