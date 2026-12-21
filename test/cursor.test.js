import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import cursorAdapter from "../src/integrations/adapters/cursor.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-cursor-"));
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

async function writeConfig(cwd, name = "Cursor") {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name } }),
  );
}

test("Cursor install writes project-level hooks.json and a hook script", async (t) => {
  const cwd = await tempProject(t);

  await cursorAdapter.install({ cwd });

  const hooksPath = join(cwd, ".cursor", "hooks.json");
  const hooksFile = JSON.parse(await readFile(hooksPath, "utf8"));
  assert.equal(hooksFile.version, 1);
  for (const eventName of ["stop", "sessionEnd"]) {
    assert.equal(Array.isArray(hooksFile.hooks[eventName]), true);
    assert.equal(hooksFile.hooks[eventName].length, 1);
    const handler = hooksFile.hooks[eventName][0];
    assert.match(handler.command, /agent-qa-cursor\.mjs/);
    assert.equal(typeof handler.timeout, "number");
  }
  assert.equal(await exists(join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs")), true);
});

test("Cursor install preserves existing hooks and settings", async (t) => {
  const cwd = await tempProject(t);
  const cursorDir = join(cwd, ".cursor");
  await mkdir(cursorDir, { recursive: true });
  const existing = {
    version: 1,
    hooks: {
      beforeShellExecution: [{ command: ".cursor/hooks/guard.sh", timeout: 5 }],
      stop: [{ command: ".cursor/hooks/existing-stop.sh", timeout: 5 }],
      afterFileEdit: [{ command: ".cursor/hooks/format.sh" }],
    },
  };
  await writeFile(join(cursorDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await cursorAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(cursorDir, "hooks.json"), "utf8"));
  assert.deepEqual(hooksFile.hooks.beforeShellExecution, existing.hooks.beforeShellExecution);
  assert.deepEqual(hooksFile.hooks.afterFileEdit, existing.hooks.afterFileEdit);
  assert.equal(hooksFile.hooks.stop.length, 2);
  assert.deepEqual(hooksFile.hooks.stop[0], existing.hooks.stop[0]);
});

test("Cursor install is safe to run more than once", async (t) => {
  const cwd = await tempProject(t);

  await cursorAdapter.install({ cwd });
  await cursorAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(cwd, ".cursor", "hooks.json"), "utf8"));
  assert.equal(hooksFile.hooks.stop.length, 1);
  assert.equal(hooksFile.hooks.sessionEnd.length, 1);
});

test("Cursor install refuses to overwrite invalid hooks.json", async (t) => {
  const cwd = await tempProject(t);
  const cursorDir = join(cwd, ".cursor");
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(cursorDir, "hooks.json"), "not json\n");

  await assert.rejects(() => cursorAdapter.install({ cwd }), /Could not read/);
  assert.equal(await readFile(join(cursorDir, "hooks.json"), "utf8"), "not json\n");
});

test("Cursor remove deletes only Agent QA hooks and script", async (t) => {
  const cwd = await tempProject(t);
  const cursorDir = join(cwd, ".cursor");
  await mkdir(cursorDir, { recursive: true });
  const existing = {
    version: 1,
    hooks: {
      stop: [{ command: ".cursor/hooks/existing-stop.sh", timeout: 5 }],
      beforeShellExecution: [{ command: ".cursor/hooks/guard.sh" }],
    },
  };
  await writeFile(join(cursorDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await cursorAdapter.install({ cwd });
  await cursorAdapter.remove({ cwd });

  const hooksFile = JSON.parse(await readFile(join(cursorDir, "hooks.json"), "utf8"));
  assert.equal(hooksFile.version, 1);
  assert.deepEqual(hooksFile.hooks.stop, existing.hooks.stop);
  assert.deepEqual(hooksFile.hooks.beforeShellExecution, existing.hooks.beforeShellExecution);
  assert.equal(hooksFile.hooks.sessionEnd, undefined);
  assert.equal(await exists(join(cursorDir, "hooks", "agent-qa-cursor.mjs")), false);

  await cursorAdapter.remove({ cwd });
});

test("Cursor status reports installation and working state", async (t) => {
  const cwd = await tempProject(t);

  assert.equal((await cursorAdapter.status({ cwd })).installed, false);

  await cursorAdapter.install({ cwd });
  const installed = await cursorAdapter.status({ cwd });
  assert.equal(installed.installed, true);
  assert.equal(installed.working, true);
  assert.equal(installed.state, "installed");
  assert.equal(installed.activation, "automatic after workspace trust");

  await rm(join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs"));
  const partial = await cursorAdapter.status({ cwd });
  assert.equal(partial.installed, false);
  assert.equal(partial.working, false);
  assert.equal(partial.state, "partial");
});

test("Cursor status reports a broken hook script as not working", async (t) => {
  const cwd = await tempProject(t);
  await cursorAdapter.install({ cwd });
  await writeFile(join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs"), "throw new Error('broken');\n");

  const status = await cursorAdapter.status({ cwd });
  assert.equal(status.installed, true);
  assert.equal(status.working, false);
  assert.equal(status.state, "not-working");
});

test("Cursor hook script writes a minimal standardized event", async (t) => {
  const cwd = await tempProject(t);
  await cursorAdapter.install({ cwd });
  const scriptPath = join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs");
  const payload = {
    conversation_id: "conv-123",
    generation_id: "gen-1",
    hook_event_name: "stop",
    status: "completed",
    loop_count: 0,
    workspace_roots: [cwd],
    transcript_path: join(cwd, "transcript.jsonl"),
    text: "SENSITIVE ASSISTANT TEXT",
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
  assert.equal(event.agent, "cursor");
  assert.equal(event.sessionId, "conv-123");
  assert.equal(event.cwd, cwd);
  assert.deepEqual(event.details, { hookEvent: "stop" });
  assert.doesNotMatch(text, /SENSITIVE/);
});

test("Cursor hook script maps sessionEnd to a session event", async (t) => {
  const cwd = await tempProject(t);
  await cursorAdapter.install({ cwd });
  const scriptPath = join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs");

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({
      hook_event_name: "sessionEnd",
      conversation_id: "conv-2",
      session_id: "conv-2",
      workspace_roots: [cwd],
    }),
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  const event = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
  assert.equal(event.type, "session.end");
});

test("Cursor CLI install, status, and remove work end to end", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd);

  const install = execute(["integrations", "install"], cwd);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Installed Cursor integration/);
  assert.match(install.stdout, /Activation: automatic after workspace trust/);
  assert.equal(await exists(join(cwd, ".cursor", "hooks.json")), true);

  const status = execute(["integrations", "status"], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Working: yes/);
  assert.match(status.stdout, /State: installed/);

  const remove = execute(["integrations", "remove"], cwd);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /Removed Cursor integration/);

  const after = execute(["integrations", "status"], cwd);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /State: not-installed/);
});
