import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import googleAntigravityAdapter from "../src/integrations/adapters/google-antigravity.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-antigravity-"));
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

async function writeConfig(cwd, name = "Google Antigravity") {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name } }),
  );
}

test("Antigravity install writes workspace hooks.json and a hook script", async (t) => {
  const cwd = await tempProject(t);

  await googleAntigravityAdapter.install({ cwd });

  const hooksPath = join(cwd, ".agents", "hooks.json");
  const hooksFile = JSON.parse(await readFile(hooksPath, "utf8"));
  assert.equal(Array.isArray(hooksFile["agent-qa"].Stop), true);
  assert.equal(hooksFile["agent-qa"].Stop.length, 1);
  const handler = hooksFile["agent-qa"].Stop[0];
  assert.equal(handler.type, "command");
  assert.match(handler.command, /agent-qa-antigravity\.mjs/);
  assert.equal(await exists(join(cwd, ".agents", "hooks", "agent-qa-antigravity.mjs")), true);
});

test("Antigravity install preserves existing hooks and settings", async (t) => {
  const cwd = await tempProject(t);
  const agentsDir = join(cwd, ".agents");
  await mkdir(agentsDir, { recursive: true });
  const existing = {
    "my-linter": {
      enabled: true,
      PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./scripts/lint.sh" }] }],
    },
    "safety-gate": {
      enabled: false,
      PreToolUse: [{ matcher: "run_command", hooks: [{ command: "./scripts/check.sh" }] }],
    },
  };
  await writeFile(join(agentsDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await googleAntigravityAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(agentsDir, "hooks.json"), "utf8"));
  assert.deepEqual(hooksFile["my-linter"], existing["my-linter"]);
  assert.deepEqual(hooksFile["safety-gate"], existing["safety-gate"]);
  assert.equal(hooksFile["agent-qa"].Stop.length, 1);
});

test("Antigravity install is safe to run more than once", async (t) => {
  const cwd = await tempProject(t);

  await googleAntigravityAdapter.install({ cwd });
  await googleAntigravityAdapter.install({ cwd });

  const hooksFile = JSON.parse(await readFile(join(cwd, ".agents", "hooks.json"), "utf8"));
  assert.equal(hooksFile["agent-qa"].Stop.length, 1);
});

test("Antigravity install refuses to overwrite invalid hooks.json", async (t) => {
  const cwd = await tempProject(t);
  const agentsDir = join(cwd, ".agents");
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(agentsDir, "hooks.json"), "not json\n");

  await assert.rejects(() => googleAntigravityAdapter.install({ cwd }), /Could not read/);
  assert.equal(await readFile(join(agentsDir, "hooks.json"), "utf8"), "not json\n");
});

test("Antigravity remove deletes only Agent QA hooks and script", async (t) => {
  const cwd = await tempProject(t);
  const agentsDir = join(cwd, ".agents");
  await mkdir(agentsDir, { recursive: true });
  const existing = {
    "my-linter": {
      PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./scripts/lint.sh" }] }],
    },
  };
  await writeFile(join(agentsDir, "hooks.json"), `${JSON.stringify(existing, null, 2)}\n`);

  await googleAntigravityAdapter.install({ cwd });
  await googleAntigravityAdapter.remove({ cwd });

  const hooksFile = JSON.parse(await readFile(join(agentsDir, "hooks.json"), "utf8"));
  assert.deepEqual(hooksFile["my-linter"], existing["my-linter"]);
  assert.equal(hooksFile["agent-qa"], undefined);
  assert.equal(await exists(join(agentsDir, "hooks", "agent-qa-antigravity.mjs")), false);

  await googleAntigravityAdapter.remove({ cwd });
});

test("Antigravity status reports installation and working state", async (t) => {
  const cwd = await tempProject(t);

  assert.equal((await googleAntigravityAdapter.status({ cwd })).installed, false);

  await googleAntigravityAdapter.install({ cwd });
  const installed = await googleAntigravityAdapter.status({ cwd });
  assert.equal(installed.installed, true);
  assert.equal(installed.working, true);
  assert.equal(installed.state, "installed");
  assert.equal(installed.activation, "automatic after workspace trust");

  await rm(join(cwd, ".agents", "hooks", "agent-qa-antigravity.mjs"));
  const partial = await googleAntigravityAdapter.status({ cwd });
  assert.equal(partial.installed, false);
  assert.equal(partial.working, false);
  assert.equal(partial.state, "partial");
});

test("Antigravity status reports a broken hook script as not working", async (t) => {
  const cwd = await tempProject(t);
  await googleAntigravityAdapter.install({ cwd });
  await writeFile(join(cwd, ".agents", "hooks", "agent-qa-antigravity.mjs"), "throw new Error('broken');\n");

  const status = await googleAntigravityAdapter.status({ cwd });
  assert.equal(status.installed, true);
  assert.equal(status.working, false);
  assert.equal(status.state, "not-working");
});

test("Antigravity hook script writes a minimal standardized event", async (t) => {
  const cwd = await tempProject(t);
  await googleAntigravityAdapter.install({ cwd });
  const scriptPath = join(cwd, ".agents", "hooks", "agent-qa-antigravity.mjs");
  const payload = {
    hookEventName: "Stop",
    conversationId: "conv-123",
    cwd,
    workspacePaths: [cwd],
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
    lastUserInput: "SENSITIVE USER PROMPT",
    transcriptPath: join(cwd, "transcript.jsonl"),
  };

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, "allow");

  const eventsDir = join(cwd, ".agent-qa", "events");
  const files = await readdir(eventsDir);
  assert.equal(files.length, 1);
  const text = await readFile(join(eventsDir, files[0]), "utf8");
  const event = JSON.parse(text);

  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "agent.turn-end");
  assert.equal(event.agent, "google-antigravity");
  assert.equal(event.sessionId, "conv-123");
  assert.equal(event.cwd, cwd);
  assert.deepEqual(event.details, { hookEvent: "Stop" });
  assert.doesNotMatch(text, /SENSITIVE/);
});

test("Antigravity CLI install, status, and remove work end to end", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd);

  const install = execute(["integrations", "install"], cwd);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Installed Google Antigravity integration/);
  assert.match(install.stdout, /Activation: automatic after workspace trust/);
  assert.equal(await exists(join(cwd, ".agents", "hooks.json")), true);

  const status = execute(["integrations", "status"], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Working: yes/);
  assert.match(status.stdout, /State: installed/);

  const remove = execute(["integrations", "remove"], cwd);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /Removed Google Antigravity integration/);

  const after = execute(["integrations", "status"], cwd);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /State: not-installed/);
});
