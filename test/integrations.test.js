import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapter, IntegrationError, IntegrationNotImplementedError } from "../src/integrations/adapter.js";
import { EVENT_TYPES, createEvent } from "../src/integrations/events.js";
import { findIntegration, listIntegrations, resolveProjectIntegration } from "../src/integrations/index.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

function execute(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8" });
}

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-integrations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeConfig(cwd, codingAgentName) {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    JSON.stringify({ schemaVersion: 1, codingAgent: { name: codingAgentName } }),
  );
}

test("registry contains one adapter for each planned coding agent", () => {
  const integrations = listIntegrations();
  assert.deepEqual(
    integrations.map((adapter) => adapter.id),
    ["claude-code", "openai-codex", "cursor", "gemini-cli", "google-antigravity"],
  );
  assert.equal(new Set(integrations.map((adapter) => adapter.id)).size, integrations.length);
  assert.deepEqual(
    integrations.map((adapter) => adapter.name),
    ["Claude Code", "OpenAI Codex", "Cursor", "Gemini CLI", "Google Antigravity"],
  );
});

test("findIntegration resolves names, ids, aliases, and loose casing", () => {
  assert.equal(findIntegration("Claude Code").id, "claude-code");
  assert.equal(findIntegration("claude-code").id, "claude-code");
  assert.equal(findIntegration("claude").id, "claude-code");
  assert.equal(findIntegration("OPENAI codex").id, "openai-codex");
  assert.equal(findIntegration("Codex").id, "openai-codex");
  assert.equal(findIntegration("gemini-cli").id, "gemini-cli");
  assert.equal(findIntegration("Gemini CLI").id, "gemini-cli");
  assert.equal(findIntegration("antigravity").id, "google-antigravity");
  assert.equal(findIntegration("Cursor").id, "cursor");
  assert.equal(findIntegration("My Custom Agent"), null);
  assert.equal(findIntegration(""), null);
});

test("createAdapter validates required fields and provides shared defaults", async () => {
  assert.throws(() => createAdapter({ name: "No ID" }), IntegrationError);
  assert.throws(() => createAdapter({ id: "no-name" }), IntegrationError);

  const adapter = createAdapter({ id: "custom", name: "Custom Agent", aliases: ["customagent"] });
  assert.equal(adapter.implemented, false);
  assert.equal((await adapter.status()).state, "not-implemented");
  await assert.rejects(() => adapter.install(), IntegrationNotImplementedError);
  await assert.rejects(() => adapter.remove(), IntegrationNotImplementedError);
  await assert.rejects(() => adapter.sendEvent(), IntegrationNotImplementedError);
});

test("createEvent returns a standardized minimal event", () => {
  const event = createEvent({ type: EVENT_TYPES.TURN_END, agent: "claude-code", sessionId: "s1", cwd: "/tmp" });

  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, "agent.turn-end");
  assert.equal(event.agent, "claude-code");
  assert.equal(event.sessionId, "s1");
  assert.equal(event.cwd, "/tmp");
  assert.match(event.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(event.details, {});
  assert.throws(() => createEvent({}), IntegrationError);
});

test("resolveProjectIntegration uses the coding agent selected during init", async (t) => {
  const cwd = await tempProject(t);
  assert.deepEqual(await resolveProjectIntegration(cwd), { config: null, agentName: null, integration: null });

  await writeConfig(cwd, "OpenAI Codex");
  const resolved = await resolveProjectIntegration(cwd);
  assert.equal(resolved.agentName, "OpenAI Codex");
  assert.equal(resolved.integration.id, "openai-codex");

  await writeConfig(cwd, "My Custom Agent");
  const custom = await resolveProjectIntegration(cwd);
  assert.equal(custom.agentName, "My Custom Agent");
  assert.equal(custom.integration, null);
});

test("CLI lists available integrations", () => {
  const help = execute(["integrations"], process.cwd());
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: veriqo integrations <command>/);
  assert.match(help.stdout, /List available coding agent integrations/);
  const result = execute(["integrations", "list"], process.cwd());
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["Claude Code", "OpenAI Codex", "Cursor", "Gemini CLI", "Google Antigravity"]) {
    assert.match(result.stdout, new RegExp(name));
  }
});

test("CLI status requires an initialized project", async (t) => {
  const cwd = await tempProject(t);
  const result = execute(["integrations", "status"], cwd);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /not initialized/i);
  assert.equal(result.stdout, "");
});

test("CLI status reads the agent chosen by init", async (t) => {
  const cwd = await tempProject(t);
  const init = spawnSync(process.execPath, [cliPath, "init"], {
    cwd,
    encoding: "utf8",
    input: "1\n2\n",
  });
  assert.equal(init.status, 0, init.stderr);

  const result = execute(["integrations", "status"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Integration: Claude Code \(claude-code\)/);
  assert.match(result.stdout, /State: not-installed/);
});

test("CLI status handles custom agents without breaking", async (t) => {
  const cwd = await tempProject(t);
  await writeConfig(cwd, "My Custom Agent");

  const configured = execute(["integrations", "status"], cwd);
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /No dedicated integration exists for "My Custom Agent"/);

  const named = execute(["integrations", "status", "My Custom Agent"], cwd);
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /No dedicated integration exists/);
});

test("CLI reports unknown integration subcommands", () => {
  const result = execute(["integrations", "bogus"], process.cwd());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown integrations command or option/);
});

test("CLI status can target an integration by name", async (t) => {
  const cwd = await tempProject(t);
  const result = execute(["integrations", "status", "Google Antigravity"], cwd);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Integration: Google Antigravity \(google-antigravity\)/);
  assert.match(result.stdout, /State: not-installed/);
});
