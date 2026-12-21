import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { selectOption, serverCommandsFromScripts } from "../src/init.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

function runInit(cwd, input = "") {
  return spawnSync(process.execPath, [cliPath, "init"], {
    cwd,
    encoding: "utf8",
    input,
  });
}

async function createSampleProject(t, name) {
  const parent = await mkdtemp(join(os.tmpdir(), "agent-qa-test-"));
  const projectDir = join(parent, name);
  await mkdir(projectDir);
  t.after(() => rm(parent, { recursive: true, force: true }));
  return projectDir;
}

test("init detects project setup, creates folders, and preserves config on repeat runs", async (t) => {
  const projectDir = await createSampleProject(t, "sample-app");
  await writeFile(join(projectDir, "package.json"), JSON.stringify({
    name: "sample-app",
    packageManager: "pnpm@9.1.0",
    scripts: { dev: "vite" },
  }));
  await writeFile(join(projectDir, "CLAUDE.md"), "Project agent instructions\n");

  const firstRun = runInit(projectDir);
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.match(firstRun.stdout, /Which coding agent do you use in this project/);
  assert.match(firstRun.stdout, /pnpm run dev/);

  const agentQaDir = join(projectDir, ".agent-qa");
  const configPath = join(agentQaDir, "config.json");
  const originalConfigText = await readFile(configPath, "utf8");
  const config = JSON.parse(originalConfigText);
  assert.equal(config.project.name, "sample-app");
  assert.deepEqual(config.project.setup.languages, ["JavaScript"]);
  assert.equal(config.project.setup.packageManager, "pnpm");
  assert.equal(config.codingAgent.name, "Claude Code");
  assert.equal(config.developmentServer.command, "pnpm run dev");

  for (const folder of ["tasks", "requirements", "verification-runs", "evidence", "reports"]) {
    await mkdir(join(agentQaDir, folder), { recursive: true });
  }

  const markerPath = join(agentQaDir, "reports", "keep.txt");
  await writeFile(markerPath, "keep this file\n");
  await rm(join(agentQaDir, "verification-runs"), { recursive: true });
  const secondRun = runInit(projectDir);
  assert.equal(secondRun.status, 0, secondRun.stderr);
  assert.match(secondRun.stdout, /already initialized/);
  assert.equal(await readFile(configPath, "utf8"), originalConfigText);
  assert.equal(await readFile(markerPath, "utf8"), "keep this file\n");
  assert.equal((await stat(join(agentQaDir, "verification-runs"))).isDirectory(), true);
});

test("init prompts for undetected agent and server details and saves the answers", async (t) => {
  const projectDir = await createSampleProject(t, "plain-project");
  const result = runInit(projectDir, "6\n1\nCursor\nnpx vite --host\n");

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Which coding agent do you use in this project/);
  assert.match(result.stdout, /How can Agent QA start your app/);

  const config = JSON.parse(await readFile(join(projectDir, ".agent-qa", "config.json"), "utf8"));
  assert.equal(config.project.name, "plain-project");
  assert.equal(config.codingAgent.name, "Cursor");
  assert.equal(config.codingAgent.source, "user");
  assert.equal(config.developmentServer.command, "npx vite --host");
  assert.equal(config.developmentServer.source, "user");
});

test("selection menu responds to arrow keys and Enter", async () => {
  const input = new EventEmitter();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (value) => { input.isRaw = value; };
  input.resume = () => {};
  let outputText = "";
  const output = { write: (text) => { outputText += text; } };
  const selection = selectOption({
    input,
    output,
    title: "Choose an agent",
    options: ["Claude Code", "OpenAI Codex", "Cursor"].map((label) => ({ label })),
    defaultIndex: 0,
    prompt: async () => "",
  });

  input.emit("keypress", "\u001b[B", { name: "down" });
  input.emit("keypress", "\u001b[B", { name: "down" });
  input.emit("keypress", "\r", { name: "return" });

  assert.equal((await selection).label, "Cursor");
  assert.equal(input.isRaw, false);
  assert.match(outputText, /Claude Code/);
  assert.match(outputText, /Cursor/);
});

test("development script choices use the detected package manager", () => {
  const scripts = { dev: "vite", start: "node app.js", preview: "vite preview" };

  assert.deepEqual(serverCommandsFromScripts(scripts, "npm"), ["npm run dev", "npm run start", "npm run preview"]);
  assert.deepEqual(serverCommandsFromScripts(scripts, "yarn"), ["yarn dev", "yarn start", "yarn preview"]);
  assert.deepEqual(serverCommandsFromScripts(scripts, "pnpm"), ["pnpm run dev", "pnpm run start", "pnpm run preview"]);
  assert.deepEqual(serverCommandsFromScripts(scripts, "bun"), ["bun run dev", "bun run start", "bun run preview"]);
});

test("init refuses to replace an invalid existing configuration", async (t) => {
  const projectDir = await createSampleProject(t, "broken-project");
  const agentQaDir = join(projectDir, ".agent-qa");
  await mkdir(agentQaDir);
  await writeFile(join(agentQaDir, "config.json"), "not json\n");

  const result = runInit(projectDir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not read/);
  assert.equal(await readFile(join(agentQaDir, "config.json"), "utf8"), "not json\n");
});
