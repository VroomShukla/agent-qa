import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERDICTS } from "../src/verification/constants.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import {
  mapProjectTest,
  createVerificationPlan,
  executeVerificationRun,
} from "../src/verification/service.js";
import {
  RUN_CONTEXT_FILE,
  runContextPath,
  runPlanPath,
  runSnapshotPath,
  runVerdictsPath,
} from "../src/verification/store.js";
import {
  collectGitChangeContext,
  parseGitStatusPorcelain,
} from "../src/verification/workspace/git-changes.js";
import {
  WORKSPACE_FINGERPRINT_ALGORITHM,
  collectWorkspaceState,
  workspaceStatesEqualAndComplete,
} from "../src/verification/workspace/snapshot.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-64444444-6444-4444-8444-644444444444";

function execute(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8" });
}

async function tempDir(t, prefix = "agent-qa-completion-") {
  const dir = await mkdtemp(join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeProjectFile(cwd, relativePath, content) {
  const fullPath = join(cwd, ...relativePath.split("/"));
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
  return fullPath;
}

function makeTask({ followUps = [] } = {}) {
  return {
    schemaVersion: 1,
    id: taskId,
    project: { name: "Completion App", directory: "/tmp/completion-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-completion",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-22T09:00:00.000Z",
    updatedAt: "2026-12-22T09:05:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: "Build the requested completion feature.",
      timestamp: "2026-12-22T09:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps,
    dedupeKeys: [],
    events: [],
  };
}

function makeRequirement(id, description, acceptanceCriteria, extra = {}) {
  return {
    id,
    description,
    source: {
      type: "original-prompt",
      promptId: "prompt-original",
      followUpIndex: null,
      quote: "Build the requested completion feature.",
    },
    classification: "explicit",
    acceptanceCriteria,
    verificationApproach: "Inspect the project and check the criterion.",
    priority: "high",
    assumptions: [],
    ambiguity: null,
    missingInformation: null,
    ...extra,
  };
}

function makeSet(cwd, requirements, extra = {}) {
  return {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "Completion App", directory: resolve(cwd) },
    extractedAt: "2026-12-22T09:30:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements,
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
    ...extra,
  };
}

async function setupProject(t, { requirements = null, files = null, followUps = [], setExtra = {} } = {}) {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  const task = makeTask({ followUps });
  task.project.directory = resolve(cwd);
  await writeFile(
    join(cwd, ".agent-qa", "tasks", `${taskId}.json`),
    `${JSON.stringify(task, null, 2)}\n`,
  );
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        project: {
          name: "Completion App",
          root: cwd,
          setup: { languages: ["JavaScript"], manifests: [], packageManager: null, scripts: {} },
        },
        codingAgent: { name: "Claude Code", source: "user" },
        developmentServer: { command: null, source: "not provided" },
      },
      null,
      2,
    )}\n`,
  );

  const chosenFiles = files ?? { "README.md": "# Demo\nVerified workspace content.\n" };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }
  const chosenRequirements = requirements ?? [
    makeRequirement("REQ-001", "The README file exists.", ["The file `README.md` exists."]),
  ];
  const set = makeSet(cwd, chosenRequirements, setExtra);
  await mkdir(requirementsDirectory(cwd), { recursive: true });
  await writeFile(
    join(requirementsDirectory(cwd), `${taskId}.v1.json`),
    `${JSON.stringify(set, null, 2)}\n`,
  );
  return { cwd, task, set };
}

function approveProject(cwd) {
  const result = execute(["requirements", "approve", taskId], cwd);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

async function createRun(cwd, time = "2026-12-22T10:00:00.000Z", options = {}) {
  const created = await createVerificationPlan({
    cwd,
    taskId,
    now: () => new Date(time),
  });
  const executed = await executeVerificationRun({
    cwd,
    runId: created.runId,
    now: () => new Date(options.runTime ?? time),
    ...(options.runOptions ?? {}),
  });
  return { ...created, executed };
}

async function createPassingFixture(t, options = {}) {
  const setup = await setupProject(t, options);
  approveProject(setup.cwd);
  const run = await createRun(
    setup.cwd,
    options.time ?? "2026-12-22T10:00:00.000Z",
    options,
  );
  assert.equal(run.executed.verdicts.overallResult, VERDICTS.PASS);
  return { ...setup, ...run };
}

async function readTree(root, base = root, result = {}) {
  const entries = await readdir(base, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = join(base, entry.name);
    const relativePath = fullPath.slice(root.length + 1).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      result[relativePath] = "directory";
      await readTree(root, fullPath, result);
    } else if (entry.isFile()) {
      const buffer = await readFile(fullPath);
      result[relativePath] = createHash("sha256").update(buffer).digest("hex");
    }
  }
  return result;
}

function gitIsAvailable() {
  const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
  return probe.status === 0;
}

function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return String(result.stdout ?? "").trim();
}

test("workspace fingerprint is deterministic, excludes private and generated paths, and stores no content", async (t) => {
  const cwd = await tempDir(t);
  const secretEnv = "ENV-SECRET-VALUE-123";
  const secretCredentials = "CREDENTIALS-SECRET-456";
  const sourceContent = "export const answer = 42;\n";
  await writeProjectFile(cwd, "src/app.js", sourceContent);
  await writeProjectFile(cwd, "README.md", "# Demo\n");
  await writeProjectFile(cwd, ".env", `TOKEN=${secretEnv}\n`);
  await writeProjectFile(cwd, "credentials.json", `${secretCredentials}\n`);
  await writeProjectFile(cwd, "private.pem", "PRIVATE-KEY-CONTENT\n");
  await writeProjectFile(cwd, "node_modules/pkg/index.js", "dependency\n");
  await writeProjectFile(cwd, "dist/app.js", "built\n");
  await writeProjectFile(cwd, "build/app.js", "built\n");
  await writeProjectFile(cwd, "coverage/report.txt", "coverage\n");
  await writeProjectFile(cwd, "vendor/lib.js", "vendor\n");
  await writeProjectFile(cwd, ".cache/cache.txt", "cache\n");
  await writeProjectFile(cwd, ".git/config", "git config\n");
  await writeProjectFile(cwd, ".agent-qa/tasks/private.json", "private task\n");

  const first = await collectWorkspaceState({ cwd });
  const second = await collectWorkspaceState({ cwd });
  assert.equal(first.algorithm, WORKSPACE_FINGERPRINT_ALGORITHM);
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.complete, true);
  assert.deepEqual(first, second);
  assert.equal(first.files, 2);
  assert.ok(first.excluded.directories >= 7);
  assert.ok(first.excluded.secretPaths >= 2);
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes(secretEnv), false);
  assert.equal(serialized.includes(secretCredentials), false);
  assert.equal(serialized.includes(sourceContent), false);
  assert.deepEqual(
    first.inventory.map((entry) => entry.path),
    ["README.md", "src/app.js"],
  );

  await writeFile(join(cwd, "src", "app.js"), "export const answer = 43;\n");
  const modified = await collectWorkspaceState({ cwd });
  assert.notEqual(modified.fingerprint, first.fingerprint);

  await writeProjectFile(cwd, "src/new.js", "export const added = true;\n");
  const added = await collectWorkspaceState({ cwd });
  assert.equal(added.files, first.files + 1);
  assert.notEqual(added.fingerprint, modified.fingerprint);

  await unlink(join(cwd, "src", "new.js"));
  const restored = await collectWorkspaceState({ cwd });
  assert.equal(restored.fingerprint, modified.fingerprint);

  await t.test("symbolic links are excluded", async (st) => {
    const outside = await tempDir(t, "agent-qa-completion-outside-");
    const outsideSecret = "OUTSIDE-LINK-SECRET";
    await writeFile(join(outside, "secret.txt"), outsideSecret);
    try {
      await symlink(join(outside, "secret.txt"), join(cwd, "linked.txt"), "file");
    } catch (error) {
      if (
        process.platform === "win32" &&
        ["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "UNKNOWN"].includes(error.code)
      ) {
        st.skip(
          `File symlinks are unavailable on Windows without Developer Mode or symlink privilege (${error.code}). Directory junction tests still run.`,
        );
        return;
      }
      throw error;
    }
    const state = await collectWorkspaceState({ cwd });
    assert.ok(state.excluded.symlinks >= 1);
    assert.equal(JSON.stringify(state).includes(outsideSecret), false);
  });
});

test("workspace fingerprint marks incomplete scans and records explicit limits", async (t) => {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, "a.txt", "1234567890");
  await writeProjectFile(cwd, "b.txt", "abcdefghij");

  const fileLimit = await collectWorkspaceState({ cwd, limits: { maxFiles: 1 } });
  assert.equal(fileLimit.complete, false);
  assert.equal(fileLimit.files, 1);
  assert.equal(fileLimit.limits.maxFiles, 1);
  assert.ok(fileLimit.incompleteReasons.includes("file-count-limit"));

  const sizeLimit = await collectWorkspaceState({ cwd, limits: { maxFileBytes: 4 } });
  assert.equal(sizeLimit.complete, false);
  assert.ok(sizeLimit.incompleteReasons.includes("file-size-limit"));
  assert.equal(sizeLimit.excluded.oversizedFiles, 2);

  const totalLimit = await collectWorkspaceState({ cwd, limits: { maxTotalBytes: 15 } });
  assert.equal(totalLimit.complete, false);
  assert.ok(totalLimit.incompleteReasons.includes("total-bytes-limit"));

  await writeProjectFile(cwd, "nested/deeper/file.txt", "deep\n");
  const depthLimit = await collectWorkspaceState({ cwd, limits: { maxDepth: 1 } });
  assert.equal(depthLimit.complete, false);
  assert.ok(depthLimit.incompleteReasons.includes("depth-limit"));

  const completeState = await collectWorkspaceState({ cwd });
  assert.equal(
    workspaceStatesEqualAndComplete(completeState, completeState),
    true,
  );
  assert.equal(workspaceStatesEqualAndComplete(fileLimit, fileLimit), false);
  assert.equal(workspaceStatesEqualAndComplete(completeState, fileLimit), false);
});

test("Git change context parses paths, hides sensitive and Veriqo paths, and never stores diff content", async () => {
  const calls = [];
  const fakeGit = async ({ args, env }) => {
    calls.push({ args, env });
    if (args.includes("--is-inside-work-tree")) {
      return { ok: true, code: 0, stdout: "true\n", stderr: "" };
    }
    if (args.includes("--verify") && args.includes("HEAD")) {
      return { ok: true, code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
    }
    if (args.includes("--abbrev-ref")) {
      return { ok: true, code: 0, stdout: "main\n", stderr: "" };
    }
    if (args.includes("status")) {
      const status = [
        " M changed.txt",
        "A  added.txt",
        "D  deleted.txt",
        "R  renamed.txt",
        "old.txt",
        "?? untracked.txt",
        " M .env",
        "?? .agent-qa/private.json",
        "!! node_modules/pkg/index.js",
        " M credentials.json",
      ].join("\0");
      return { ok: true, code: 0, stdout: `${status}\0`, stderr: "" };
    }
    throw new Error(`Unexpected git args: ${args.join(" ")}`);
  };

  const context = await collectGitChangeContext({
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SECRET_TOKEN: "should-not-pass" },
    runGit: fakeGit,
    now: () => new Date("2026-12-22T10:00:00.000Z"),
  });
  assert.equal(context.available, true);
  assert.equal(context.commit, "a".repeat(40));
  assert.equal(context.branch, "main");
  assert.equal(context.detached, false);
  assert.deepEqual(context.changed, ["changed.txt"]);
  assert.deepEqual(context.added, ["added.txt"]);
  assert.deepEqual(context.deleted, ["deleted.txt"]);
  assert.deepEqual(context.renamed, [{ path: "renamed.txt", from: "old.txt" }]);
  assert.deepEqual(context.untracked, ["untracked.txt"]);
  assert.deepEqual(context.counts, { changed: 1, added: 1, deleted: 1, renamed: 1, untracked: 1 });
  assert.equal(context.sensitiveSkipped, 2);
  assert.equal(context.agentQaExcluded, 1);
  assert.equal(JSON.stringify(context).includes(".env"), false);
  assert.equal(JSON.stringify(context).includes("credentials.json"), false);
  assert.equal(JSON.stringify(context).includes(".agent-qa"), false);
  assert.equal(JSON.stringify(context).includes("SECRET_DIFF_CONTENT"), false);
  assert.equal(calls.every((call) => call.args.includes("--no-optional-locks")), true);
  assert.equal(calls.every((call) => !call.args.includes("diff")), true);
  assert.equal(calls.every((call) => call.env.SECRET_TOKEN === undefined), true);
  assert.equal(calls.every((call) => call.env.GIT_OPTIONAL_LOCKS === "0"), true);

  const renamed = parseGitStatusPorcelain("R  new.txt\0old.txt\0");
  assert.deepEqual(renamed, [{ code: "R ", path: "new.txt", fromPath: "old.txt" }]);

  const truncated = await collectGitChangeContext({
    cwd: process.cwd(),
    env: { PATH: process.env.PATH },
    maxEntries: 1,
    runGit: async ({ args }) => {
      if (args.includes("--is-inside-work-tree")) return { ok: true, stdout: "true\n" };
      if (args.includes("--verify")) return { ok: true, stdout: `${"b".repeat(40)}\n` };
      if (args.includes("--abbrev-ref")) return { ok: true, stdout: "feature\n" };
      return { ok: true, stdout: "?? one.txt\0?? two.txt\0" };
    },
  });
  assert.equal(truncated.available, true);
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.untracked, ["one.txt"]);
  assert.equal(truncated.counts.untracked, 1);

  const notRepository = await collectGitChangeContext({
    cwd: process.cwd(),
    runGit: async () => ({
      ok: false,
      code: 128,
      stderr: "fatal: not a git repository\n",
    }),
  });
  assert.equal(notRepository.available, false);
  assert.match(notRepository.reason, /not a Git work tree/);
  assert.deepEqual(notRepository.changed, []);

  const noGit = await collectGitChangeContext({
    cwd: process.cwd(),
    runGit: async () => ({ ok: false, code: "ENOENT", error: { code: "ENOENT" } }),
  });
  assert.equal(noGit.available, false);
  assert.match(noGit.reason, /Git is not available/);

  const statusFailed = await collectGitChangeContext({
    cwd: process.cwd(),
    runGit: async ({ args }) => {
      if (args.includes("--is-inside-work-tree")) return { ok: true, stdout: "true\n" };
      if (args.includes("--verify")) return { ok: true, stdout: `${"c".repeat(40)}\n` };
      if (args.includes("--abbrev-ref")) return { ok: true, stdout: "main\n" };
      return { ok: false, code: 1, stderr: "status failed" };
    },
  });
  assert.equal(statusFailed.available, false);
  assert.match(statusFailed.reason, /Git change status could not be read/);
  assert.equal(statusFailed.commit, "c".repeat(40));
});

test("real Git working tree changes are captured as optional verification context", async (t) => {
  if (!gitIsAvailable()) {
    t.skip("Git is not installed in this test environment.");
    return;
  }
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, ".gitignore", ".agent-qa/\n");
  await writeProjectFile(cwd, "README.md", "# Demo\n");
  await writeProjectFile(cwd, "keep.txt", "keep\n");
  await writeProjectFile(cwd, "old.txt", "old content\n");
  runGit(cwd, ["init", "-q"]);
  runGit(cwd, ["config", "user.email", "qa@example.test"]);
  runGit(cwd, ["config", "user.name", "Veriqo Test"]);
  runGit(cwd, ["add", "."]);
  runGit(cwd, ["commit", "-qm", "initial"]);
  const commit = runGit(cwd, ["rev-parse", "HEAD"]);
  const branch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);

  await writeFile(join(cwd, "README.md"), "# Demo\nChanged content.\n");
  await writeProjectFile(cwd, "new-untracked.txt", "new\n");
  await unlink(join(cwd, "keep.txt"));
  runGit(cwd, ["mv", "old.txt", "renamed.txt"]);
  await writeFile(join(cwd, ".env"), "SHOULD_NOT_APPEAR=secret\n");
  await writeProjectFile(cwd, ".agent-qa/private.json", "private\n");

  const context = await collectGitChangeContext({ cwd, env: process.env });
  assert.equal(context.available, true);
  assert.equal(context.commit, commit);
  assert.equal(context.branch, branch);
  assert.ok(context.changed.includes("README.md"));
  assert.ok(context.deleted.includes("keep.txt"));
  assert.ok(context.untracked.includes("new-untracked.txt"));
  assert.ok(context.renamed.some((entry) => entry.path === "renamed.txt" && entry.from === "old.txt"));
  assert.equal(JSON.stringify(context).includes(".env"), false);
  assert.equal(JSON.stringify(context).includes(".agent-qa"), false);
  assert.equal(JSON.stringify(context).includes("Changed content"), false);
  assert.equal(JSON.stringify(context).includes("SHOULD_NOT_APPEAR"), false);
});

test("passing run stores workspace context, reports it, shows it, and completion is read-only", async (t) => {
  const fixture = await createPassingFixture(t);
  const { cwd, runId, executed } = fixture;
  const contextFile = runContextPath(cwd, runId);
  const contextText = await readFile(contextFile, "utf8");
  const context = JSON.parse(contextText);
  assert.equal(context.workspace.stable, true);
  assert.equal(context.workspace.changedDuringRun, false);
  assert.equal(context.workspace.before.complete, true);
  assert.equal(context.workspace.after.complete, true);
  assert.equal(context.workspace.before.fingerprint, context.workspace.after.fingerprint);
  assert.equal(context.gitChanges.available, false);
  assert.match(context.gitChanges.reason, /not a Git work tree/);
  assert.equal(contextText.includes("Verified workspace content"), false);

  const runRecord = JSON.parse(
    await readFile(join(cwd, ".agent-qa", "verification-runs", runId, "run.json"), "utf8"),
  );
  assert.equal(runRecord.contextFile, RUN_CONTEXT_FILE);
  assert.equal(
    runRecord.contextHash,
    createHash("sha256").update(contextText, "utf8").digest("hex"),
  );
  assert.equal(executed.report.contextHash, runRecord.contextHash);
  assert.equal(executed.report.workspace.after.fingerprint, context.workspace.after.fingerprint);
  assert.equal(executed.report.gitChanges.available, false);
  assert.equal(
    executed.report.requirements[0].source.quote,
    "Build the requested completion feature.",
  );
  assert.match(executed.markdown, /## Workspace verification state/);
  assert.match(executed.markdown, /Stable during run:\*\* yes/);
  assert.match(executed.markdown, /## Git changes at verification time/);
  assert.match(executed.markdown, /Available:\*\* no/);
  assert.match(executed.markdown, /Source:\*\* original prompt/);
  assert.match(executed.markdown, /verify completion <task-id>/);
  assert.match(executed.markdown, /not a security sandbox|Workspace fingerprints cover only/);

  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Workspace verification state:/);
  assert.match(shown.stdout, /Stable during run: yes/);
  assert.match(shown.stdout, /Git changes at verification time:/);
  assert.match(shown.stdout, /Available: no/);

  const beforeTree = await readTree(cwd);
  const completionText = execute(["verify", "completion", taskId], cwd);
  assert.equal(completionText.status, 0, completionText.stderr);
  assert.match(completionText.stdout, /Task completion: COMPLETE/);
  assert.match(completionText.stdout, /Build the requested completion feature\./);
  assert.match(completionText.stdout, /\[REQ-001\] PASS/);
  assert.match(completionText.stdout, /Evidence: EV-/);
  assert.match(completionText.stdout, /Workspace freshness:/);
  assert.match(completionText.stdout, /Current workspace matches verified workspace: yes/);
  assert.match(completionText.stdout, /Valid: yes/);
  assert.match(completionText.stdout, /Git changes captured during verification:/);
  assert.match(completionText.stdout, /No diff contents were stored\./);

  const completionJson = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completionJson.status, 0, completionJson.stderr);
  const result = JSON.parse(completionJson.stdout);
  assert.equal(result.result, "COMPLETE");
  assert.equal(result.taskId, taskId);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.latestCompletedRun.id, runId);
  assert.equal(result.latestCompletedRun.overallResult, "PASS");
  assert.equal(result.latestApprovedRequirementSet.version, 1);
  assert.equal(result.evidence.valid, true);
  assert.equal(result.evidence.contextHashValid, true);
  assert.equal(result.workspaceFreshness.status, "current");
  assert.equal(result.workspaceFreshness.matches, true);
  assert.equal(result.workspaceFreshness.stable, true);
  assert.equal(result.trace.sourcePrompts[0].promptId, "prompt-original");
  assert.equal(result.trace.sourcePrompts[0].text, "Build the requested completion feature.");
  assert.equal(result.trace.requirements[0].requirementId, "REQ-001");
  assert.equal(result.trace.requirements[0].verdict, "PASS");
  assert.equal(result.trace.requirements[0].source.quote, "Build the requested completion feature.");
  assert.ok(result.trace.requirements[0].evidenceIds[0].startsWith("EV-"));
  assert.equal(result.trace.requirements[0].criteria[0].outcome, "pass");
  assert.equal(result.trace.gitChanges.available, false);
  assert.match(result.explanation, /All approved requirements pass/);

  const afterTree = await readTree(cwd);
  assert.deepEqual(afterTree, beforeTree);
});

test("completion detects workspace changes after verification and recovers when restored", async (t) => {
  const { cwd, runId } = await createPassingFixture(t);
  assert.equal(execute(["verify", "completion", taskId], cwd).status, 0);

  await writeFile(join(cwd, "README.md"), "# Demo\nChanged after verification.\n");
  const stale = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(stale.status, 1);
  const staleResult = JSON.parse(stale.stdout);
  assert.equal(staleResult.result, "NEEDS REVIEW");
  assert.match(staleResult.explanation, /needs review/i);
  assert.equal(staleResult.workspaceFreshness.status, "stale");
  assert.equal(staleResult.workspaceFreshness.matches, false);
  assert.ok(
    staleResult.reasons.some((reason) => /current workspace does not match/i.test(reason)),
  );
  assert.ok(staleResult.reasons.length > 0);

  await writeProjectFile(cwd, "extra-file.txt", "new\n");
  const staleAgain = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(staleAgain.status, 1);
  assert.equal(JSON.parse(staleAgain.stdout).result, "NEEDS REVIEW");

  await unlink(join(cwd, "extra-file.txt"));
  await writeFile(join(cwd, "README.md"), "# Demo\nVerified workspace content.\n");
  const fresh = execute(["verify", "completion", taskId], cwd);
  assert.equal(fresh.status, 0, fresh.stdout);
  assert.match(fresh.stdout, /Task completion: COMPLETE/);
  assert.equal(
    JSON.parse(
      await readFile(join(cwd, ".agent-qa", "verification-runs", runId, "run.json"), "utf8"),
    ).overallResult,
    "PASS",
  );
});

test("workspace changes during verification are recorded and block COMPLETE while preserving verdicts", async (t) => {
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-TEST", "The project test passes.", ["The mutating test passes."]),
    ],
    files: {
      "test/mutating.test.mjs": `import { writeFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("mutates workspace", () => { writeFileSync("generated-output.txt", "created by test\\n"); });\n`,
    },
  });
  approveProject(setup.cwd);
  const created = await createVerificationPlan({
    cwd: setup.cwd,
    taskId,
    now: () => new Date("2026-12-22T10:00:00.000Z"),
  });
  const candidate = created.plan.testCatalog.find(
    (entry) => entry.testFile === "test/mutating.test.mjs",
  );
  assert.ok(candidate, "test file should be discovered");
  await mapProjectTest({
    cwd: setup.cwd,
    runId: created.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: candidate.id,
  });
  const executed = await executeVerificationRun({
    cwd: setup.cwd,
    runId: created.runId,
    now: () => new Date("2026-12-22T10:00:00.000Z"),
    authorizeTest: async () => ({ granted: true, mode: "callback" }),
  });
  assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
  const context = JSON.parse(await readFile(runContextPath(setup.cwd, created.runId), "utf8"));
  assert.equal(context.workspace.stable, false);
  assert.equal(context.workspace.changedDuringRun, true);
  assert.notEqual(
    context.workspace.before.fingerprint,
    context.workspace.after.fingerprint,
  );

  const completion = execute(["verify", "completion", taskId, "--json"], setup.cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "NEEDS REVIEW");
  assert.equal(result.latestCompletedRun.overallResult, "PASS");
  assert.equal(result.workspaceFreshness.stable, false);
  assert.equal(result.workspaceFreshness.changedDuringRun, true);
  assert.ok(
    result.reasons.some((reason) => /workspace changed during verification/i.test(reason)),
  );
});

test("completion gives INCOMPLETE for the latest failing run and ignores an older passing run", async (t) => {
  const setup = await setupProject(t);
  approveProject(setup.cwd);
  const first = await createRun(setup.cwd, "2026-12-22T10:00:00.000Z");
  assert.equal(first.executed.verdicts.overallResult, VERDICTS.PASS);

  await unlink(join(setup.cwd, "README.md"));
  const second = await createRun(setup.cwd, "2026-12-22T11:00:00.000Z");
  assert.equal(second.executed.verdicts.overallResult, VERDICTS.FAIL);

  const completion = execute(["verify", "completion", taskId, "--json"], setup.cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "INCOMPLETE");
  assert.equal(result.latestCompletedRun.id, second.runId);
  assert.equal(result.latestCompletedRun.overallResult, "FAIL");
  assert.ok(result.reasons.some((reason) => /REQ-001 failed/.test(reason)));
  assert.equal(result.trace.requirements[0].verdict, "FAIL");
  assert.equal(result.workspaceFreshness.matches, true);
});

test("completion returns NEEDS REVIEW for manual review and NOT TESTED for blocked or missing runs", async (t) => {
  await t.test("manual review run gives NEEDS REVIEW", async (st) => {
    const setup = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-MANUAL", "The page looks correct.", ["The page looks correct."]),
      ],
    });
    approveProject(setup.cwd);
    const run = await createRun(setup.cwd);
    assert.equal(run.executed.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
    const completion = execute(["verify", "completion", taskId], setup.cwd);
    assert.equal(completion.status, 1);
    assert.match(completion.stdout, /Task completion: NEEDS REVIEW/);
    assert.match(completion.stdout, /Reasons:/);
    assert.match(completion.stdout, /REQ-MANUAL needs review/);
  });

  await t.test("blocked run gives NOT TESTED", async (st) => {
    const setup = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-SECRET", "The environment file exists.", [
          "The file `.env` exists.",
        ]),
      ],
    });
    approveProject(setup.cwd);
    const run = await createRun(setup.cwd);
    assert.equal(run.executed.verdicts.overallResult, VERDICTS.NOT_TESTED);
    const completion = execute(["verify", "completion", taskId, "--json"], setup.cwd);
    assert.equal(completion.status, 1);
    const result = JSON.parse(completion.stdout);
    assert.equal(result.result, "NOT TESTED");
    assert.equal(result.latestCompletedRun.overallResult, "NOT TESTED");
    assert.ok(result.reasons.some((reason) => /REQ-SECRET was not tested/.test(reason)));
  });

  await t.test("no completed run gives NOT TESTED", async (st) => {
    const setup = await setupProject(st);
    approveProject(setup.cwd);
    const created = await createVerificationPlan({
      cwd: setup.cwd,
      taskId,
      now: () => new Date("2026-12-22T10:00:00.000Z"),
    });
    assert.ok(created.runId);
    const completion = execute(["verify", "completion", taskId, "--json"], setup.cwd);
    assert.equal(completion.status, 1);
    const result = JSON.parse(completion.stdout);
    assert.equal(result.result, "NOT TESTED");
    assert.equal(result.latestCompletedRun, null);
    assert.equal(result.reasons[0], "No completed verification run exists for this task.");
    assert.equal(result.trace.sourcePrompts[0].text, "Build the requested completion feature.");
  });
});

test("old runs without workspace fingerprints are never COMPLETE", async (t) => {
  const { cwd, runId } = await createPassingFixture(t);
  const runPath = join(cwd, ".agent-qa", "verification-runs", runId, "run.json");
  const run = JSON.parse(await readFile(runPath, "utf8"));
  delete run.contextFile;
  delete run.contextHash;
  await writeJson(runPath, run);
  await unlink(runContextPath(cwd, runId));

  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "NEEDS REVIEW");
  assert.equal(result.latestCompletedRun.overallResult, "PASS");
  assert.equal(result.evidence.contextHashValid, false);
  assert.ok(result.reasons.some((reason) => /no workspace fingerprint/i.test(reason)));
  assert.equal(result.workspaceFreshness.status, "missing");

  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Workspace verification state: not recorded for this run/);
});

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("completion rejects tampered evidence, context, plan, snapshot, approvals, and verdicts", async (t) => {
  await t.test("tampered evidence file", async (st) => {
    const { cwd, runId } = await createPassingFixture(st);
    const index = JSON.parse(
      await readFile(join(cwd, ".agent-qa", "evidence", runId, "index.json"), "utf8"),
    );
    const evidencePath = join(cwd, ".agent-qa", "evidence", runId, index.items[0].file);
    await writeFile(evidencePath, `${await readFile(evidencePath, "utf8")} `);
    const result = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(result.result, "NEEDS REVIEW");
    assert.equal(result.evidence.valid, false);
    assert.ok(result.reasons.some((reason) => /Evidence integrity check failed/.test(reason)));
  });

  await t.test("tampered evidence index or missing index hash", async (st) => {
    const { cwd, runId } = await createPassingFixture(st);
    const indexPath = join(cwd, ".agent-qa", "evidence", runId, "index.json");
    await writeFile(indexPath, `${await readFile(indexPath, "utf8")} `);
    const tamperedIndex = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(tamperedIndex.result, "NEEDS REVIEW");
    assert.ok(
      tamperedIndex.reasons.some((reason) => /Evidence index hash does not match/.test(reason)),
    );
    const runPath = join(cwd, ".agent-qa", "verification-runs", runId, "run.json");
    const run = JSON.parse(await readFile(runPath, "utf8"));
    delete run.evidenceIndexHash;
    await writeJson(runPath, run);
    const missingHash = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(missingHash.result, "NEEDS REVIEW");
    assert.ok(
      missingHash.reasons.some((reason) => /no valid evidence index hash/i.test(reason)),
    );
  });

  await t.test("tampered workspace context file", async (st) => {
    const { cwd, runId } = await createPassingFixture(st);
    const contextPath = runContextPath(cwd, runId);
    await writeFile(contextPath, `${await readFile(contextPath, "utf8")} `);
    const result = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(result.result, "NEEDS REVIEW");
    assert.equal(result.evidence.contextHashValid, false);
    assert.ok(result.reasons.some((reason) => /Workspace context file hash/.test(reason)));
  });

  await t.test("tampered plan file", async (st) => {
    const { cwd, runId } = await createPassingFixture(st);
    const planPath = runPlanPath(cwd, runId);
    await writeFile(planPath, `${await readFile(planPath, "utf8")} `);
    const result = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(result.result, "NEEDS REVIEW");
    assert.ok(result.reasons.some((reason) => /Plan file hash does not match/.test(reason)));
  });

  await t.test("tampered requirement snapshot", async (st) => {
    const { cwd, runId } = await createPassingFixture(st);
    const snapshotPath = runSnapshotPath(cwd, runId);
    await writeFile(snapshotPath, `${await readFile(snapshotPath, "utf8")} `);
    const result = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(result.result, "NEEDS REVIEW");
    assert.ok(
      result.reasons.some((reason) => /Requirement snapshot hash does not match/.test(reason)),
    );
  });

  await t.test("tampered approved requirement set and missing approval", async (st) => {
    const { cwd } = await createPassingFixture(st);
    const requirementPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
    await writeFile(requirementPath, `${await readFile(requirementPath, "utf8")} `);
    const changed = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(changed.result, "NEEDS REVIEW");
    assert.ok(changed.reasons.some((reason) => /changed after approval|does not match/i.test(reason)));
    await unlink(join(requirementsDirectory(cwd), `${taskId}.v1.approval.json`));
    const missing = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(missing.result, "NEEDS REVIEW");
    assert.ok(missing.reasons.some((reason) => /approval record/i.test(reason)));
  });

  await t.test("tampered verdict summary and flipped failing verdict", async (st) => {
    const passing = await createPassingFixture(st);
    const verdictPath = runVerdictsPath(passing.cwd, passing.runId);
    const verdicts = JSON.parse(await readFile(verdictPath, "utf8"));
    verdicts.summary.pass = 0;
    await writeJson(verdictPath, verdicts);
    const mismatch = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], passing.cwd).stdout,
    );
    assert.equal(mismatch.result, "NEEDS REVIEW");
    assert.ok(
      mismatch.reasons.some((reason) => /Verdict summary does not match/.test(reason)),
    );

    await st.test("failing evidence cannot be rewritten into COMPLETE by editing verdicts", async (st2) => {
      const setup = await setupProject(st2);
      approveProject(setup.cwd);
      await unlink(join(setup.cwd, "README.md"));
      const failed = await createRun(setup.cwd);
      assert.equal(failed.executed.verdicts.overallResult, "FAIL");
      const failedVerdictPath = runVerdictsPath(setup.cwd, failed.runId);
      const document = JSON.parse(await readFile(failedVerdictPath, "utf8"));
      const verdict = document.verdicts.find((entry) => entry.requirementId === "REQ-001");
      verdict.verdict = "PASS";
      verdict.criteria[0].outcome = "pass";
      verdict.scope.allCriteriaVerified = true;
      document.summary = { total: 1, pass: 1, fail: 0, needsReview: 0, notTested: 0 };
      document.overallResult = "PASS";
      await writeJson(failedVerdictPath, document);
      const tampered = JSON.parse(
        execute(["verify", "completion", taskId, "--json"], setup.cwd).stdout,
      );
      assert.equal(tampered.result, "NEEDS REVIEW");
      assert.ok(
        tampered.reasons.some((reason) => /does not support the passing outcome/.test(reason)),
      );
    });
  });

  await t.test("newer approved requirement version makes the run stale", async (st) => {
    const { cwd, set } = await createPassingFixture(st);
    const versionTwo = {
      ...set,
      version: 2,
      approvedAt: null,
      status: "draft",
    };
    await writeJson(join(requirementsDirectory(cwd), `${taskId}.v2.json`), versionTwo);
    const approve = execute(["requirements", "approve", taskId], cwd);
    assert.equal(approve.status, 0, approve.stderr);
    const result = JSON.parse(
      execute(["verify", "completion", taskId, "--json"], cwd).stdout,
    );
    assert.equal(result.result, "NEEDS REVIEW");
    assert.ok(
      result.reasons.some((reason) => /latest approved requirement set is version 2/.test(reason)),
    );
  });
});

test("completion trace links original and follow-up prompts, criterion results, and Git changes", async (t) => {
  const followUp = {
    id: "prompt-followup-1",
    text: "Add the follow-up section.",
    timestamp: "2026-12-22T09:10:00.000Z",
    promptId: "agent-followup-1",
    turnId: null,
    dedupeKey: null,
  };
  const setup = await setupProject(t, {
    followUps: [followUp],
    files: {
      "README.md": "# Demo\nOriginal feature and follow-up feature.\n",
      "FOLLOWUP.md": "Follow-up content.\n",
    },
    requirements: [
      makeRequirement("REQ-ORIGINAL", "The README exists.", ["The file `README.md` exists."]),
      makeRequirement(
        "REQ-FOLLOWUP",
        "The follow-up file exists.",
        ["The file `FOLLOWUP.md` exists."],
        {
          source: {
            type: "follow-up",
            promptId: "prompt-followup-1",
            followUpIndex: 1,
            quote: "Add the follow-up section.",
          },
        },
      ),
    ],
  });
  approveProject(setup.cwd);

  let gitContext = null;
  if (gitIsAvailable()) {
    await writeProjectFile(setup.cwd, ".gitignore", ".agent-qa/\n");
    runGit(setup.cwd, ["init", "-q"]);
    runGit(setup.cwd, ["config", "user.email", "qa@example.test"]);
    runGit(setup.cwd, ["config", "user.name", "Veriqo Test"]);
    runGit(setup.cwd, ["add", ".gitignore", "README.md", "FOLLOWUP.md"]);
    runGit(setup.cwd, ["commit", "-qm", "initial"]);
    await writeFile(join(setup.cwd, "README.md"), "# Demo\nOriginal feature and follow-up feature.\nEdited.\n");
    await writeProjectFile(setup.cwd, "agent-added.txt", "agent change\n");
    gitContext = {
      commit: runGit(setup.cwd, ["rev-parse", "HEAD"]),
      branch: runGit(setup.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    };
  }

  const run = await createRun(setup.cwd, "2026-12-22T10:00:00.000Z");
  assert.equal(run.executed.verdicts.overallResult, VERDICTS.PASS);
  const result = JSON.parse(
    execute(["verify", "completion", taskId, "--json"], setup.cwd).stdout,
  );
  assert.equal(result.result, "COMPLETE");
  assert.equal(result.trace.sourcePrompts.length, 2);
  assert.equal(result.trace.sourcePrompts[0].type, "original-prompt");
  assert.equal(result.trace.sourcePrompts[0].text, "Build the requested completion feature.");
  assert.equal(result.trace.sourcePrompts[1].type, "follow-up");
  assert.equal(result.trace.sourcePrompts[1].followUpIndex, 1);
  assert.equal(result.trace.sourcePrompts[1].text, "Add the follow-up section.");
  const originalTrace = result.trace.requirements.find((entry) => entry.requirementId === "REQ-ORIGINAL");
  const followTrace = result.trace.requirements.find((entry) => entry.requirementId === "REQ-FOLLOWUP");
  assert.equal(originalTrace.source.promptId, "prompt-original");
  assert.equal(followTrace.source.type, "follow-up");
  assert.equal(followTrace.source.followUpIndex, 1);
  assert.equal(followTrace.source.quote, "Add the follow-up section.");
  assert.equal(followTrace.criteria[0].outcome, "pass");
  assert.ok(followTrace.criteria[0].evidenceIds[0].startsWith("EV-"));
  assert.ok(followTrace.evidenceIds[0].startsWith("EV-"));

  const text = execute(["verify", "completion", taskId], setup.cwd);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Original prompt \(prompt prompt-original/);
  assert.match(text.stdout, /Follow-up 1 \(prompt prompt-followup-1/);
  assert.match(text.stdout, /Add the follow-up section\./);
  assert.match(text.stdout, /Criterion 1 \[pass, file-inspection\]/);

  if (gitContext) {
    assert.equal(result.trace.gitChanges.available, true);
    assert.equal(result.trace.gitChanges.commit, gitContext.commit);
    assert.equal(result.trace.gitChanges.branch, gitContext.branch);
    assert.ok(result.trace.gitChanges.changed.includes("README.md"));
    assert.ok(result.trace.gitChanges.untracked.includes("agent-added.txt"));
    assert.equal(JSON.stringify(result.trace.gitChanges).includes("Edited."), false);
    assert.match(text.stdout, /Commit:/);
    assert.match(text.stdout, /Changed paths:.*README\.md/);
    assert.match(text.stdout, /Untracked paths:.*agent-added\.txt/);
    const reportMarkdown = await readFile(
      join(setup.cwd, ".agent-qa", "reports", `${run.runId}.md`),
      "utf8",
    );
    assert.match(reportMarkdown, /Source:\*\* follow-up 1/);
    assert.match(reportMarkdown, /Changed paths:\*\* 1/);
    assert.match(reportMarkdown, /agent-added\.txt/);
  } else {
    t.diagnostic("Git is not installed; real Git traceability was skipped.");
  }
});

test("verify completion CLI validates arguments, is read-only, and reports errors clearly", async (t) => {
  const { cwd, runId } = await createPassingFixture(t);
  const help = execute(["verify", "--help"], cwd);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /completion <task-id> \[--json\]/);
  const topHelp = execute(["--help"], cwd);
  assert.match(topHelp.stdout, /verify completion <task-id>/);
  assert.equal(execute(["verify", "completion"], cwd).status, 1);
  assert.match(execute(["verify", "completion"], cwd).stderr, /Usage: veriqo verify completion/);
  assert.equal(execute(["verify", "completion", taskId, "--bogus"], cwd).status, 1);
  assert.equal(execute(["verify", "completion", taskId, "extra"], cwd).status, 1);
  const missingTask = execute(["verify", "completion", "task-missing"], cwd);
  assert.equal(missingTask.status, 1);
  assert.match(missingTask.stderr, /Task not found: task-missing/);

  const uninitialized = await tempDir(t);
  const notInitialized = execute(["verify", "completion", taskId], uninitialized);
  assert.equal(notInitialized.status, 1);
  assert.match(notInitialized.stderr, /not initialized/);

  const before = await readTree(cwd);
  const checked = execute(["verify", "completion", taskId], cwd);
  assert.equal(checked.status, 0, checked.stderr);
  const after = await readTree(cwd);
  assert.deepEqual(after, before);
  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true);
  const evidenceDir = await readdir(join(cwd, ".agent-qa", "verification-runs"));
  assert.equal(evidenceDir.filter((name) => name.startsWith("run-")).length, 1);
});
