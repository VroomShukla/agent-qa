import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import geminiCliAdapter from "../src/integrations/adapters/gemini-cli.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-gemini-"));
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

async function writeConfig(cwd, name = "Gemini CLI") {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name } }),
  );
}

test("Gemini CLI install writes project-level hooks and a hook script", async (t) => {
  const cwd = await tempProject(t);

  await geminiCliAdapter.install({ cwd });

  const settingsPath = join(cwd, ".gemini", "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  for (const eventName of ["AfterAgent", "SessionEnd"]) {
    assert.equal(Array.isArray(settings.hooks[eventName]), true);
    assert.equal(settings.hooks[eventName].length, 1);
    const handler = settings.hooks[eventName][0].hooks[0];
    assert.equal(handler.name, "agent-qa-gemini-cli");
    assert.equal(handler.type, "command");
    assert.match(handler.command, /agent-qa-gemini-cli\.mjs/);
    assert.equal(typeof handler.timeout, "number");
  }
  assert.equal(await exists(join(cwd, ".gemini", "hooks", "agent-qa-gemini-cli.mjs")), true);
});

test("Gemini CLI install preserves existing settings and hooks", async (t) => {
  const cwd = await tempProject(t);
  const geminiDir = join(cwd, ".gemini");
  await mkdir(geminiDir, { recursive: true });
  const existing = {
    theme: "Dracula",
    hooksConfig: { enabled: true },
    hooks: {
      BeforeTool: [{ matcher: "write_file", hooks: [{ name: "guard", type: "command", command: "echo pre" }] }],
      AfterAgent: [{ hooks: [{ name: "existing", type: "command", command: "echo after" }] }],
      SessionStart: [{ hooks: [{ name: "init", type: "command", command: "echo start" }] }],
    },
  };
  await writeFile(join(geminiDir, "settings.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await geminiCliAdapter.install({ cwd });

  const settings = JSON.parse(await readFile(join(geminiDir, "settings.json"), "utf8"));
  assert.equal(settings.theme, "Dracula");
  assert.deepEqual(settings.hooksConfig, existing.hooksConfig);
  assert.deepEqual(settings.hooks.BeforeTool, existing.hooks.BeforeTool);
  assert.deepEqual(settings.hooks.SessionStart, existing.hooks.SessionStart);
  assert.equal(settings.hooks.AfterAgent.length, 2);
  assert.deepEqual(settings.hooks.AfterAgent[0], existing.hooks.AfterAgent[0]);
});

test("Gemini CLI install is safe to run more than once", async (t) => {
  const cwd = await tempProject(t);

  await geminiCliAdapter.install({ cwd });
  await geminiCliAdapter.install({ cwd });

  const settings = JSON.parse(await readFile(join(cwd, ".gemini", "settings.json"), "utf8"));
  assert.equal(settings.hooks.AfterAgent.length, 1);
  assert.equal(settings.hooks.SessionEnd.length, 1);
  assert.equal(settings.hooks.AfterAgent[0].hooks.length, 1);
});

test("Gemini CLI install refuses to overwrite invalid settings", async (t) => {
  const cwd = await tempProject(t);
  const geminiDir = join(cwd, ".gemini");
  await mkdir(geminiDir, { recursive: true });
  await writeFile(join(geminiDir, "settings.json"), "not json\n");

  await assert.rejects(() => geminiCliAdapter.install({ cwd }), /Could not read/);
  assert.equal(await readFile(join(geminiDir, "settings.json"), "utf8"), "not json\n");
});

test("Gemini CLI remove deletes only Agent QA hooks and script", async (t) => {
  const cwd = await tempProject(t);
  const geminiDir = join(cwd, ".gemini");
  await mkdir(geminiDir, { recursive: true });
  const existing = {
    hooks: {
      AfterAgent: [{ hooks: [{ name: "existing", type: "command", command: "echo after" }] }],
      BeforeTool: [{ matcher: "write_file", hooks: [{ name: "guard", type: "command", command: "echo pre" }] }],
    },
  };
  await writeFile(join(geminiDir, "settings.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await geminiCliAdapter.install({ cwd });
  await geminiCliAdapter.remove({ cwd });

  const settings = JSON.parse(await readFile(join(geminiDir, "settings.json"), "utf8"));
  assert.deepEqual(settings.hooks.AfterAgent, existing.hooks.AfterAgent);
  assert.deepEqual(settings.hooks.BeforeTool, existing.hooks.BeforeTool);
  assert.equal(settings.hooks.SessionEnd, undefined);
  assert.equal(await exists(join(geminiDir, "hooks", "agent-qa-gemini-cli.mjs")), false);

  await geminiCliAdapter.remove({ cwd });
});

test("Gemini CLI status reports installation, working, and disabled state", async (t) => {
  const cwd = await tempProject(t);

  assert.equal((await geminiCliAdapter.status({ cwd })).installed, false);

  await geminiCliAdapter.install({ cwd });
  const installed = await geminiCliAdapter.status({ cwd });
  assert.equal(installed.installed, true);
  assert.equal(installed.working, true);
  assert.equal(installed.state, "installed");
  assert.equal(installed.activation, "automatic after first-run hook warning");

  const settingsPath = join(cwd, ".gemini", "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({ ...settings, hooksConfig: { enabled: false } }));
  const disabled = await geminiCliAdapter.status({ cwd });
  assert.equal(disabled.state, "disabled");

  await writeFile(settingsPath, JSON.stringify(settings));
  await rm(join(cwd, ".gemini", "hooks", "agent-qa-gemini-cli.mjs"));
  const partial = await geminiCliAdapter.status({ cwd });
  assert.equal(partial.installed, false);
  assert.equal(partial.working, false);
  assert.equal(partial.state, "partial");
});

test("Gemini CLI status reports a broken hook script as not working", async (t) => {
  const cwd = await tempProject(t);
  await geminiCliAdapter.install({ cwd });
  await writeFile(join(cwd, ".gemini", "hooks", "agent-qa-gemini-cli.mjs"), "throw new Error('broken');\n");

  const status = await geminiCliAdapter.status({ cwd });
  assert.equal(status.installed, true);
  assert.equal(status.working, false);
  assert.equal(status.state, "not-working");
});

test("Gemini CLI hook script writes a minimal standardized event", async (t) => {
  const cwd = await tempProject(t);
  await geminiCliAdapter.install({ cwd });
  const scriptPath = join(cwd, ".gemini", "hooks", "agent-qa-gemini-cli.mjs");
  const payload = {
    hook_event_name: "AfterAgent",
    session_id: "session-123",
    cwd,
    transcript_path: join(cwd, "transcript.json"),
    prompt: "SENSITIVE USER PROMPT",
    prompt_response: "SENSITIVE ASSISTANT TEXT",
  };

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "{}");

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  assert.equal(files.length, 1);
  const text = await readFile(join(eventsDir, files[0]), "utf8");
  const event = JSON.parse(text);

  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "agent.turn-end");
  assert.equal(event.agent, "gemini-cli");
  assert.equal(event.sessionId, "session-123");
  assert.equal(event.cwd, cwd);
  assert.deepEqual(event.details, { hookEvent: "AfterAgent" });
  assert.doesNotMatch(text, /SENSITIVE/);
});

test("Gemini CLI hook script maps SessionEnd to a session event", async (t) => {
  const cwd = await tempProject(t);
  await geminiCliAdapter.install({ cwd });
  const scriptPath = join(cwd, ".gemini", "hooks", "agent-qa-gemini-cli.mjs");

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s2", cwd }),
  });
  assert.equal(result.status, 0, result.stderr);

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  const event = JSON.parse(await readFile(join(eventsDir, files[0]), "utf8"));
  assert.equal(event.type, "session.end");
});

test("Gemini CLI CLI install, status, and remove work end to end", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd);

  const install = execute(["integrations", "install"], cwd);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Installed Gemini CLI integration/);
  assert.match(install.stdout, /Activation: automatic after first-run hook warning/);
  assert.equal(await exists(join(cwd, ".gemini", "settings.json")), true);

  const status = execute(["integrations", "status"], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Working: yes/);
  assert.match(status.stdout, /State: installed/);

  const remove = execute(["integrations", "remove"], cwd);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /Removed Gemini CLI integration/);

  const after = execute(["integrations", "status"], cwd);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /State: not-installed/);
});
