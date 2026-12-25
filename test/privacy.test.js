import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentQaIgnoreText } from "../src/init.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

const sensitiveFiles = [
  ".agent-qa/config.json",
  ".agent-qa/tasks/task-test.json",
  ".agent-qa/events/event-test.json",
  ".agent-qa/requirements/task-test.v1.json",
  ".agent-qa/verification-runs/run-test/run.json",
  ".agent-qa/evidence/run-test/ev-0001.json",
  ".agent-qa/reports/run-test.json",
];

function runCli(cwd, args, { input = "" } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    input,
  });
}

function runGit(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function normalizePath(path) {
  return path.replaceAll("\\", "/");
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-privacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeProjectFile(cwd, relativePath, content) {
  const path = join(cwd, ...relativePath.split("/"));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeFileIfMissing(cwd, relativePath, content) {
  const path = join(cwd, ...relativePath.split("/"));
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

async function initGitProject(cwd) {
  assert.equal(hasGit, true, "Git is required for the privacy tests.");
  const init = runGit(cwd, ["init"]);
  assert.equal(init.status, 0, init.stderr);
}

async function writeProjectWithGit(t) {
  const cwd = await makeTempDir(t);
  await writeProjectFile(cwd, "package.json", JSON.stringify({ name: "privacy-demo" }, null, 2));
  await writeProjectFile(cwd, "CLAUDE.md", "# Demo\n");
  await initGitProject(cwd);
  return cwd;
}

async function writeSensitiveState(cwd) {
  const values = {
    ".agent-qa/config.json": JSON.stringify({ schemaVersion: 1, promptCapture: { enabled: true } }, null, 2),
    ".agent-qa/tasks/task-test.json": "{}\n",
    ".agent-qa/events/event-test.json": "{}\n",
    ".agent-qa/requirements/task-test.v1.json": "{}\n",
    ".agent-qa/verification-runs/run-test/run.json": "{}\n",
    ".agent-qa/evidence/run-test/ev-0001.json": "{}\n",
    ".agent-qa/reports/run-test.json": "{}\n",
  };
  for (const [relativePath, content] of Object.entries(values)) {
    await writeFileIfMissing(cwd, relativePath, content);
  }
}

async function assertSensitiveStateIgnored(cwd) {
  for (const relativePath of sensitiveFiles) {
    const result = runGit(cwd, ["check-ignore", "-q", relativePath]);
    assert.equal(result.status, 0, `${relativePath} must be ignored by Git.`);
  }
  const untracked = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
  assert.equal(untracked.status, 0, untracked.stderr);
  const untrackedPaths = untracked.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map(normalizePath);
  for (const relativePath of sensitiveFiles) {
    assert.equal(
      untrackedPaths.includes(relativePath),
      false,
      `${relativePath} must remain untracked.`,
    );
  }
  const otherAgentState = untrackedPaths.filter(
    (path) => path.startsWith(".agent-qa/") && path !== ".agent-qa/.gitignore",
  );
  assert.deepEqual(otherAgentState, []);
}

test("init creates .agent-qa/.gitignore and protects all local state in a fresh Git project", async (t) => {
  if (!hasGit) {
    t.skip("Git is not installed.");
    return;
  }
  const cwd = await writeProjectWithGit(t);

  const result = runCli(cwd, ["init"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), agentQaIgnoreText);

  await writeSensitiveState(cwd);
  await assertSensitiveStateIgnored(cwd);
});

test("setup creates .agent-qa/.gitignore and protects all local state in a fresh Git project", async (t) => {
  if (!hasGit) {
    t.skip("Git is not installed.");
    return;
  }
  const cwd = await writeProjectWithGit(t);

  const result = runCli(cwd, ["setup", "--agent", "Claude Code", "--enable-prompt-capture", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.created, true);
  assert.equal(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), agentQaIgnoreText);

  await writeSensitiveState(cwd);
  await assertSensitiveStateIgnored(cwd);
});

test("init and setup never overwrite an existing user-created .agent-qa/.gitignore", async (t) => {
  if (!hasGit) {
    t.skip("Git is not installed.");
    return;
  }
  const cwd = await writeProjectWithGit(t);
  const customIgnore = "# Keep my custom rules\nconfig.json\n";
  await writeProjectFile(cwd, ".agent-qa/.gitignore", customIgnore);

  const init = runCli(cwd, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.equal(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), customIgnore);

  const setup = runCli(cwd, ["setup", "--agent", "Custom Agent", "--json"]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).ok, true);
  assert.equal(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), customIgnore);
});

test("existing initialized projects receive ignore protection without losing data", async (t) => {
  if (!hasGit) {
    t.skip("Git is not installed.");
    return;
  }

  for (const command of ["init", "setup"]) {
    await t.test(command, async (t) => {
      const cwd = await writeProjectWithGit(t);
      const existingConfig = `${JSON.stringify(
        {
          schemaVersion: 1,
          project: {
            name: "legacy-privacy-project",
            root: ".",
            setup: { languages: ["JavaScript"], manifests: ["package.json"], packageManager: "npm", scripts: {} },
          },
          codingAgent: { name: "Custom Agent", source: "user" },
          developmentServer: { command: null, source: "not provided" },
        },
        null,
        2,
      )}\n`;
      const existingData = {
        ".agent-qa/config.json": existingConfig,
        ".agent-qa/tasks/task-existing.json": "{\"id\":\"task-existing\"}\n",
        ".agent-qa/events/event-existing.json": "{\"type\":\"session.end\"}\n",
        ".agent-qa/requirements/task-existing.v1.json": "{\"taskId\":\"task-existing\"}\n",
        ".agent-qa/verification-runs/run-existing/run.json": "{\"id\":\"run-existing\"}\n",
        ".agent-qa/evidence/run-existing/ev-0001.json": "{\"id\":\"EV-0001\"}\n",
        ".agent-qa/reports/run-existing.json": "{\"runId\":\"run-existing\"}\n",
      };
      for (const [relativePath, content] of Object.entries(existingData)) {
        await writeProjectFile(cwd, relativePath, content);
      }

      const result =
        command === "init"
          ? runCli(cwd, ["init"])
          : runCli(cwd, ["setup", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), agentQaIgnoreText);
      for (const [relativePath, content] of Object.entries(existingData)) {
        assert.equal(await readFile(join(cwd, ...relativePath.split("/")), "utf8"), content);
      }
      await assertSensitiveStateIgnored(cwd);
    });
  }
});

test("repository excludes generated local state, personal paths, and high-confidence secrets", async (t) => {
  if (!hasGit) {
    t.skip("Git is not installed.");
    return;
  }
  const inside = runGit(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0) {
    t.skip("The repository is not a Git checkout.");
    return;
  }

  const tracked = runGit(repoRoot, ["ls-files"]);
  assert.equal(tracked.status, 0, tracked.stderr);
  const deleted = runGit(repoRoot, ["ls-files", "--deleted"]);
  assert.equal(deleted.status, 0, deleted.stderr);
  const deletedPaths = new Set(
    deleted.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map(normalizePath),
  );
  const trackedPaths = tracked.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map(normalizePath)
    .filter((relativePath) => !deletedPaths.has(relativePath));

  const generatedLocalFiles = [
    ".agent-qa/config.json",
    ".codex/hooks.json",
    ".codex/hooks/agent-qa-codex.mjs",
  ];
  for (const relativePath of generatedLocalFiles) {
    assert.equal(trackedPaths.includes(relativePath), false, `${relativePath} must not be tracked.`);
  }
  const generatedPattern =
    /^\.agent-qa\/(tasks|events|requirements|verification-runs|evidence|reports)\/|^\.(claude|codex|cursor|gemini|agents)\/(?:settings\.json|hooks\.json|hooks\/agent-qa-)/;
  assert.deepEqual(
    trackedPaths.filter((relativePath) => generatedPattern.test(relativePath)),
    [],
  );

  const rootIgnore = await readFile(join(repoRoot, ".gitignore"), "utf8");
  for (const requiredRule of [
    ".agent-qa/config.json",
    ".agent-qa/tasks/",
    ".agent-qa/events/",
    ".agent-qa/requirements/",
    ".agent-qa/verification-runs/",
    ".agent-qa/evidence/",
    ".agent-qa/reports/",
    ".codex/hooks.json",
    ".codex/hooks/agent-qa-*.mjs",
  ]) {
    assert.equal(
      rootIgnore.split(/\r?\n/).includes(requiredRule),
      true,
      `Root .gitignore must contain ${requiredRule}.`,
    );
  }

  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  assert.match(readme, /\.agent-qa\/\.gitignore/);
  assert.match(readme, /does not edit your root `\.gitignore`/);
  assert.match(readme, /does not manage `\.env` files/);
  assert.doesNotMatch(readme, /C:(?:\\\\|\/)Users/i);
  assert.doesNotMatch(readme, /QA-Integration-Tests/i);
  assert.doesNotMatch(readme, /task-964384cf/i);

  const personalMarkers = [
    "c:\\users",
    "c:/users",
    "qa-integration-tests",
    ["raj", "an"].join(""),
  ];
  const secretPatterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  ];
  const hits = [];
  for (const relativePath of trackedPaths) {
    if (relativePath === "test/privacy.test.js") continue;
    const text = await readFile(join(repoRoot, ...relativePath.split("/")), "utf8");
    const lower = text.toLowerCase();
    for (const marker of personalMarkers) {
      if (lower.includes(marker)) hits.push(`${relativePath}: personal marker`);
    }
    if (!relativePath.startsWith("test/")) {
      for (const pattern of secretPatterns) {
        if (pattern.test(text)) hits.push(`${relativePath}: secret pattern ${pattern}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

async function collectTextFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectTextFiles(path)));
    else if (entry.isFile() && /\.(?:md|json|js|mjs|html|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test("documentation, examples, and contributor files contain no personal markers or secrets", async () => {
  const personalMarkers = [
    "c:\\users",
    "c:/users",
    "qa-integration-tests",
    ["raj", "an"].join(""),
  ];
  const secretPatterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  ];
  const files = [
    join(repoRoot, "README.md"),
    join(repoRoot, "CONTRIBUTING.md"),
    join(repoRoot, "CHANGELOG.md"),
    join(repoRoot, "SECURITY.md"),
    join(repoRoot, "SUPPORT.md"),
    join(repoRoot, "CODE_OF_CONDUCT.md"),
    join(repoRoot, "RELEASING.md"),
    ...(await collectTextFiles(join(repoRoot, "docs"))),
    ...(await collectTextFiles(join(repoRoot, "examples"))),
  ];
  assert.ok(files.some((file) => file.endsWith("end-to-end.md")));
  assert.ok(files.some((file) => file.endsWith("login.test.js")));

  const hits = [];
  for (const file of files) {
    const relativePath = normalizePath(resolve(file).slice(resolve(repoRoot).length + 1));
    const text = await readFile(file, "utf8");
    const lower = text.toLowerCase();
    for (const marker of personalMarkers) {
      if (lower.includes(marker)) hits.push(`${relativePath}: personal marker`);
    }
    for (const pattern of secretPatterns) {
      if (pattern.test(text)) hits.push(`${relativePath}: secret pattern ${pattern}`);
    }
  }
  assert.deepEqual(hits, []);
});
