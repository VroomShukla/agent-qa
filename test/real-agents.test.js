import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { run } from "../src/cli.js";

const smokeEnabled = process.env.AGENT_QA_REAL_AGENT_SMOKE === "1";
const selectionValue = (process.env.AGENT_QA_REAL_AGENT_SMOKE_AGENTS ?? "").trim();
const selectedAgents = selectionValue
  ? [...new Set(selectionValue.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean))]
  : [];

const realAgentCases = [
  {
    id: "claude-code",
    name: "Claude Code",
    envVar: "AGENT_QA_REAL_SMOKE_CLAUDE_CODE_COMMAND",
    note: "Set the command to a JSON array that runs Claude Code and includes the {prompt} placeholder.",
    manualOnly: false,
  },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    envVar: "AGENT_QA_REAL_SMOKE_OPENAI_CODEX_COMMAND",
    note: "Trust the project hooks in /hooks before running the configured Codex command.",
    manualOnly: false,
  },
  {
    id: "cursor",
    name: "Cursor",
    envVar: "AGENT_QA_REAL_SMOKE_CURSOR_COMMAND",
    note: "Cursor is editor-hosted and has no reliable noninteractive command. Use the manual checklist in CONTRIBUTING.md.",
    manualOnly: true,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    envVar: "AGENT_QA_REAL_SMOKE_GEMINI_CLI_COMMAND",
    note: "Review the first-run hook warning before running the configured Gemini CLI command.",
    manualOnly: false,
  },
  {
    id: "google-antigravity",
    name: "Google Antigravity",
    envVar: "AGENT_QA_REAL_SMOKE_GOOGLE_ANTIGRAVITY_COMMAND",
    note: "Antigravity is editor-hosted, has no session-end hook, and has no reliable noninteractive command. Use the manual checklist in CONTRIBUTING.md.",
    manualOnly: true,
  },
];

const automatedAgentIds = new Set(
  realAgentCases.filter((caseData) => !caseData.manualOnly).map((caseData) => caseData.id),
);
const manualOnlyAgentIds = new Set(
  realAgentCases.filter((caseData) => caseData.manualOnly).map((caseData) => caseData.id),
);
const selectionErrors = [];
if (smokeEnabled) {
  if (selectedAgents.length === 0) {
    selectionErrors.push(
      "AGENT_QA_REAL_AGENT_SMOKE=1 requires AGENT_QA_REAL_AGENT_SMOKE_AGENTS to list at least one agent ID.",
    );
  }
  for (const id of selectedAgents) {
    if (manualOnlyAgentIds.has(id)) {
      selectionErrors.push(
        `${id} is manual-only because it has no reliable noninteractive command. Use the manual checklist instead.`,
      );
    } else if (!automatedAgentIds.has(id)) {
      selectionErrors.push(
        `Unknown real-agent ID ${id}. Supported automated agents: ${[...automatedAgentIds].join(", ")}.`,
      );
    }
  }
}

if (smokeEnabled && selectionErrors.length > 0) {
  test("real-agent smoke selection is explicitly configured", () => {
    assert.fail(selectionErrors.join(" "));
  });
}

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

async function tempDir(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-real-smoke-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function readTasks(cwd) {
  const directory = join(cwd, ".agent-qa", "tasks");
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const tasks = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      tasks.push(JSON.parse(await readFile(join(directory, file), "utf8")));
    } catch {
      // Ignore unreadable task files in the smoke check.
    }
  }
  return tasks;
}

function parseCommand(envValue) {
  let parsed;
  try {
    parsed = JSON.parse(envValue);
  } catch {
    throw new Error("The real-agent smoke command must be a JSON array of command arguments.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((item) => typeof item !== "string")) {
    throw new Error("The real-agent smoke command must be a non-empty JSON array of strings.");
  }
  return parsed;
}

for (const caseData of realAgentCases) {
  const commandValue = process.env[caseData.envVar];
  let skip = false;
  if (!smokeEnabled) {
    skip =
      "Optional real-agent smoke test. Set AGENT_QA_REAL_AGENT_SMOKE=1 and AGENT_QA_REAL_AGENT_SMOKE_AGENTS=<comma-separated agent IDs>, then configure each selected agent command.";
  } else if (caseData.manualOnly) {
    skip = `${caseData.name} is manual-only. ${caseData.note}`;
  } else if (selectionErrors.length > 0) {
    skip = `Not run because the real-agent selection is invalid: ${selectionErrors[0]}`;
  } else if (!selectedAgents.includes(caseData.id)) {
    skip = `${caseData.name} is not selected in AGENT_QA_REAL_AGENT_SMOKE_AGENTS.`;
  }

  test(
    `${caseData.name} real-agent smoke captures a prompt through installed hooks`,
    { skip },
    async (t) => {
      assert.ok(
        commandValue,
        `${caseData.name} is enabled in AGENT_QA_REAL_AGENT_SMOKE_AGENTS but ${caseData.envVar} is not configured. ${caseData.note}`,
      );
      const command = parseCommand(commandValue);
      const cwd = await tempDir(t);
      await writeFile(
        join(cwd, "package.json"),
        `${JSON.stringify({ name: `real-smoke-${caseData.id}`, version: "1.0.0" }, null, 2)}\n`,
      );
      await writeFile(join(cwd, "README.md"), "# Real Agent Smoke Test\n");

      const setup = await runCli(
        ["setup", "--agent", caseData.name, "--enable-prompt-capture", "--json"],
        cwd,
      );
      assert.equal(setup.status, 0, setup.stderr);
      const setupResult = JSON.parse(setup.stdout);
      assert.equal(setupResult.ok, true);
      assert.equal(setupResult.integration.id, caseData.id);

      const marker = `Veriqo real-agent smoke ${caseData.id} ${Date.now()}`;
      const args = command.map((arg) => arg.replaceAll("{prompt}", marker).replaceAll("{cwd}", cwd));
      const result = spawnSync(args[0], args.slice(1), {
        cwd,
        encoding: "utf8",
        timeout: 120000,
        windowsHide: true,
      });
      assert.equal(result.error, undefined, `Could not start real agent: ${result.error?.message ?? ""}`);
      assert.equal(result.status, 0, `${caseData.name} command failed: ${result.stderr || result.stdout}`);

      const tasks = await readTasks(cwd);
      const task = tasks.find(
        (entry) =>
          entry.agent === caseData.id &&
          [entry.originalPrompt, ...(Array.isArray(entry.followUps) ? entry.followUps : [])].some(
            (prompt) => typeof prompt?.text === "string" && prompt.text.includes(marker),
          ),
      );
      assert.ok(
        task,
        `No task captured for ${caseData.name}. Check hook trust, the agent command, and ${caseData.envVar}.`,
      );
      assert.equal(task.agent, caseData.id);
      assert.equal(task.agentName, caseData.name);
    },
  );
}
