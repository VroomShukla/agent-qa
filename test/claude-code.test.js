import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import claudeCodeAdapter from "../src/integrations/adapters/claude-code.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-claude-"));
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

async function writeConfig(cwd, name = "Claude Code") {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name } }),
  );
}

test("Claude Code install writes project-level hooks and a hook script", async (t) => {
  const cwd = await tempProject(t);

  await claudeCodeAdapter.install({ cwd });

  const settingsPath = join(cwd, ".claude", "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  for (const eventName of ["Stop", "SessionEnd"]) {
    assert.equal(Array.isArray(settings.hooks[eventName]), true);
    assert.equal(settings.hooks[eventName].length, 1);
    const handler = settings.hooks[eventName][0].hooks[0];
    assert.equal(handler.type, "command");
    assert.match(handler.command, /agent-qa-claude-code\.mjs/);
    assert.match(handler.command, /CLAUDE_PROJECT_DIR/);
  }
  assert.equal(await exists(join(cwd, ".claude", "hooks", "agent-qa-claude-code.mjs")), true);
});

test("Claude Code install preserves unrelated settings and hooks", async (t) => {
  const cwd = await tempProject(t);
  const claudeDir = join(cwd, ".claude");
  await mkdir(claudeDir, { recursive: true });
  const existing = {
    permissions: { allow: ["Bash(npm run *)"] },
    env: { FOO: "bar" },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre-tool" }] }],
      Stop: [{ hooks: [{ type: "command", command: "echo existing-stop" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
    },
  };
  await writeFile(join(claudeDir, "settings.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await claudeCodeAdapter.install({ cwd });

  const settings = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
  assert.deepEqual(settings.permissions, existing.permissions);
  assert.deepEqual(settings.env, existing.env);
  assert.deepEqual(settings.hooks.PreToolUse, existing.hooks.PreToolUse);
  assert.deepEqual(settings.hooks.SessionStart, existing.hooks.SessionStart);
  assert.equal(settings.hooks.Stop.length, 2);
  assert.deepEqual(settings.hooks.Stop[0], existing.hooks.Stop[0]);
});

test("Claude Code install is safe to run more than once", async (t) => {
  const cwd = await tempProject(t);

  await claudeCodeAdapter.install({ cwd });
  await claudeCodeAdapter.install({ cwd });

  const settings = JSON.parse(await readFile(join(cwd, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop.length, 1);
  assert.equal(settings.hooks.SessionEnd.length, 1);
  assert.equal(settings.hooks.Stop[0].hooks.length, 1);
});

test("Claude Code install refuses to overwrite invalid settings", async (t) => {
  const cwd = await tempProject(t);
  const claudeDir = join(cwd, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(join(claudeDir, "settings.json"), "not json\n");

  await assert.rejects(() => claudeCodeAdapter.install({ cwd }), /Could not read/);
  assert.equal(await readFile(join(claudeDir, "settings.json"), "utf8"), "not json\n");
});

test("Claude Code remove deletes only Agent QA hooks and script", async (t) => {
  const cwd = await tempProject(t);
  const claudeDir = join(cwd, ".claude");
  await mkdir(claudeDir, { recursive: true });
  const existing = {
    theme: "dark",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo existing-stop" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
    },
  };
  await writeFile(join(claudeDir, "settings.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await claudeCodeAdapter.install({ cwd });
  await claudeCodeAdapter.remove({ cwd });

  const settings = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.hooks.Stop, existing.hooks.Stop);
  assert.deepEqual(settings.hooks.PreToolUse, existing.hooks.PreToolUse);
  assert.equal(settings.hooks.SessionEnd, undefined);
  assert.equal(await exists(join(claudeDir, "hooks", "agent-qa-claude-code.mjs")), false);

  // Removing again does not fail.
  await claudeCodeAdapter.remove({ cwd });
});

test("Claude Code status reports installation state", async (t) => {
  const cwd = await tempProject(t);

  assert.equal((await claudeCodeAdapter.status({ cwd })).installed, false);

  await claudeCodeAdapter.install({ cwd });
  const installed = await claudeCodeAdapter.status({ cwd });
  assert.equal(installed.installed, true);
  assert.equal(installed.working, true);
  assert.equal(installed.state, "installed");

  await rm(join(cwd, ".claude", "hooks", "agent-qa-claude-code.mjs"));
  const partial = await claudeCodeAdapter.status({ cwd });
  assert.equal(partial.installed, false);
  assert.equal(partial.working, false);
  assert.equal(partial.state, "partial");
});

test("Claude Code status reports a broken hook script as not working", async (t) => {
  const cwd = await tempProject(t);
  await claudeCodeAdapter.install({ cwd });
  await writeFile(join(cwd, ".claude", "hooks", "agent-qa-claude-code.mjs"), "throw new Error('broken');\n");

  const status = await claudeCodeAdapter.status({ cwd });
  assert.equal(status.installed, true);
  assert.equal(status.working, false);
  assert.equal(status.state, "not-working");
});

test("Claude Code hook script writes a minimal standardized event", async (t) => {
  const cwd = await tempProject(t);
  await claudeCodeAdapter.install({ cwd });
  const scriptPath = join(cwd, ".claude", "hooks", "agent-qa-claude-code.mjs");
  const payload = {
    hook_event_name: "Stop",
    session_id: "session-123",
    cwd,
    transcript_path: join(cwd, "transcript.jsonl"),
    last_assistant_message: "SENSITIVE ASSISTANT TEXT",
    prompt: "SENSITIVE USER PROMPT",
  };

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  assert.equal(files.length, 1);
  const text = await readFile(join(eventsDir, files[0]), "utf8");
  const event = JSON.parse(text);

  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "agent.turn-end");
  assert.equal(event.agent, "claude-code");
  assert.equal(event.sessionId, "session-123");
  assert.equal(event.cwd, cwd);
  assert.deepEqual(event.details, { hookEvent: "Stop" });
  assert.doesNotMatch(text, /SENSITIVE/);
});

test("Claude Code hook script maps SessionEnd to a session event", async (t) => {
  const cwd = await tempProject(t);
  await claudeCodeAdapter.install({ cwd });
  const scriptPath = join(cwd, ".claude", "hooks", "agent-qa-claude-code.mjs");

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s2", cwd }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  const event = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
  assert.equal(event.type, "session.end");
});

test("Claude Code CLI install, status, and remove work end to end", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd);

  const install = execute(["integrations", "install"], cwd);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Installed Claude Code integration/);
  assert.equal((await stat(join(cwd, ".claude", "hooks"))).isDirectory(), true);

  const status = execute(["integrations", "status"], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Working: yes/);
  assert.match(status.stdout, /State: installed/);

  const remove = execute(["integrations", "remove"], cwd);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /Removed Claude Code integration/);

  const after = execute(["integrations", "status"], cwd);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /State: not-installed/);
});
