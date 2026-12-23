import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import {
  evidenceDirectory,
  verifyEvidenceIntegrity,
} from "../src/verification/evidence.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapBrowserRecipe,
  mapProjectTest,
} from "../src/verification/service.js";
import {
  readRunPlan,
  readRunVerdicts,
  readVerificationRun,
  runContextPath,
  runEvidenceIndexPath,
  runFilePath,
  runPlanPath,
  runReportPath,
  runSnapshotPath,
  runVerdictsPath,
} from "../src/verification/store.js";
import {
  compareWorkspaceInventories,
  collectWorkspaceState,
  unavailableWorkspaceChanges,
} from "../src/verification/workspace/snapshot.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-65555555-6555-4555-8555-655555555555";

function execute(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8" });
}

async function tempDir(t, prefix = "agent-qa-reverification-") {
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

function makeTask() {
  return {
    schemaVersion: 1,
    id: taskId,
    project: { name: "Re-verification App", directory: "/tmp/reverification-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-reverification",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-22T09:00:00.000Z",
    updatedAt: "2026-12-22T09:05:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: "Build the requested re-verification feature.",
      timestamp: "2026-12-22T09:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps: [],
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
      quote: "Build the requested re-verification feature.",
    },
    classification: "explicit",
    acceptanceCriteria,
    verificationApproach: "Run the mapped checks and inspect evidence.",
    priority: "high",
    assumptions: [],
    ambiguity: null,
    missingInformation: null,
    ...extra,
  };
}

function makeSet(cwd, requirements) {
  return {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "Re-verification App", directory: resolve(cwd) },
    extractedAt: "2026-12-22T09:30:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements,
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
}

async function setupProject(t, { requirements = null, files = {}, packageJson = null } = {}) {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  const task = makeTask();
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
          name: "Re-verification App",
          root: cwd,
          setup: {
            languages: ["JavaScript"],
            manifests: packageJson ? ["package.json"] : [],
            packageManager: null,
            scripts: {},
          },
        },
        codingAgent: { name: "Claude Code", source: "user" },
        developmentServer: { command: null, source: "not provided" },
      },
      null,
      2,
    )}\n`,
  );
  if (packageJson !== null) {
    await writeProjectFile(cwd, "package.json", `${JSON.stringify(packageJson, null, 2)}\n`);
  }
  const chosenFiles = {
    "README.md": "# Demo\nVerified README content.\n",
    ...files,
  };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }
  const chosenRequirements = requirements ?? [
    makeRequirement("REQ-001", "The README file exists.", ["The file `README.md` exists."]),
  ];
  const set = makeSet(cwd, chosenRequirements);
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

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function directoryTree(root, base = root, result = {}) {
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = join(base, entry.name);
    const relativePath = fullPath.slice(root.length + 1).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      result[relativePath] = "directory";
      await directoryTree(root, fullPath, result);
    } else if (entry.isFile()) {
      const buffer = await readFile(fullPath);
      result[relativePath] = createHash("sha256").update(buffer).digest("hex");
    }
  }
  return result;
}

async function runIds(cwd) {
  try {
    return (await readdir(join(cwd, ".agent-qa", "verification-runs"))).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function planRun(cwd, time = "2026-12-22T10:00:00.000Z", options = {}) {
  return createVerificationPlan({
    cwd,
    taskId,
    now: () => new Date(time),
    ...options,
  });
}

async function executeRun(cwd, runId, time = "2026-12-22T10:00:00.000Z", options = {}) {
  return executeVerificationRun({
    cwd,
    runId,
    now: () => new Date(time),
    ...options,
  });
}

function simpleRecipe() {
  return {
    steps: [
      { action: "goto", path: "/" },
      { action: "expect-visible", locator: { role: "heading", name: "Demo" } },
    ],
  };
}

function browserSettings() {
  return {
    engine: "playwright",
    browser: "chromium",
    server: { mode: "managed", readinessTimeoutMs: 45000 },
    baseUrl: "http://127.0.0.1:4173/",
    timeoutMs: 45000,
  };
}

async function setBrowserSettings(cwd, runId, browser) {
  const planPath = runPlanPath(cwd, runId);
  const plan = await readJson(planPath);
  plan.browser = browser;
  await writeJson(planPath, plan);
}

test("workspace inventory is metadata-only and compares added, modified, and removed files", async (t) => {
  const cwd = await tempDir(t);
  const readmeContent = "alpha-content-marker\n";
  const secretContent = "ENV-SECRET-VALUE-REVERIFY";
  await writeProjectFile(cwd, "README.md", readmeContent);
  await writeProjectFile(cwd, "src/app.js", "export const answer = 42;\n");
  await writeProjectFile(cwd, ".env", `TOKEN=${secretContent}\n`);
  await writeProjectFile(cwd, "node_modules/pkg/index.js", "dependency content\n");
  await writeProjectFile(cwd, ".agent-qa/private.json", "private task content\n");

  const source = await collectWorkspaceState({ cwd });
  assert.equal(source.complete, true);
  assert.deepEqual(
    source.inventory.map((entry) => entry.path),
    ["README.md", "src/app.js"],
  );
  const readmeEntry = source.inventory.find((entry) => entry.path === "README.md");
  assert.equal(readmeEntry.size, Buffer.byteLength(readmeContent, "utf8"));
  assert.equal(
    readmeEntry.sha256,
    createHash("sha256").update(readmeContent, "utf8").digest("hex"),
  );
  assert.deepEqual(Object.keys(readmeEntry).sort(), ["path", "sha256", "size"]);
  const sourceText = JSON.stringify(source);
  assert.equal(sourceText.includes(readmeContent), false);
  assert.equal(sourceText.includes(secretContent), false);
  assert.equal(sourceText.includes(".env"), false);
  assert.equal(sourceText.includes("node_modules"), false);
  assert.equal(sourceText.includes(".agent-qa"), false);

  await writeProjectFile(cwd, "README.md", "bravo-content-marker\n");
  await writeProjectFile(cwd, "docs/new.md", "new file content\n");
  await unlink(join(cwd, "src", "app.js"));
  await writeProjectFile(cwd, ".env", "TOKEN=CHANGED-SECRET-MARKER\n");
  const current = await collectWorkspaceState({ cwd });
  const changes = compareWorkspaceInventories(source, current);
  assert.equal(changes.status, "available");
  assert.equal(changes.complete, true);
  assert.deepEqual(changes.added, ["docs/new.md"]);
  assert.deepEqual(changes.modified, ["README.md"]);
  assert.deepEqual(changes.removed, ["src/app.js"]);
  assert.deepEqual(changes.counts, { added: 1, modified: 1, removed: 1, unchanged: 0 });
  assert.equal(changes.truncated, false);
  assert.equal(changes.reasons.length, 0);
  const changeText = JSON.stringify(changes);
  assert.equal(changeText.includes("bravo-content-marker"), false);
  assert.equal(changeText.includes("CHANGED-SECRET-MARKER"), false);
});

test("inventory comparison handles incomplete scans, missing inventories, limits, and truncation", async (t) => {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, "a.txt", "1234567890");
  await writeProjectFile(cwd, "b.txt", "abcdefghij");
  const source = await collectWorkspaceState({ cwd });
  await writeProjectFile(cwd, "c.txt", "third");
  await writeProjectFile(cwd, "d.txt", "fourth");
  const current = await collectWorkspaceState({ cwd });

  const capped = compareWorkspaceInventories(source, current, { maxListedPaths: 1 });
  assert.equal(capped.status, "available");
  assert.equal(capped.counts.added, 2);
  assert.equal(capped.added.length, 1);
  assert.equal(capped.truncated, true);
  assert.equal(capped.limits.maxListedPaths, 1);

  const limitedCurrent = await collectWorkspaceState({ cwd, limits: { maxFileBytes: 1 } });
  assert.equal(limitedCurrent.complete, false);
  const incomplete = compareWorkspaceInventories(source, limitedCurrent);
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.sourceFingerprint, source.fingerprint);
  assert.equal(incomplete.currentFingerprint, limitedCurrent.fingerprint);
  assert.ok(
    incomplete.reasons.some((reason) => /current workspace scan was incomplete/.test(reason)),
  );
  assert.ok(incomplete.reasons.some((reason) => /file-size-limit/.test(reason)));

  const limitedSource = await collectWorkspaceState({ cwd, limits: { maxFiles: 1 } });
  const bothIncomplete = compareWorkspaceInventories(limitedSource, limitedCurrent);
  assert.equal(bothIncomplete.status, "incomplete");
  assert.ok(
    bothIncomplete.reasons.some((reason) => /source verified workspace scan was incomplete/.test(reason)),
  );
  assert.ok(
    bothIncomplete.reasons.some((reason) => /current workspace scan was incomplete/.test(reason)),
  );

  const legacy = { ...source };
  delete legacy.inventory;
  const noInventory = compareWorkspaceInventories(legacy, current);
  assert.equal(noInventory.status, "unavailable");
  assert.equal(noInventory.complete, false);
  assert.ok(noInventory.reasons.some((reason) => /no file inventory|older Agent QA version/.test(reason)));

  const invalidInventory = { ...source, inventory: "not-an-array" };
  assert.equal(compareWorkspaceInventories(invalidInventory, current).status, "unavailable");
  assert.equal(compareWorkspaceInventories(source, null).status, "unavailable");
  const explicitUnavailable = unavailableWorkspaceChanges("custom reason");
  assert.equal(explicitUnavailable.status, "unavailable");
  assert.deepEqual(explicitUnavailable.reasons, ["custom reason"]);
});

test("plan reuse keeps valid methods, test mappings, browser recipes, timeouts, and server settings", async (t) => {
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-FILE", "The README file exists.", ["The file `README.md` exists."]),
      makeRequirement("REQ-TEST", "The z test passes.", ["The z feature test passes."]),
      makeRequirement("REQ-BROWSER", "The page shows a heading.", ["The page shows heading Demo."]),
      makeRequirement("REQ-MANUAL", "The page looks correct.", ["The page looks correct."]),
    ],
    files: {
      "test/z.test.mjs": `import { test } from "node:test";\ntest("z passes", () => {});\n`,
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const browser = browserSettings();
  await setBrowserSettings(cwd, source.runId, browser);
  const initialPlan = (await readRunPlan(cwd, source.runId)).data;
  const oldTestCandidate = initialPlan.testCatalog.find(
    (entry) => entry.testFile === "test/z.test.mjs",
  );
  assert.ok(oldTestCandidate);
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: oldTestCandidate.id,
    timeoutMs: 45000,
    additionalEnv: ["QA_TEST_FLAG"],
  });
  await mapBrowserRecipe({
    cwd,
    runId: source.runId,
    requirementId: "REQ-BROWSER",
    criterionNumber: 1,
    recipe: simpleRecipe(),
    timeoutMs: 25000,
  });
  const sourcePlanText = await readFile(runPlanPath(cwd, source.runId), "utf8");
  const sourcePlanHash = createHash("sha256").update(sourcePlanText, "utf8").digest("hex");
  const sourcePlan = JSON.parse(sourcePlanText);
  const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

  await writeProjectFile(
    cwd,
    "test/a.test.mjs",
    `import { test } from "node:test";\ntest("a passes", () => {});\n`,
  );
  const planned = await planRun(cwd, "2026-12-22T10:05:00.000Z", {
    fromRunId: source.runId,
  });
  assert.notEqual(planned.runId, source.runId);
  assert.equal(planned.run.status, "planned");
  assert.equal(planned.run.planHash, null);
  assert.equal(planned.run.overallResult, null);
  assert.equal(planned.run.derivedFrom.sourceRunId, source.runId);
  assert.equal(planned.run.derivedFrom.sourcePlanHash, sourcePlanHash);

  const plan = planned.plan;
  assert.equal(plan.derivedFrom.sourceRunId, source.runId);
  assert.equal(plan.derivedFrom.sourcePlanHash, sourcePlanHash);
  assert.equal(plan.derivedFrom.sourceTaskId, taskId);
  assert.equal(plan.derivedFrom.sourceRequirementSetVersion, 1);
  assert.equal(plan.mappingReview.dropped.length, 0);
  assert.equal(plan.mappingReview.preserved.length, 4);
  assert.deepEqual(plan.mappingReview.summary, { preserved: 4, dropped: 0 });
  assert.match(plan.derivedFrom.workspaceChanges.reasons.join(" "), /no workspace context file|older/i);

  const byId = Object.fromEntries(plan.requirements.map((entry) => [entry.requirementId, entry]));
  assert.equal(byId["REQ-FILE"].method, VERIFICATION_METHODS.FILE_INSPECTION);
  assert.equal(byId["REQ-FILE"].criteria[0].checks[0].path, "README.md");
  assert.equal(byId["REQ-TEST"].method, VERIFICATION_METHODS.PROJECT_TESTS);
  const testCheck = byId["REQ-TEST"].criteria[0].checks[0];
  const newTestCandidate = plan.testCatalog.find((entry) => entry.id === testCheck.testId);
  assert.ok(newTestCandidate);
  assert.equal(newTestCandidate.testFile, "test/z.test.mjs");
  assert.notEqual(testCheck.testId, oldTestCandidate.id);
  assert.equal(newTestCandidate.command.timeoutMs, 45000);
  assert.deepEqual(testCheck.additionalEnv, ["QA_TEST_FLAG"]);
  assert.equal(byId["REQ-BROWSER"].method, VERIFICATION_METHODS.BROWSER);
  assert.deepEqual(plan.browser, browser);
  assert.deepEqual(byId["REQ-BROWSER"].criteria[0].checks[0].recipe, simpleRecipe());
  assert.equal(byId["REQ-BROWSER"].criteria[0].checks[0].timeoutMs, 25000);
  assert.equal(byId["REQ-MANUAL"].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.deepEqual(byId["REQ-MANUAL"].criteria[0].checks, []);
  assert.ok(
    plan.mappingReview.preserved.some(
      (entry) =>
        entry.requirementId === "REQ-TEST" &&
        entry.sourceTestId === oldTestCandidate.id &&
        entry.testId === testCheck.testId,
    ),
  );

  assert.deepEqual(
    (await readdir(join(cwd, ".agent-qa", "verification-runs", planned.runId))).sort(),
    ["plan.json", "requirements.snapshot.json", "run.json"],
  );
  await assert.rejects(readdir(join(cwd, ".agent-qa", "evidence", planned.runId)), {
    code: "ENOENT",
  });
  await assert.rejects(readdir(join(cwd, ".agent-qa", "reports")), { code: "ENOENT" });
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceTree,
  );

  const shown = execute(["verify", "show", planned.runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Re-verification source:/);
  assert.match(shown.stdout, new RegExp(`Source run: ${source.runId}`));
  assert.match(shown.stdout, new RegExp(`Source plan hash: ${sourcePlanHash}`));
  assert.match(shown.stdout, /Preserved mappings: 4/);
  assert.match(shown.stdout, /Dropped mappings: 0/);
  assert.match(shown.stdout, /Workspace changes since source run: unavailable/);
  assert.match(shown.stdout, /No file contents were stored\./);
  assert.deepEqual(sourcePlan.requirements[0].criteria[0].checks[0].path, "README.md");

  const verifyHelp = execute(["verify", "--help"], cwd);
  assert.equal(verifyHelp.status, 0, verifyHelp.stderr);
  assert.match(verifyHelp.stdout, /plan <task-id> \[--from <run-id>\]/);
  const topHelp = execute(["--help"], cwd);
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /verify plan <task-id> \[--from <run-id>\]/);
});

test("CLI verify plan --from reports file-level changes and creates a fresh passing plan", async (t) => {
  const setup = await setupProject(t, {
    files: {
      "README.md": "# Demo\nOriginal README.\n",
      "src/app.js": "export const answer = 42;\n",
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const sourceRun = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z");
  assert.equal(sourceRun.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(execute(["verify", "completion", taskId], cwd).status, 0);
  const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

  const changedReadme = "# Demo\nChanged README content.\n";
  await writeProjectFile(cwd, "README.md", changedReadme);
  await writeProjectFile(cwd, "new.txt", "new file after verification\n");
  await unlink(join(cwd, "src", "app.js"));

  const planned = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /Re-verification source:/);
  assert.match(planned.stdout, new RegExp(`Source run: ${source.runId}`));
  assert.match(planned.stdout, /Workspace changes since source run: added 1, modified 1, removed 1, unchanged 0\./);
  assert.match(planned.stdout, /Added files:\n\s+- new\.txt/);
  assert.match(planned.stdout, /Modified files:\n\s+- README\.md/);
  assert.match(planned.stdout, /Removed files:\n\s+- src\/app\.js/);
  assert.match(planned.stdout, /No file contents were stored\./);
  assert.equal(planned.stdout.includes("Changed README content."), false);
  const match = planned.stdout.match(/Verification run planned: (run-[A-Za-z0-9-]+)/);
  assert.ok(match, planned.stdout);

  const newPlan = (await readRunPlan(cwd, match[1])).data;
  assert.equal(newPlan.derivedFrom.workspaceChanges.status, "available");
  assert.deepEqual(newPlan.derivedFrom.workspaceChanges.added, ["new.txt"]);
  assert.deepEqual(newPlan.derivedFrom.workspaceChanges.modified, ["README.md"]);
  assert.deepEqual(newPlan.derivedFrom.workspaceChanges.removed, ["src/app.js"]);
  assert.equal(
    newPlan.derivedFrom.sourcePlanHash,
    createHash("sha256")
      .update(await readFile(runPlanPath(cwd, source.runId), "utf8"), "utf8")
      .digest("hex"),
  );
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceTree,
  );

  const executed = await executeRun(cwd, match[1], "2026-12-22T10:30:00.000Z");
  assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 0, completion.stderr);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "COMPLETE");
  assert.equal(result.latestCompletedRun.id, match[1]);
});

test("changed test catalog drops missing mappings with clear reasons and falls back safely", async (t) => {
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-TEST", "The old test passes.", ["The old feature test passes."]),
    ],
    files: {
      "test/old.test.mjs": `import { test } from "node:test";\ntest("old passes", () => {});\n`,
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const oldCandidate = source.plan.testCatalog.find(
    (entry) => entry.testFile === "test/old.test.mjs",
  );
  assert.ok(oldCandidate);
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: oldCandidate.id,
  });
  const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));
  await unlink(join(cwd, "test", "old.test.mjs"));

  const planned = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /Dropped mappings: 1/);
  assert.match(planned.stdout, new RegExp(`test ${oldCandidate.id}`));
  assert.match(planned.stdout, /No newly discovered test has the same test identity and command/);
  assert.match(planned.stdout, /Criterion falls back to manual-review\./);
  assert.match(planned.stdout, /No file contents were stored\./);
  const match = planned.stdout.match(/Verification run planned: (run-[A-Za-z0-9-]+)/);
  assert.ok(match, planned.stdout);

  const newPlan = (await readRunPlan(cwd, match[1])).data;
  assert.equal(newPlan.mappingReview.dropped.length, 1);
  const dropped = newPlan.mappingReview.dropped[0];
  assert.equal(dropped.requirementId, "REQ-TEST");
  assert.equal(dropped.criterionIndex, 0);
  assert.equal(dropped.sourceTestId, oldCandidate.id);
  assert.equal(dropped.fallbackMethod, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.match(dropped.reason, /No newly discovered test has the same test identity and command/);
  const criterion = newPlan.requirements[0].criteria[0];
  assert.equal(criterion.method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.deepEqual(criterion.checks, []);

  const executed = await executeRun(cwd, match[1], "2026-12-22T10:30:00.000Z");
  assert.equal(executed.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
  assert.equal(executed.report.derivedFrom.sourceRunId, source.runId);
  assert.equal(executed.report.mappingReview.dropped.length, 1);
  assert.match(executed.markdown, /## Re-verification source/);
  assert.match(executed.markdown, /No newly discovered test has the same test identity and command/);
  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "NEEDS REVIEW");
  assert.ok(result.reasons.some((reason) => /REQ-TEST needs review/.test(reason)));
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceTree,
  );
});

test("partial test catalog changes preserve surviving mappings and drop only unmatched ones", async (t) => {
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-TEST", "Both tests pass.", ["The feature tests pass."]),
    ],
    files: {
      "test/a.test.mjs": `import { test } from "node:test";\ntest("a passes", () => {});\n`,
      "test/b.test.mjs": `import { test } from "node:test";\ntest("b passes", () => {});\n`,
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const aCandidate = source.plan.testCatalog.find(
    (entry) => entry.testFile === "test/a.test.mjs",
  );
  const bCandidate = source.plan.testCatalog.find(
    (entry) => entry.testFile === "test/b.test.mjs",
  );
  assert.ok(aCandidate && bCandidate);
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: aCandidate.id,
  });
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: bCandidate.id,
  });
  await unlink(join(cwd, "test", "b.test.mjs"));

  const planned = await planRun(cwd, "2026-12-22T10:05:00.000Z", {
    fromRunId: source.runId,
  });
  const plan = planned.plan;
  assert.equal(plan.mappingReview.dropped.length, 1);
  assert.equal(plan.mappingReview.dropped[0].sourceTestId, bCandidate.id);
  assert.ok(
    plan.mappingReview.preserved.some(
      (entry) =>
        entry.requirementId === "REQ-TEST" &&
        entry.sourceTestId === aCandidate.id &&
        typeof entry.testId === "string",
    ),
  );
  const criterion = plan.requirements[0].criteria[0];
  assert.equal(criterion.method, VERIFICATION_METHODS.PROJECT_TESTS);
  assert.equal(criterion.checks.length, 1);
  const kept = plan.testCatalog.find((entry) => entry.id === criterion.checks[0].testId);
  assert.equal(kept.testFile, "test/a.test.mjs");

  const executed = await executeRun(cwd, planned.runId, "2026-12-22T10:30:00.000Z", {
    authorizeTest: async () => ({ granted: true, mode: "callback" }),
  });
  assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 0, completion.stderr);
  assert.equal(JSON.parse(completion.stdout).result, "COMPLETE");
});

test("invalid source plans, invalid browser recipes, and incompatible requirements are rejected", async (t) => {
  await t.test("missing source run", async (st) => {
    const { cwd } = await setupProject(st);
    approveProject(cwd);
    const missing = "run-00000000-0000-0000-0000-000000000000";
    const result = execute(["verify", "plan", taskId, "--from", missing], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Verification run not found/);
  });

  await t.test("invalid project-test mapping in the source plan", async (st) => {
    const { cwd } = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-TEST", "The test passes.", ["The feature test passes."]),
      ],
      files: {
        "test/feature.test.mjs": `import { test } from "node:test";\ntest("passes", () => {});\n`,
      },
    });
    approveProject(cwd);
    const source = await planRun(cwd);
    const candidate = source.plan.testCatalog.find(
      (entry) => entry.testFile === "test/feature.test.mjs",
    );
    await mapProjectTest({
      cwd,
      runId: source.runId,
      requirementId: "REQ-TEST",
      criterionNumber: 1,
      testId: candidate.id,
    });
    const planPath = runPlanPath(cwd, source.runId);
    const plan = await readJson(planPath);
    plan.requirements[0].criteria[0].checks[0].testId = "TEST-9999";
    await writeJson(planPath, plan);
    const before = await runIds(cwd);
    const result = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source plan for run .* is not valid/i);
    assert.match(result.stderr, /testId must reference an entry in testCatalog/i);
    assert.deepEqual(await runIds(cwd), before);
  });

  await t.test("invalid browser recipe in the source plan", async (st) => {
    const { cwd } = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-BROWSER", "The page works.", ["The page shows Demo."]),
      ],
    });
    approveProject(cwd);
    const source = await planRun(cwd);
    await setBrowserSettings(cwd, source.runId, browserSettings());
    await mapBrowserRecipe({
      cwd,
      runId: source.runId,
      requirementId: "REQ-BROWSER",
      criterionNumber: 1,
      recipe: simpleRecipe(),
    });
    const planPath = runPlanPath(cwd, source.runId);
    const plan = await readJson(planPath);
    plan.requirements[0].criteria[0].checks[0].recipe.steps[0].path =
      "https://external.example/";
    await writeJson(planPath, plan);
    const before = await runIds(cwd);
    const result = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source plan for run .* is not valid/i);
    assert.match(result.stderr, /recipe|path/i);
    assert.deepEqual(await runIds(cwd), before);
  });

  await t.test("incompatible approved requirement version", async (st) => {
    const setup = await setupProject(st);
    const { cwd, set } = setup;
    approveProject(cwd);
    const source = await planRun(cwd);
    await writeJson(join(requirementsDirectory(cwd), `${taskId}.v2.json`), {
      ...set,
      version: 2,
      status: "draft",
      approvedAt: null,
    });
    const approve = execute(["requirements", "approve", taskId], cwd);
    assert.equal(approve.status, 0, approve.stderr);
    const before = await runIds(cwd);
    const result = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /latest approved requirement set is v2/i);
    assert.match(result.stderr, /Only a source run with the latest approved requirements can be reused/i);
    assert.deepEqual(await runIds(cwd), before);
  });

  await t.test("completed source plan hash mismatch", async (st) => {
    const setup = await setupProject(st);
    const { cwd } = setup;
    approveProject(cwd);
    const source = await planRun(cwd);
    const executed = await executeRun(cwd, source.runId);
    assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
    const planPath = runPlanPath(cwd, source.runId);
    await writeFile(planPath, `${await readFile(planPath, "utf8")} `);
    const before = await runIds(cwd);
    const result = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /plan file for source run .* does not match the plan hash/i);
    assert.deepEqual(await runIds(cwd), before);
  });
});

test("re-verification uses fresh evidence and fresh permissions, and completion stays strict", async (t) => {
  const counterDir = await tempDir(t, "agent-qa-reverify-counter-");
  const counterFile = join(counterDir, "runs.txt");
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-FILE", "The README file exists.", ["The file `README.md` exists."]),
      makeRequirement("REQ-TEST", "The feature test passes.", ["The feature test passes."]),
    ],
    files: {
      "README.md": "# Demo\nVerified README content.\n",
      "test/feature.test.mjs": `import { appendFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("feature passes", () => {\n  appendFileSync(${JSON.stringify(counterFile)}, "run\\n");\n});\n`,
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const candidate = source.plan.testCatalog.find(
    (entry) => entry.testFile === "test/feature.test.mjs",
  );
  assert.ok(candidate);
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: candidate.id,
  });
  let sourceAuthorizeCalls = 0;
  const sourceRun = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z", {
    authorizeTest: async () => {
      sourceAuthorizeCalls += 1;
      return { granted: true, mode: "callback" };
    },
  });
  assert.equal(sourceAuthorizeCalls, 1);
  assert.equal(sourceRun.verdicts.overallResult, VERDICTS.PASS);
  const sourceCompletion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(sourceCompletion.status, 0, sourceCompletion.stderr);
  assert.equal(JSON.parse(sourceCompletion.stdout).result, "COMPLETE");
  assert.equal((await readFile(counterFile, "utf8")).trim().split(/\r?\n/).length, 1);

  const sourceRunTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));
  const sourceEvidenceTree = await directoryTree(evidenceDirectory(cwd, source.runId));
  const sourceReportJson = await readFile(runReportPath(cwd, source.runId, "json"), "utf8");
  const sourceReportMarkdown = await readFile(runReportPath(cwd, source.runId, "md"), "utf8");

  await writeProjectFile(cwd, "README.md", "# Demo\nChanged after verification.\n");
  const stale = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).result, "NEEDS REVIEW");

  const firstReplan = await planRun(cwd, "2026-12-22T10:30:00.000Z", {
    fromRunId: source.runId,
  });
  assert.equal(firstReplan.plan.derivedFrom.workspaceChanges.status, "available");
  assert.deepEqual(firstReplan.plan.derivedFrom.workspaceChanges.modified, ["README.md"]);
  assert.deepEqual(firstReplan.plan.derivedFrom.workspaceChanges.added, []);
  assert.deepEqual(firstReplan.plan.derivedFrom.workspaceChanges.removed, []);
  const firstPlanText = await readFile(runPlanPath(cwd, firstReplan.runId), "utf8");
  assert.equal(firstPlanText.includes('"permission"'), false);
  assert.equal(firstPlanText.includes('"granted"'), false);
  assert.deepEqual(
    (await readdir(join(cwd, ".agent-qa", "verification-runs", firstReplan.runId))).sort(),
    ["plan.json", "requirements.snapshot.json", "run.json"],
  );
  await assert.rejects(readdir(evidenceDirectory(cwd, firstReplan.runId)), { code: "ENOENT" });
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceRunTree,
  );

  let deniedCalls = 0;
  const denied = await executeRun(cwd, firstReplan.runId, "2026-12-22T11:00:00.000Z", {
    authorizeTest: async () => {
      deniedCalls += 1;
      return { granted: false, mode: "callback" };
    },
  });
  assert.equal(deniedCalls, 1);
  assert.equal(denied.verdicts.overallResult, VERDICTS.NOT_TESTED);
  assert.equal((await readFile(counterFile, "utf8")).trim().split(/\r?\n/).length, 1);
  const deniedEvidence = await verifyEvidenceIntegrity(cwd, firstReplan.runId);
  assert.equal(deniedEvidence.valid, true);
  assert.equal(deniedEvidence.index.items[0].id, "EV-0001");
  assert.ok(
    Object.values(deniedEvidence.payloads).some(
      (payload) =>
        payload.method === VERIFICATION_METHODS.PROJECT_TESTS &&
        payload.data?.permission?.granted === false &&
        payload.data?.permission?.mode === "callback",
    ),
  );
  const deniedCompletion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(deniedCompletion.status, 1);
  assert.equal(JSON.parse(deniedCompletion.stdout).result, "NOT TESTED");
  assert.equal((await readFile(counterFile, "utf8")).trim().split(/\r?\n/).length, 1);
  assert.deepEqual(
    await directoryTree(evidenceDirectory(cwd, source.runId)),
    sourceEvidenceTree,
  );

  const secondReplan = await planRun(cwd, "2026-12-22T11:30:00.000Z", {
    fromRunId: source.runId,
  });
  let grantedCalls = 0;
  const secondRun = await executeRun(cwd, secondReplan.runId, "2026-12-22T12:00:00.000Z", {
    authorizeTest: async () => {
      grantedCalls += 1;
      return { granted: true, mode: "callback" };
    },
  });
  assert.equal(grantedCalls, 1);
  assert.equal(secondRun.verdicts.overallResult, VERDICTS.PASS);
  assert.equal((await readFile(counterFile, "utf8")).trim().split(/\r?\n/).length, 2);
  assert.equal(secondRun.evidenceIndex.items[0].id, "EV-0001");
  assert.ok(
    secondRun.report.derivedFrom.sourceRunId === source.runId,
  );
  assert.ok(secondRun.report.mappingReview.preserved.length >= 2);
  assert.equal(secondRun.report.derivedFrom.workspaceChanges.status, "available");
  assert.match(secondRun.markdown, /## Re-verification source/);
  assert.match(secondRun.markdown, new RegExp(source.runId));
  assert.match(secondRun.markdown, /No file contents were stored\./);
  assert.ok(
    secondRun.report.limitations.some((item) => /never reuses evidence, verdicts, reports, completion results, or permissions/.test(item)),
  );
  assert.ok(
    secondRun.report.limitations.some((item) => /file inventories.*relative paths, sizes, and hashes only/i.test(item)),
  );
  const secondReportText = await readFile(runReportPath(cwd, secondReplan.runId, "json"), "utf8");
  const secondReport = JSON.parse(secondReportText);
  assert.equal(
    JSON.stringify(secondReport.derivedFrom.workspaceChanges).includes(
      "Changed after verification.",
    ),
    false,
  );
  assert.equal(
    JSON.stringify(secondReport.workspace).includes("Changed after verification."),
    false,
  );

  const finalCompletion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(finalCompletion.status, 0, finalCompletion.stderr);
  const finalResult = JSON.parse(finalCompletion.stdout);
  assert.equal(finalResult.result, "COMPLETE");
  assert.equal(finalResult.latestCompletedRun.id, secondReplan.runId);
  assert.equal(finalResult.evidence.valid, true);
  const newContextText = await readFile(runContextPath(cwd, secondReplan.runId), "utf8");
  assert.equal(newContextText.includes("Verified README content."), false);
  assert.equal(newContextText.includes("Changed after verification."), false);
  assert.ok(newContextText.includes("README.md"));

  const shown = execute(["verify", "show", secondReplan.runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Re-verification source:/);
  assert.match(shown.stdout, new RegExp(`Source run: ${source.runId}`));
  assert.match(shown.stdout, /Preserved mappings:/);
  assert.match(shown.stdout, /No file contents were stored\./);

  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceRunTree,
  );
  assert.deepEqual(
    await directoryTree(evidenceDirectory(cwd, source.runId)),
    sourceEvidenceTree,
  );
  assert.equal(await readFile(runReportPath(cwd, source.runId, "json"), "utf8"), sourceReportJson);
  assert.equal(
    await readFile(runReportPath(cwd, source.runId, "md"), "utf8"),
    sourceReportMarkdown,
  );
  assert.equal(
    (await readVerificationRun(cwd, source.runId)).overallResult,
    VERDICTS.PASS,
  );
  assert.equal((await readRunVerdicts(cwd, source.runId)).data.overallResult, VERDICTS.PASS);
});

test("completion gives INCOMPLETE when a fresh reused run fails and keeps the old run", async (t) => {
  const setup = await setupProject(t);
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const sourceRun = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z");
  assert.equal(sourceRun.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(execute(["verify", "completion", taskId], cwd).status, 0);
  const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

  await unlink(join(cwd, "README.md"));
  const planned = await planRun(cwd, "2026-12-22T10:30:00.000Z", {
    fromRunId: source.runId,
  });
  assert.equal(planned.plan.derivedFrom.workspaceChanges.status, "available");
  assert.deepEqual(planned.plan.derivedFrom.workspaceChanges.removed, ["README.md"]);
  const failed = await executeRun(cwd, planned.runId, "2026-12-22T11:00:00.000Z");
  assert.equal(failed.verdicts.overallResult, VERDICTS.FAIL);

  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "INCOMPLETE");
  assert.equal(result.latestCompletedRun.id, planned.runId);
  assert.ok(result.reasons.some((reason) => /REQ-001 failed/.test(reason)));
  assert.equal((await readVerificationRun(cwd, source.runId)).overallResult, VERDICTS.PASS);
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceTree,
  );
});

test("incomplete workspace scans are reported during replan and block COMPLETE", async (t) => {
  const setup = await setupProject(t);
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
  const sourceRun = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z");
  assert.equal(sourceRun.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(execute(["verify", "completion", taskId], cwd).status, 0);
  const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

  await writeProjectFile(cwd, "large.bin", Buffer.alloc(2 * 1024 * 1024 + 1, 1));
  const planned = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /Workspace changes since source run: incomplete/);
  assert.match(planned.stdout, /current workspace scan was incomplete/);
  assert.match(planned.stdout, /file-size-limit/);
  const match = planned.stdout.match(/Verification run planned: (run-[A-Za-z0-9-]+)/);
  assert.ok(match, planned.stdout);
  const newPlan = (await readRunPlan(cwd, match[1])).data;
  assert.equal(newPlan.derivedFrom.workspaceChanges.status, "incomplete");
  assert.equal(newPlan.derivedFrom.workspaceChanges.complete, false);
  assert.ok(
    newPlan.derivedFrom.workspaceChanges.reasons.some((reason) => /file-size-limit/.test(reason)),
  );

  const executed = await executeRun(cwd, match[1], "2026-12-22T10:30:00.000Z");
  assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
  const completion = execute(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(completion.status, 1);
  const result = JSON.parse(completion.stdout);
  assert.equal(result.result, "NEEDS REVIEW");
  assert.ok(result.reasons.some((reason) => /incomplete|fingerprint is incomplete/i.test(reason)));
  assert.deepEqual(
    await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
    sourceTree,
  );
});

test("legacy runs without inventories or workspace context can still be reused safely", async (t) => {
  await t.test("run without a file inventory", async (st) => {
    const setup = await setupProject(st);
    const { cwd } = setup;
    approveProject(cwd);
    const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
    const executed = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z");
    assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);

    const contextPath = runContextPath(cwd, source.runId);
    const context = await readJson(contextPath);
    delete context.workspace.before.inventory;
    delete context.workspace.after.inventory;
    const contextText = `${JSON.stringify(context, null, 2)}\n`;
    await writeFile(contextPath, contextText);
    const contextHash = createHash("sha256").update(contextText, "utf8").digest("hex");
    const runPath = runFilePath(cwd, source.runId);
    const run = await readJson(runPath);
    run.contextHash = contextHash;
    await writeJson(runPath, run);
    const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

    const completion = execute(["verify", "completion", taskId, "--json"], cwd);
    assert.equal(completion.status, 0, completion.stderr);
    assert.equal(JSON.parse(completion.stdout).result, "COMPLETE");

    const planned = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
    assert.equal(planned.status, 0, planned.stderr);
    assert.match(planned.stdout, /Workspace changes since source run: unavailable/);
    assert.match(planned.stdout, /no file inventory/i);
    assert.match(planned.stdout, /No file contents were stored\./);
    const match = planned.stdout.match(/Verification run planned: (run-[A-Za-z0-9-]+)/);
    const newPlan = (await readRunPlan(cwd, match[1])).data;
    assert.equal(newPlan.derivedFrom.workspaceChanges.status, "unavailable");
    assert.equal(newPlan.derivedFrom.workspaceChanges.complete, false);
    assert.deepEqual(newPlan.derivedFrom.workspaceChanges.added, []);
    assert.deepEqual(newPlan.derivedFrom.workspaceChanges.modified, []);
    assert.deepEqual(newPlan.derivedFrom.workspaceChanges.removed, []);
    assert.ok(
      newPlan.derivedFrom.workspaceChanges.reasons.some((reason) => /no file inventory|older Agent QA version/i.test(reason)),
    );
    assert.deepEqual(
      await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
      sourceTree,
    );
  });

  await t.test("run without workspace context", async (st) => {
    const setup = await setupProject(st);
    const { cwd } = setup;
    approveProject(cwd);
    const source = await planRun(cwd, "2026-12-22T10:00:00.000Z");
    const executed = await executeRun(cwd, source.runId, "2026-12-22T10:00:00.000Z");
    assert.equal(executed.verdicts.overallResult, VERDICTS.PASS);
    await unlink(runContextPath(cwd, source.runId));
    const sourceTree = await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId));

    const planned = await planRun(cwd, "2026-12-22T10:05:00.000Z", {
      fromRunId: source.runId,
    });
    assert.equal(planned.plan.derivedFrom.workspaceChanges.status, "unavailable");
    assert.ok(
      planned.plan.derivedFrom.workspaceChanges.reasons.some((reason) => /no workspace context file/i.test(reason)),
    );
    assert.deepEqual(
      await directoryTree(join(cwd, ".agent-qa", "verification-runs", source.runId)),
      sourceTree,
    );
  });
});

test("reused plan remains invalid if a fresh mapping would be unsafe", async (t) => {
  const setup = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-TEST", "The test passes.", ["The feature test passes."]),
    ],
    files: {
      "test/feature.test.mjs": `import { test } from "node:test";\ntest("passes", () => {});\n`,
    },
  });
  const { cwd } = setup;
  approveProject(cwd);
  const source = await planRun(cwd);
  const candidate = source.plan.testCatalog.find(
    (entry) => entry.testFile === "test/feature.test.mjs",
  );
  await mapProjectTest({
    cwd,
    runId: source.runId,
    requirementId: "REQ-TEST",
    criterionNumber: 1,
    testId: candidate.id,
  });
  const planPath = runPlanPath(cwd, source.runId);
  const sourcePlan = await readJson(planPath);
  sourcePlan.requirements[0].criteria[0].checks[0].additionalEnv = ["1INVALID_ENV"];
  await writeJson(planPath, sourcePlan);
  const result = execute(["verify", "plan", taskId, "--from", source.runId], cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /source plan for run .* is not valid/i);
  assert.match(result.stderr, /additionalEnv/i);
});
