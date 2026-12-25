import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import {
  discoverProjectTests,
  packageManagerArgs,
} from "../src/verification/project-tests/discovery.js";
import {
  buildSpawnInvocation,
  buildTestEnvironment,
  resolveExecutableOnPath,
} from "../src/verification/project-tests/environment.js";
import { parseTapOutput } from "../src/verification/project-tests/results.js";
import { runTestProcess } from "../src/verification/project-tests/runner.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-33333333-3333-4333-8333-333333333333";

function execute(args, cwd, options = {}) {
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
}

async function tempDir(t, prefix = "agent-qa-project-tests-") {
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
    project: { name: "Project Tests App", directory: "/tmp/project-tests-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-project-tests",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:01:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: "Build the requested feature.",
      timestamp: "2026-12-21T10:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps: [],
    dedupeKeys: [],
    events: [{ type: "agent.turn-end", timestamp: "2026-12-21T10:01:00.000Z", hookEvent: "Stop" }],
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
      quote: "Build the requested feature.",
    },
    classification: "explicit",
    acceptanceCriteria,
    verificationApproach: "Run the mapped tests and inspect evidence.",
    priority: "medium",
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
    project: { name: "Project Tests App", directory: resolve(cwd) },
    extractedAt: "2026-12-21T11:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements,
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
}

async function setupProject(t, { requirements, files = {}, packageJson = null } = {}) {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  const task = makeTask();
  task.project.directory = resolve(cwd);
  await writeFile(join(cwd, ".agent-qa", "tasks", `${taskId}.json`), `${JSON.stringify(task, null, 2)}\n`);
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        project: {
          name: "Project Tests App",
          root: cwd,
          setup: { languages: ["JavaScript"], manifests: packageJson ? ["package.json"] : [], packageManager: null, scripts: {} },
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
  const chosenFiles = { "README.md": "# Demo\nHello from the project.\n", ...files };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }

  const directory = requirementsDirectory(cwd);
  await mkdir(directory, { recursive: true });
  const set = makeSet(cwd, requirements);
  await writeFile(
    join(directory, `${taskId}.v1.json`),
    `${JSON.stringify(set, null, 2)}\n`,
  );
  const approved = execute(["requirements", "approve", taskId], cwd);
  assert.equal(approved.status, 0, approved.stderr);
  return { cwd, set };
}

function planProject(cwd) {
  const result = execute(["verify", "plan", taskId], cwd);
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/Verification run planned: (run-[0-9a-f-]+)/);
  assert.ok(match, result.stdout);
  return { result, runId: match[1] };
}

function mapTest(cwd, runId, requirementId, criterionNumber, testId, options = {}) {
  const args = ["verify", "map", runId, requirementId, String(criterionNumber), testId];
  for (const envName of options.env ?? []) args.push("--env", envName);
  if (options.timeoutMs !== undefined) args.push("--timeout", String(options.timeoutMs));
  return execute(args, cwd);
}

function runProject(cwd, runId, options = {}) {
  return execute(
    ["verify", "run", runId, ...(options.args ?? [])],
    cwd,
    { input: options.input, env: options.env },
  );
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function runDir(cwd, runId) {
  return join(cwd, ".agent-qa", "verification-runs", runId);
}

function evidenceDir(cwd, runId) {
  return join(cwd, ".agent-qa", "evidence", runId);
}

function reportJsonPath(cwd, runId) {
  return join(cwd, ".agent-qa", "reports", `${runId}.json`);
}

function reportMarkdownPath(cwd, runId) {
  return join(cwd, ".agent-qa", "reports", `${runId}.md`);
}

async function readEvidencePayloads(cwd, runId) {
  const index = await readJsonFile(join(evidenceDir(cwd, runId), "index.json"));
  const payloads = {};
  for (const item of index.items) {
    payloads[item.id] = await readJsonFile(join(evidenceDir(cwd, runId), item.file));
  }
  return { index, payloads };
}

function candidateForFile(plan, testFile) {
  const catalog = plan.testCatalog ?? plan.candidates ?? [];
  return catalog.find(
    (entry) => entry.kind === "node-test-file" && entry.testFile === testFile,
  );
}

function candidateForScript(plan, script) {
  const catalog = plan.testCatalog ?? plan.candidates ?? [];
  return catalog.find(
    (entry) => entry.kind === "package-script" && entry.script === script,
  );
}

function passingTestSource(name = "adds numbers") {
  return `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\n\ntest(${JSON.stringify(name)}, () => {\n  writeFileSync("executed.marker", "ran");\n  assert.equal(1 + 1, 2);\n});\n`;
}

test("test discovery is read-only and identifies npm scripts, test files, and exact commands", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-RUNTIME", "Adding numbers works.", ["Adding numbers works."]),
    ],
    packageJson: {
      name: "discover-app",
      version: "1.0.0",
      packageManager: "npm@11.0.0",
      scripts: {
        pretest: "node -e \"require('node:fs').writeFileSync('pretest-ran.txt','yes')\"",
        test: "node --test test/calc.test.js",
        "test:unit": "node --test test/calc.test.js",
        build: "node -e \"require('node:fs').writeFileSync('build-ran.txt','yes')\"",
      },
    },
    files: {
      "test/calc.test.js": passingTestSource(),
      "tests/helper.js": "export function helper() { return true; }\n",
      "test/browser.test.ts": "// not runnable by the built-in Node runner\n",
    },
  });

  const discovered = execute(["verify", "discover", "--json"], cwd);
  assert.equal(discovered.status, 0, discovered.stderr);
  const discovery = JSON.parse(discovered.stdout);
  assert.equal(discovery.packageManager.name, "npm");
  assert.match(discovery.packageManager.source, /packageManager/);
  assert.deepEqual(
    discovery.scripts.map((script) => script.name),
    ["test", "test:unit"],
  );
  const testScript = discovery.scripts.find((script) => script.name === "test");
  assert.equal(testScript.lifecycleHooks.includes("pretest"), true);
  assert.equal(testScript.runnable, true);
  assert.equal(
    discovery.scripts.some((script) => script.name === "build" || script.name === "pretest"),
    false,
  );
  assert.ok(discovery.testFiles.some((file) => file.path === "test/calc.test.js" && file.runnable));
  assert.ok(discovery.testFiles.some((file) => file.path === "tests/helper.js" && file.runnable));
  const tsFile = discovery.testFiles.find((file) => file.path === "test/browser.test.ts");
  assert.equal(tsFile.runnable, false);

  const packageCandidate = discovery.candidates.find((entry) => entry.kind === "package-script" && entry.script === "test");
  assert.ok(packageCandidate);
  assert.deepEqual(packageCandidate.command, {
    executable: "npm",
    args: ["run", "test", "--ignore-scripts"],
    cwd: ".",
    timeoutMs: 120000,
  });
  assert.deepEqual(packageCandidate.skippedLifecycleHooks, ["pretest"]);
  const fileCandidate = candidateForFile(discovery, "test/calc.test.js");
  assert.ok(fileCandidate);
  assert.deepEqual(fileCandidate.command, {
    executable: process.execPath,
    args: ["--test", "--test-reporter=tap", "test/calc.test.js"],
    cwd: ".",
    timeoutMs: 60000,
  });

  for (const marker of ["executed.marker", "pretest-ran.txt", "build-ran.txt"]) {
    await assert.rejects(() => readFile(join(cwd, marker), "utf8"), (error) => error.code === "ENOENT");
  }
  const textDiscovery = execute(["verify", "discover"], cwd);
  assert.equal(textDiscovery.status, 0, textDiscovery.stderr);
  assert.match(textDiscovery.stdout, /Project test discovery \(read-only\)/);
  assert.match(textDiscovery.stdout, /No project commands were run/);
  assert.match(textDiscovery.stdout, /Executable:/);
  assert.match(textDiscovery.stdout, /Arguments:/);
  assert.match(textDiscovery.stdout, /Working directory: \. \(/);
  assert.match(textDiscovery.stdout, /Timeout: 60000 ms/);

  const planned = planProject(cwd);
  assert.match(planned.result.stdout, /Discovered test candidates: 4/);
  const planPath = join(runDir(cwd, planned.runId), "plan.json");
  const plan = await readJsonFile(planPath);
  assert.equal(plan.testDiscovery.readOnly, true);
  assert.equal(plan.testDiscovery.packageManager.name, "npm");
  const catalogFile = candidateForFile(plan, "test/calc.test.js");
  const catalogScript = candidateForScript(plan, "test");
  assert.ok(catalogFile && catalogScript);
  assert.deepEqual(catalogFile.command, {
    executable: process.execPath,
    args: ["--test", "--test-reporter=tap", "test/calc.test.js"],
    cwd: ".",
    timeoutMs: 60000,
  });
  assert.deepEqual(catalogScript.command, {
    executable: "npm",
    args: ["run", "test", "--ignore-scripts"],
    cwd: ".",
    timeoutMs: 120000,
  });
  const runtimeRequirement = plan.requirements.find((entry) => entry.requirementId === "REQ-RUNTIME");
  assert.equal(runtimeRequirement.method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(runtimeRequirement.criteria[0].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.deepEqual(runtimeRequirement.criteria[0].checks, []);

  const showPlanned = execute(["verify", "show", planned.runId], cwd);
  assert.equal(showPlanned.status, 0, showPlanned.stderr);
  assert.match(showPlanned.stdout, /Project test catalog:/);
  assert.match(showPlanned.stdout, /\[REQ-RUNTIME\] manual-review/);
  assert.match(showPlanned.stdout, /Working directory: \. \(/);
  assert.match(showPlanned.stdout, /Timeout: 60000 ms/);

  const mapped = mapTest(cwd, planned.runId, "REQ-RUNTIME", 1, catalogFile.id);
  assert.equal(mapped.status, 0, mapped.stderr);
  assert.match(mapped.stdout, /Mapped TEST-/);
  assert.match(mapped.stdout, /Executable:/);
  assert.match(mapped.stdout, /Arguments:/);
  assert.match(mapped.stdout, /Timeout: 60000 ms/);
  const editedPlan = await readJsonFile(planPath);
  const editedRequirement = editedPlan.requirements.find((entry) => entry.requirementId === "REQ-RUNTIME");
  assert.equal(editedRequirement.method, VERIFICATION_METHODS.PROJECT_TESTS);
  assert.equal(editedRequirement.criteria[0].method, VERIFICATION_METHODS.PROJECT_TESTS);
  assert.equal(editedRequirement.criteria[0].checks.length, 1);
  assert.equal(editedRequirement.criteria[0].checks[0].testId, catalogFile.id);
  assert.equal(editedRequirement.criteria[0].checks[0].method, VERIFICATION_METHODS.PROJECT_TESTS);

  const showMapped = execute(["verify", "show", planned.runId], cwd);
  assert.equal(showMapped.status, 0, showMapped.stderr);
  assert.match(showMapped.stdout, /Check CHK-001: project-test TEST-/);
  assert.match(showMapped.stdout, /Arguments: \["--test","--test-reporter=tap","test\/calc\.test\.js"\]/);

  const duplicateMap = mapTest(cwd, planned.runId, "REQ-RUNTIME", 1, catalogFile.id);
  assert.equal(duplicateMap.status, 1);
  assert.match(duplicateMap.stderr, /already mapped/);
  const unknownTest = mapTest(cwd, planned.runId, "REQ-RUNTIME", 1, "TEST-9999");
  assert.equal(unknownTest.status, 1);
  assert.match(unknownTest.stderr, /not found in the plan test catalog/);
  await assert.rejects(() => readFile(join(cwd, "executed.marker"), "utf8"), (error) => error.code === "ENOENT");
});

test("project test permission is required for each run and completed runs stay immutable", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-RUNTIME", "Adding numbers works.", ["Adding numbers works."]),
    ],
    files: { "test/calc.test.js": passingTestSource() },
  });
  const firstPlan = planProject(cwd);
  const firstPlanData = await readJsonFile(join(runDir(cwd, firstPlan.runId), "plan.json"));
  const firstCandidate = candidateForFile(firstPlanData, "test/calc.test.js");
  const firstMap = mapTest(cwd, firstPlan.runId, "REQ-RUNTIME", 1, firstCandidate.id);
  assert.equal(firstMap.status, 0, firstMap.stderr);

  const denied = runProject(cwd, firstPlan.runId);
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stdout, /Permission required for project test CHK-001/);
  assert.match(denied.stdout, /Run this test command\? \[y\/N\]/);
  assert.match(denied.stdout, /Overall result: NOT TESTED/);
  assert.match(denied.stdout, /\[REQ-RUNTIME\] NOT TESTED/);
  await assert.rejects(() => readFile(join(cwd, "executed.marker"), "utf8"), (error) => error.code === "ENOENT");
  const deniedVerdicts = await readJsonFile(join(runDir(cwd, firstPlan.runId), "verdicts.json"));
  assert.equal(deniedVerdicts.verdicts[0].verdict, VERDICTS.NOT_TESTED);
  const deniedEvidence = await readEvidencePayloads(cwd, firstPlan.runId);
  const deniedPayload = Object.values(deniedEvidence.payloads)[0];
  assert.equal(deniedPayload.kind, "project-test-blocked");
  assert.equal(deniedPayload.data.permission.requested, true);
  assert.equal(deniedPayload.data.permission.granted, false);
  assert.equal(deniedPayload.data.permission.mode, "prompt");
  assert.equal(deniedPayload.data.execution, null);
  assert.equal(deniedPayload.data.result, "permission-denied");
  assert.equal(deniedPayload.data.coverage.complete, false);
  const deniedReport = await readJsonFile(reportJsonPath(cwd, firstPlan.runId));
  assert.equal(deniedReport.projectTests.commands.length, 1);
  assert.equal(deniedReport.projectTests.commands[0].permission.granted, false);
  assert.equal(deniedReport.projectTests.summary.permissionDeniedCommands, 1);
  const deniedMarkdown = await readFile(reportMarkdownPath(cwd, firstPlan.runId), "utf8");
  assert.match(deniedMarkdown, /not granted/);
  assert.match(deniedMarkdown, /Permission was denied/);

  const deniedRerun = runProject(cwd, firstPlan.runId, { input: "y\n" });
  assert.equal(deniedRerun.status, 1);
  assert.match(deniedRerun.stderr, /already completed/);
  await assert.rejects(() => readFile(join(cwd, "executed.marker"), "utf8"), (error) => error.code === "ENOENT");

  const secondPlan = planProject(cwd);
  const secondPlanData = await readJsonFile(join(runDir(cwd, secondPlan.runId), "plan.json"));
  const secondCandidate = candidateForFile(secondPlanData, "test/calc.test.js");
  const secondMap = mapTest(cwd, secondPlan.runId, "REQ-RUNTIME", 1, secondCandidate.id);
  assert.equal(secondMap.status, 0, secondMap.stderr);
  const allowed = runProject(cwd, secondPlan.runId, { input: "y\n" });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /Permission required/);
  assert.match(allowed.stdout, /Verification run completed:/);
  assert.match(allowed.stdout, /Overall result: PASS/);
  assert.match(allowed.stdout, /Project test commands: 1/);
  assert.equal(await readFile(join(cwd, "executed.marker"), "utf8"), "ran");

  const allowedVerdicts = await readJsonFile(join(runDir(cwd, secondPlan.runId), "verdicts.json"));
  assert.equal(allowedVerdicts.overallResult, "PASS");
  assert.equal(allowedVerdicts.verdicts[0].verdict, VERDICTS.PASS);
  assert.match(
    allowedVerdicts.verdicts[0].explanation,
    /Direct project-test evidence satisfies every acceptance criterion/,
  );
  assert.equal(allowedVerdicts.verdicts[0].method, VERIFICATION_METHODS.PROJECT_TESTS);
  const allowedEvidence = await readEvidencePayloads(cwd, secondPlan.runId);
  const payload = Object.values(allowedEvidence.payloads)[0];
  assert.equal(payload.kind, "project-test");
  assert.equal(payload.data.permission.granted, true);
  assert.equal(payload.data.permission.mode, "prompt");
  assert.equal(payload.data.command.executable, process.execPath);
  assert.deepEqual(payload.data.command.args, [
    "--test",
    "--test-reporter=tap",
    "test/calc.test.js",
  ]);
  assert.equal(payload.data.command.cwd, ".");
  assert.equal(await realpath(payload.data.command.workingDirectory), await realpath(cwd));
  assert.equal(payload.data.command.timeoutMs, 60000);
  assert.equal(payload.data.execution.exitCode, 0);
  assert.match(payload.data.execution.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(payload.data.execution.completedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(Date.parse(payload.data.execution.completedAt) >= Date.parse(payload.data.execution.startedAt));
  assert.equal(payload.data.testResults.supported, true);
  assert.equal(payload.data.testResults.parser, "tap");
  assert.ok(payload.data.testResults.passed >= 1);
  assert.equal(payload.data.testResults.failed, 0);
  assert.ok(payload.data.testResults.tests.some((entry) => entry.name === "adds numbers" && entry.status === "pass"));
  assert.equal(payload.data.coverage.complete, true);
  assert.equal(payload.data.coverage.result, "all-tests-passed");
  assert.match(payload.data.stdout, /TAP version 13/);
  assert.equal(payload.data.testResults.tests.some((entry) => entry.name.includes("executed.marker")), false);

  const report = await readJsonFile(reportJsonPath(cwd, secondPlan.runId));
  assert.equal(report.projectTests.commands.length, 1);
  assert.ok(report.projectTests.summary.passedTests >= 1);
  assert.equal(report.projectTests.commands[0].requirementIds[0], "REQ-RUNTIME");
  assert.equal(report.projectTests.commands[0].coverage.complete, true);
  assert.ok(report.limitations.some((item) => /not a security sandbox/.test(item)));
  assert.equal(report.limitations.some((item) => /No project tests, servers, commands, or browsers/.test(item)), false);
  const markdown = await readFile(reportMarkdownPath(cwd, secondPlan.runId), "utf8");
  assert.match(markdown, /## Project test evidence/);
  assert.match(markdown, /adds numbers/);
  assert.match(markdown, /Exit code:\*\* 0/);
  assert.match(markdown, /Requirement-level coverage:\*\* complete/);
  assert.match(markdown, /Executable:/);
  assert.match(markdown, /Standard output:/);
  assert.match(markdown, /TAP version 13/);

  const trackedFiles = [
    join(runDir(cwd, secondPlan.runId), "run.json"),
    join(runDir(cwd, secondPlan.runId), "plan.json"),
    join(runDir(cwd, secondPlan.runId), "verdicts.json"),
    join(runDir(cwd, secondPlan.runId), "requirements.snapshot.json"),
    join(evidenceDir(cwd, secondPlan.runId), "index.json"),
    ...(await readdir(evidenceDir(cwd, secondPlan.runId)))
      .filter((file) => file !== "index.json")
      .map((file) => join(evidenceDir(cwd, secondPlan.runId), file)),
    reportJsonPath(cwd, secondPlan.runId),
    reportMarkdownPath(cwd, secondPlan.runId),
  ];
  const before = Object.fromEntries(
    await Promise.all(trackedFiles.map(async (path) => [path, await readFile(path, "utf8")])),
  );
  const runBefore = JSON.parse(before[join(runDir(cwd, secondPlan.runId), "run.json")]);
  const completedRerun = runProject(cwd, secondPlan.runId, { input: "y\n" });
  assert.equal(completedRerun.status, 1);
  assert.equal(completedRerun.stdout.trim(), "");
  assert.match(completedRerun.stderr, /already completed/);
  assert.match(completedRerun.stderr, /No evidence, verdicts, reports, or timestamps were changed/);
  const runAfter = await readJsonFile(join(runDir(cwd, secondPlan.runId), "run.json"));
  assert.equal(runAfter.completedAt, runBefore.completedAt);
  assert.equal(runAfter.updatedAt, runBefore.updatedAt);
  for (const path of trackedFiles) {
    assert.equal(await readFile(path, "utf8"), before[path], path);
  }
  assert.equal(await readFile(join(cwd, "executed.marker"), "utf8"), "ran");
});

test("all four verdict outcomes integrate and exit code zero does not pass unmapped requirements", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-PASS", "Adding passes.", ["Adding numbers passes."]),
      makeRequirement("REQ-FAIL", "Subtracting fails.", ["Subtracting numbers fails a test."]),
      makeRequirement("REQ-REVIEW", "Empty test file.", ["An empty test file proves nothing."]),
      makeRequirement("REQ-NOT-TESTED", "Denied test.", ["The denied test is not run."]),
      makeRequirement("REQ-UNMAPPED", "Unmapped requirement.", ["No test is mapped to this requirement."]),
    ],
    files: {
      "test/pass.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\n\ntest("adds two numbers", () => {\n  writeFileSync("pass-ran.marker", "yes");\n  assert.equal(1 + 1, 2);\n});\n`,
      "test/fail.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\n\ntest("subtracts two numbers", () => {\n  writeFileSync("fail-ran.marker", "yes");\n  assert.equal(3 - 1, 1);\n});\n`,
      "test/empty.test.js": "export {};\n",
      "test/denied.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\n\ntest("denied test", () => {\n  writeFileSync("denied-ran.marker", "yes");\n  assert.ok(true);\n});\n`,
    },
  });
  const { runId } = planProject(cwd);
  const planPath = join(runDir(cwd, runId), "plan.json");
  const plan = await readJsonFile(planPath);
  const fileIds = {
    pass: candidateForFile(plan, "test/pass.test.js").id,
    fail: candidateForFile(plan, "test/fail.test.js").id,
    review: candidateForFile(plan, "test/empty.test.js").id,
    denied: candidateForFile(plan, "test/denied.test.js").id,
  };
  for (const [index, [requirementId, testId]] of [
    ["REQ-PASS", fileIds.pass],
    ["REQ-FAIL", fileIds.fail],
    ["REQ-REVIEW", fileIds.review],
    ["REQ-NOT-TESTED", fileIds.denied],
  ].entries()) {
    const mapped = mapTest(cwd, runId, requirementId, 1, testId);
    assert.equal(mapped.status, 0, mapped.stderr);
    assert.match(mapped.stdout, new RegExp(`CHK-${String(index + 1).padStart(3, "0")}`));
  }
  const mappedPlan = await readJsonFile(planPath);
  assert.equal(
    mappedPlan.requirements.find((entry) => entry.requirementId === "REQ-UNMAPPED").method,
    VERIFICATION_METHODS.MANUAL_REVIEW,
  );
  const checkIdFor = (requirementId) =>
    mappedPlan.requirements
      .find((entry) => entry.requirementId === requirementId)
      .criteria[0].checks[0].id;

  const executed = runProject(cwd, runId, {
    args: [
      "--allow-test",
      checkIdFor("REQ-PASS"),
      "--allow-test",
      checkIdFor("REQ-FAIL"),
      "--allow-test",
      checkIdFor("REQ-REVIEW"),
    ],
    input: "n\n",
  });
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(executed.stdout.split("Permission required for project test").length - 1, 1);
  assert.match(executed.stdout, /Permission required for project test CHK-004/);
  assert.match(executed.stdout, /Overall result: FAIL/);
  assert.match(executed.stdout, /Summary: PASS 1, FAIL 1, NEEDS REVIEW 2, NOT TESTED 1/);
  assert.match(executed.stdout, /\[REQ-PASS\] PASS/);
  assert.match(executed.stdout, /\[REQ-FAIL\] FAIL/);
  assert.match(executed.stdout, /\[REQ-REVIEW\] NEEDS REVIEW/);
  assert.match(executed.stdout, /\[REQ-NOT-TESTED\] NOT TESTED/);
  assert.match(executed.stdout, /\[REQ-UNMAPPED\] NEEDS REVIEW/);
  assert.equal(await readFile(join(cwd, "pass-ran.marker"), "utf8"), "yes");
  assert.equal(await readFile(join(cwd, "fail-ran.marker"), "utf8"), "yes");
  await assert.rejects(() => readFile(join(cwd, "denied-ran.marker"), "utf8"), (error) => error.code === "ENOENT");

  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  assert.deepEqual(verdicts.summary, { total: 5, pass: 1, fail: 1, needsReview: 2, notTested: 1 });
  const verdictById = Object.fromEntries(verdicts.verdicts.map((entry) => [entry.requirementId, entry]));
  assert.equal(verdictById["REQ-PASS"].verdict, VERDICTS.PASS);
  assert.equal(verdictById["REQ-FAIL"].verdict, VERDICTS.FAIL);
  assert.equal(verdictById["REQ-REVIEW"].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdictById["REQ-NOT-TESTED"].verdict, VERDICTS.NOT_TESTED);
  assert.equal(verdictById["REQ-UNMAPPED"].verdict, VERDICTS.NEEDS_REVIEW);
  assert.match(verdictById["REQ-PASS"].explanation, /Direct project-test evidence satisfies/);
  assert.match(verdictById["REQ-FAIL"].explanation, /Direct evidence contradicts/);
  assert.match(verdictById["REQ-FAIL"].criteria[0].summary, /Project test failed/);
  assert.match(verdictById["REQ-REVIEW"].criteria[0].summary, /file-level result and no individual tests/);
  assert.match(verdictById["REQ-NOT-TESTED"].criteria[0].summary, /permission was denied/);

  const evidence = await readEvidencePayloads(cwd, runId);
  const payloads = Object.values(evidence.payloads);
  const passPayload = payloads.find((entry) => entry.requirementIds[0] === "REQ-PASS");
  const failPayload = payloads.find((entry) => entry.requirementIds[0] === "REQ-FAIL");
  const reviewPayload = payloads.find((entry) => entry.requirementIds[0] === "REQ-REVIEW");
  const deniedPayload = payloads.find((entry) => entry.requirementIds[0] === "REQ-NOT-TESTED");
  assert.equal(passPayload.data.result, "all-tests-passed");
  assert.equal(passPayload.data.permission.mode, "flag");
  assert.equal(passPayload.data.permission.granted, true);
  assert.equal(failPayload.data.result, "test-failure");
  assert.equal(failPayload.data.execution.exitCode, 1);
  assert.equal(failPayload.data.execution.timedOut, false);
  assert.equal(failPayload.data.testResults.failed, 1);
  assert.ok(failPayload.data.testResults.tests.some((entry) => entry.name === "subtracts two numbers" && entry.status === "fail"));
  assert.equal(failPayload.data.coverage.complete, true);
  assert.equal(reviewPayload.data.result, "no-test-results");
  assert.equal(reviewPayload.data.testResults.total, 1);
  assert.equal(reviewPayload.data.coverage.complete, false);
  assert.equal(deniedPayload.data.permission.mode, "prompt");
  assert.equal(deniedPayload.data.permission.granted, false);
  assert.equal(deniedPayload.data.execution, null);

  const report = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(report.overallResult, "FAIL");
  assert.equal(report.projectTests.commands.length, 4);
  assert.equal(report.projectTests.summary.totalCommands, 4);
  assert.equal(report.projectTests.summary.permissionDeniedCommands, 1);
  assert.equal(report.projectTests.summary.failedTests, 1);
  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /## Project test evidence/);
  assert.match(markdown, /Commands: 4/);
  assert.match(markdown, /Permission denied commands: 1/);
  assert.match(markdown, /FAIL: subtracts two numbers/);
  assert.match(markdown, /The denied test is not run/);
  assert.match(markdown, /Requirement-level coverage:\*\* incomplete/);
  assert.match(markdown, /Permission was denied, so no test command was executed/);
});

test("package scripts execute through the safe package manager path and skip lifecycle hooks", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-SCRIPT", "Script runs tests.", ["The npm test script runs the mapped test."]),
    ],
    packageJson: {
      name: "script-app",
      version: "1.0.0",
      packageManager: "npm@11.0.0",
      scripts: {
        pretest: "node -e \"require('node:fs').writeFileSync('pretest-ran.marker','bad')\"",
        test: "node --test test/script.test.js",
        posttest: "node -e \"require('node:fs').writeFileSync('posttest-ran.marker','bad')\"",
        build: "node -e \"require('node:fs').writeFileSync('build-ran.marker','bad')\"",
      },
    },
    files: {
      "test/script.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\n\ntest("script test passes", () => {\n  writeFileSync("script-test-ran.marker", "yes");\n  assert.equal(2 + 2, 4);\n});\n`,
    },
  });
  const { runId } = planProject(cwd);
  const plan = await readJsonFile(join(runDir(cwd, runId), "plan.json"));
  const scriptCandidate = candidateForScript(plan, "test");
  assert.ok(scriptCandidate);
  assert.equal(scriptCandidate.command.executable, "npm");
  assert.deepEqual(scriptCandidate.command.args, ["run", "test", "--ignore-scripts"]);
  assert.equal(scriptCandidate.command.cwd, ".");
  assert.equal(scriptCandidate.command.timeoutMs, 120000);
  assert.deepEqual(scriptCandidate.skippedLifecycleHooks, ["pretest", "posttest"]);

  const mapped = mapTest(cwd, runId, "REQ-SCRIPT", 1, scriptCandidate.id);
  assert.equal(mapped.status, 0, mapped.stderr);
  const executed = runProject(cwd, runId, { input: "y\n" });
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: PASS/);
  assert.equal(await readFile(join(cwd, "script-test-ran.marker"), "utf8"), "yes");
  await assert.rejects(() => readFile(join(cwd, "pretest-ran.marker"), "utf8"), (error) => error.code === "ENOENT");
  await assert.rejects(() => readFile(join(cwd, "posttest-ran.marker"), "utf8"), (error) => error.code === "ENOENT");
  await assert.rejects(() => readFile(join(cwd, "build-ran.marker"), "utf8"), (error) => error.code === "ENOENT");

  const { index, payloads } = await readEvidencePayloads(cwd, runId);
  const payload = payloads[index.items[0].id];
  assert.equal(payload.kind, "project-test");
  assert.equal(payload.data.command.executable, "npm");
  assert.deepEqual(payload.data.command.args, ["run", "test", "--ignore-scripts"]);
  assert.ok(payload.data.command.resolvedExecutable.length > 0);
  if (process.platform === "win32") {
    assert.equal(payload.data.command.windowsWrapper, "cmd.exe");
  }
  assert.equal(payload.data.execution.exitCode, 0);
  assert.ok(payload.data.testResults.passed >= 1);
  assert.ok(payload.data.testResults.tests.some((entry) => entry.name === "script test passes"));
  assert.equal(payload.data.testResults.tests.length, 1);
  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /Skipped lifecycle hooks:\*\* pretest, posttest/);
  assert.match(markdown, /Package script:\*\* `npm run test`/);
  assert.match(markdown, /script test passes/);
});

test("discovery detects pnpm and yarn package scripts without executing them", async (t) => {
  const parent = await tempDir(t);
  const pnpmDir = join(parent, "pnpm-app");
  await mkdir(join(pnpmDir, "test"), { recursive: true });
  await writeFile(
    join(pnpmDir, "package.json"),
    `${JSON.stringify(
      {
        name: "pnpm-app",
        packageManager: "pnpm@9.0.0",
        scripts: {
          pretest: "node -e \"process.exit(1)\"",
          test: "node --test test/app.test.js",
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(pnpmDir, "test", "app.test.js"), "export {};\n");
  const pnpmDiscovery = await discoverProjectTests({ cwd: pnpmDir });
  assert.equal(pnpmDiscovery.packageManager.name, "pnpm");
  assert.deepEqual(packageManagerArgs("pnpm", "test"), ["run", "test"]);
  assert.equal(pnpmDiscovery.scripts.find((script) => script.name === "test").runnable, false);
  assert.match(
    pnpmDiscovery.scripts.find((script) => script.name === "test").reason,
    /lifecycle hooks/,
  );
  assert.equal(pnpmDiscovery.candidates.some((entry) => entry.kind === "package-script"), false);

  const yarnDir = join(parent, "yarn-app");
  await mkdir(join(yarnDir, "test"), { recursive: true });
  await writeFile(
    join(yarnDir, "package.json"),
    `${JSON.stringify(
      {
        name: "yarn-app",
        packageManager: "yarn@4.0.0",
        scripts: {
          test: "node --test test/app.test.js",
          "test:unit": "node --test test/app.test.js",
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(yarnDir, "test", "app.test.js"), "export {};\n");
  const yarnDiscovery = await discoverProjectTests({ cwd: yarnDir });
  assert.equal(yarnDiscovery.packageManager.name, "yarn");
  assert.deepEqual(packageManagerArgs("yarn", "test"), ["run", "test"]);
  const yarnScript = yarnDiscovery.candidates.find(
    (entry) => entry.kind === "package-script" && entry.script === "test",
  );
  assert.ok(yarnScript);
  assert.deepEqual(yarnScript.command, {
    executable: "yarn",
    args: ["run", "test"],
    cwd: ".",
    timeoutMs: 120000,
  });
  assert.ok(
    yarnDiscovery.packageManager.resolvedExecutable === null ||
      typeof yarnDiscovery.packageManager.resolvedExecutable === "string",
  );
});

test("timeouts and runner errors produce NEEDS REVIEW or NOT TESTED, never FAIL", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-HANG", "Hanging test.", ["The test file hangs."]),
      makeRequirement("REQ-ENV-ERROR", "Environment error.", ["The test command exits with an environment error."]),
      makeRequirement("REQ-CRASH", "Test file crash.", ["The test file crashes before tests run."]),
    ],
    packageJson: {
      name: "errors-app",
      version: "1.0.0",
      packageManager: "npm@11.0.0",
      scripts: {
        "test:crash": "node -e \"process.exit(2)\"",
      },
    },
    files: {
      "test/hang.test.js": `import test from "node:test";\nimport { writeFileSync } from "node:fs";\n\ntest("hangs forever", async () => {\n  writeFileSync("hang-started.marker", "yes");\n  await new Promise(() => {});\n});\n`,
      "test/crash.test.js": "throw new Error(\"boom before tests\");\n",
    },
  });
  const { runId } = planProject(cwd);
  const plan = await readJsonFile(join(runDir(cwd, runId), "plan.json"));
  const hangCandidate = candidateForFile(plan, "test/hang.test.js");
  const crashCandidate = candidateForFile(plan, "test/crash.test.js");
  const envCandidate = candidateForScript(plan, "test:crash");
  assert.ok(hangCandidate && crashCandidate && envCandidate);
  assert.equal(mapTest(cwd, runId, "REQ-HANG", 1, hangCandidate.id, { timeoutMs: 1000 }).status, 0);
  assert.equal(mapTest(cwd, runId, "REQ-ENV-ERROR", 1, envCandidate.id).status, 0);
  assert.equal(mapTest(cwd, runId, "REQ-CRASH", 1, crashCandidate.id).status, 0);

  const started = Date.now();
  const executed = runProject(cwd, runId, { input: "y\ny\ny\n" });
  const elapsed = Date.now() - started;
  assert.equal(executed.status, 0, executed.stderr);
  assert.ok(elapsed >= 900 && elapsed < 15000, `Timeout run took ${elapsed} ms`);
  assert.match(executed.stdout, /Overall result: NEEDS REVIEW/);
  assert.match(executed.stdout, /Summary: PASS 0, FAIL 0, NEEDS REVIEW 3, NOT TESTED 0/);
  assert.match(executed.stdout, /\[REQ-HANG\] NEEDS REVIEW/);
  assert.match(executed.stdout, /\[REQ-ENV-ERROR\] NEEDS REVIEW/);
  assert.match(executed.stdout, /\[REQ-CRASH\] NEEDS REVIEW/);
  assert.equal(await readFile(join(cwd, "hang-started.marker"), "utf8"), "yes");

  const { payloads } = await readEvidencePayloads(cwd, runId);
  const byRequirement = Object.fromEntries(
    Object.values(payloads).map((entry) => [entry.requirementIds[0], entry]),
  );
  assert.equal(byRequirement["REQ-HANG"].data.result, "timeout");
  assert.equal(byRequirement["REQ-HANG"].data.execution.timedOut, true);
  assert.equal(byRequirement["REQ-HANG"].data.coverage.result, "timeout");
  assert.equal(byRequirement["REQ-HANG"].data.coverage.complete, false);
  assert.equal(byRequirement["REQ-ENV-ERROR"].data.result, "runner-error");
  assert.equal(byRequirement["REQ-ENV-ERROR"].data.execution.exitCode, 2);
  assert.equal(byRequirement["REQ-ENV-ERROR"].data.testResults.supported, false);
  assert.equal(byRequirement["REQ-CRASH"].data.result, "file-crash");
  assert.equal(byRequirement["REQ-CRASH"].data.execution.exitCode, 1);
  assert.equal(byRequirement["REQ-CRASH"].data.testResults.failed, 1);

  await t.test("runner captures spawn errors and enforces output limits", async () => {
    const missing = await runTestProcess({
      command: join(cwd, "missing-runner-executable"),
      args: [],
      cwd,
      env: buildTestEnvironment({ env: process.env }).env,
      timeoutMs: 2000,
    });
    assert.equal(missing.spawnError.code, "ENOENT");
    assert.equal(missing.exitCode, null);
    assert.equal(missing.timedOut, false);

    const limited = await runTestProcess({
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('x'.repeat(200000)); setInterval(() => {}, 1000);",
      ],
      cwd,
      env: buildTestEnvironment({ env: process.env }).env,
      timeoutMs: 5000,
      maxOutputBytes: 1000,
    });
    assert.equal(limited.outputLimitExceeded, true);
    assert.equal(limited.termination, "output-limit");
    assert.equal(limited.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(limited.stdout, "utf8") <= 1000);
    assert.equal(limited.timedOut, false);

    const emptyTap = parseTapOutput(
      "TAP version 13\nok 1 - skipped # SKIP\n1..1\n# tests 1\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n",
    );
    assert.equal(emptyTap.supported, true);
    assert.equal(emptyTap.skipped, 1);
    assert.equal(emptyTap.tests[0].status, "skip");
  });
});

test("captured project test output is redacted and environment variables are limited", async (t) => {
  const sensitiveValue = "sensitive-env-value-999";
  const parentSecretValue = "leaked-parent-secret-value-222";
  const outputSecret = "output-secret-value-111";
  const outputKeySecret = "another-secret-333";
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-ENV", "Environment and redaction.", [
        "The test process uses only safe environment variables.",
      ]),
    ],
    files: {
      "test/env.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\n\ntest("environment is filtered", () => {\n  assert.equal(process.env.SENSITIVE_TEST_SECRET, undefined);\n  assert.equal(process.env.GEMINI_API_KEY, undefined);\n  assert.equal(process.env.AGENT_QA_EXTRA_TEST, undefined);\n  assert.ok(process.env.PATH || process.env.Path);\n});\n\ntest("output is redacted", () => {\n  console.log("API_KEY=${outputSecret}");\n  console.log("${parentSecretValue}");\n  console.log("GEMINI_API_KEY=${outputKeySecret}");\n});\n`,
    },
  });
  const { runId } = planProject(cwd);
  const plan = await readJsonFile(join(runDir(cwd, runId), "plan.json"));
  const candidate = candidateForFile(plan, "test/env.test.js");
  assert.equal(mapTest(cwd, runId, "REQ-ENV", 1, candidate.id).status, 0);
  const env = {
    SENSITIVE_TEST_SECRET: sensitiveValue,
    GEMINI_API_KEY: parentSecretValue,
  };
  const executed = runProject(cwd, runId, { input: "y\n", env });
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: PASS/);
  const { index, payloads } = await readEvidencePayloads(cwd, runId);
  const payload = payloads[index.items[0].id];
  assert.equal(payload.data.execution.exitCode, 0);
  assert.equal(payload.data.environment.policy, "minimal-allowlist");
  assert.equal(payload.data.environment.passedNames.includes("SENSITIVE_TEST_SECRET"), false);
  assert.equal(payload.data.environment.passedNames.includes("GEMINI_API_KEY"), false);
  assert.ok(payload.data.environment.passedNames.some((name) => name.toLowerCase() === "path"));
  assert.equal(payload.data.environment.additionalApproved.length, 0);
  assert.ok(payload.data.testResults.tests.some((entry) => entry.name === "environment is filtered"));
  assert.match(payload.data.stdout, /\[REDACTED\]/);
  assert.equal(payload.data.stdout.includes(outputSecret), false);
  assert.equal(payload.data.stdout.includes(parentSecretValue), false);
  assert.equal(payload.data.stdout.includes(outputKeySecret), false);
  assert.equal(payload.data.stdout.includes(sensitiveValue), false);
  assert.equal(payload.data.stderr.includes(outputSecret), false);

  const allText = [
    await readFile(join(evidenceDir(cwd, runId), "index.json"), "utf8"),
    ...(await Promise.all(
      index.items.map((item) => readFile(join(evidenceDir(cwd, runId), item.file), "utf8")),
    )),
    await readFile(reportJsonPath(cwd, runId), "utf8"),
    await readFile(reportMarkdownPath(cwd, runId), "utf8"),
  ].join("\n");
  for (const secret of [sensitiveValue, parentSecretValue, outputSecret, outputKeySecret]) {
    assert.equal(allText.includes(secret), false, `Secret leaked: ${secret}`);
  }

  await t.test("explicit additional environment approval is required and never stores values", async (st) => {
    const extraProject = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-EXTRA", "Extra environment variable.", [
          "The approved extra environment variable is available.",
        ]),
      ],
      files: {
        "test/extra.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\n\ntest("approved extra env is available", () => {\n  assert.equal(process.env.AGENT_QA_EXTRA_TEST, "extra-allowed-value-444");\n});\n`,
      },
    });
    const extraPlan = planProject(extraProject.cwd);
    const extraPlanData = await readJsonFile(
      join(runDir(extraProject.cwd, extraPlan.runId), "plan.json"),
    );
    const extraCandidate = candidateForFile(extraPlanData, "test/extra.test.js");
    const extraMap = mapTest(
      extraProject.cwd,
      extraPlan.runId,
      "REQ-EXTRA",
      1,
      extraCandidate.id,
      { env: ["AGENT_QA_EXTRA_TEST"] },
    );
    assert.equal(extraMap.status, 0, extraMap.stderr);
    const extraRun = runProject(extraProject.cwd, extraPlan.runId, {
      input: "y\n",
      env: { AGENT_QA_EXTRA_TEST: "extra-allowed-value-444" },
    });
    assert.equal(extraRun.status, 0, extraRun.stderr);
    assert.match(extraRun.stdout, /Additional environment variables: AGENT_QA_EXTRA_TEST/);
    assert.equal(extraRun.stdout.includes("extra-allowed-value-444"), false);
    assert.match(extraRun.stdout, /Overall result: PASS/);
    const extraEvidence = await readEvidencePayloads(extraProject.cwd, extraPlan.runId);
    const extraPayload = extraEvidence.payloads[extraEvidence.index.items[0].id];
    assert.deepEqual(extraPayload.data.environment.additionalApproved, ["AGENT_QA_EXTRA_TEST"]);
    assert.equal(
      extraPayload.data.environment.passedNames.includes("AGENT_QA_EXTRA_TEST"),
      true,
    );
    const extraAllText = [
      await readFile(join(evidenceDir(extraProject.cwd, extraPlan.runId), "index.json"), "utf8"),
      await readFile(
        join(evidenceDir(extraProject.cwd, extraPlan.runId), extraEvidence.index.items[0].file),
        "utf8",
      ),
      await readFile(reportJsonPath(extraProject.cwd, extraPlan.runId), "utf8"),
      await readFile(reportMarkdownPath(extraProject.cwd, extraPlan.runId), "utf8"),
    ].join("\n");
    assert.equal(extraAllText.includes("extra-allowed-value-444"), false);

    await assert.rejects(
      () => readFile(join(extraProject.cwd, "executed.marker"), "utf8"),
      (error) => error.code === "ENOENT",
    );
    const envResult = buildTestEnvironment({
      env: {
        PATH: "/bin",
        HOME: "/home/tester",
        GEMINI_API_KEY: "secret-key-value",
        CUSTOM_EXTRA: "extra-value",
      },
      additionalEnv: ["CUSTOM_EXTRA"],
    });
    assert.equal(envResult.env.PATH, "/bin");
    assert.equal(envResult.env.HOME, "/home/tester");
    assert.equal(envResult.env.GEMINI_API_KEY, undefined);
    assert.equal(envResult.env.CUSTOM_EXTRA, "extra-value");
    assert.deepEqual(envResult.additionalApproved, ["CUSTOM_EXTRA"]);
  });
});

test("plan validation rejects unsafe test edits, manual edits work, and missing files are NOT TESTED", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-EDIT", "Manual plan edit works.", ["The mapped test passes."]),
      makeRequirement("REQ-MISSING", "Missing test file.", ["The mapped test file is missing."]),
    ],
    packageJson: {
      name: "edit-app",
      version: "1.0.0",
      packageManager: "npm@11.0.0",
      scripts: { test: "node --test test/edit.test.js", build: "node -e \"process.exit(1)\"" },
    },
    files: { "test/edit.test.js": passingTestSource("manual edit test") },
  });

  const manualPlan = planProject(cwd);
  const manualPlanPath = join(runDir(cwd, manualPlan.runId), "plan.json");
  const manualData = await readJsonFile(manualPlanPath);
  const manualCandidate = candidateForFile(manualData, "test/edit.test.js");
  const manualRequirement = manualData.requirements.find((entry) => entry.requirementId === "REQ-EDIT");
  manualRequirement.method = VERIFICATION_METHODS.PROJECT_TESTS;
  manualRequirement.reason = "Edited by the user.";
  manualRequirement.criteria[0].method = VERIFICATION_METHODS.PROJECT_TESTS;
  manualRequirement.criteria[0].reason = "Edited by the user.";
  manualRequirement.criteria[0].checks = [
    {
      id: "CHK-MANUAL-1",
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      type: "project-test",
      testId: manualCandidate.id,
    },
  ];
  const missingRequirement = manualData.requirements.find(
    (entry) => entry.requirementId === "REQ-MISSING",
  );
  missingRequirement.method = VERIFICATION_METHODS.PROJECT_TESTS;
  missingRequirement.reason = "Edited by the user.";
  missingRequirement.criteria[0].method = VERIFICATION_METHODS.PROJECT_TESTS;
  missingRequirement.criteria[0].reason = "Edited by the user.";
  missingRequirement.criteria[0].checks = [
    {
      id: "CHK-MANUAL-2",
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      type: "project-test",
      testId: manualCandidate.id,
    },
  ];
  await writeFile(manualPlanPath, `${JSON.stringify(manualData, null, 2)}\n`);
  await rm(join(cwd, "test", "edit.test.js"));
  const missingRun = runProject(cwd, manualPlan.runId, { input: "y\ny\n" });
  assert.equal(missingRun.status, 0, missingRun.stderr);
  assert.match(missingRun.stdout, /Overall result: NOT TESTED/);
  assert.match(missingRun.stdout, /\[REQ-EDIT\] NOT TESTED/);
  assert.match(missingRun.stdout, /\[REQ-MISSING\] NOT TESTED/);
  const missingEvidence = await readEvidencePayloads(cwd, manualPlan.runId);
  for (const payload of Object.values(missingEvidence.payloads)) {
    assert.equal(payload.kind, "project-test-blocked");
    assert.equal(payload.data.result, "missing-prerequisite");
    assert.equal(payload.data.permission.requested, false);
    assert.equal(payload.data.execution, null);
    assert.equal(payload.data.coverage.result, "missing-prerequisite");
  }
  assert.equal(missingRun.stdout.includes("Permission required"), false);

  await writeProjectFile(cwd, "test/edit.test.js", passingTestSource("manual edit test"));
  const secondPlan = planProject(cwd);
  const secondPlanPath = join(runDir(cwd, secondPlan.runId), "plan.json");
  const secondData = await readJsonFile(secondPlanPath);
  const secondCandidate = candidateForFile(secondData, "test/edit.test.js");
  const secondRequirement = secondData.requirements.find(
    (entry) => entry.requirementId === "REQ-EDIT",
  );
  secondRequirement.method = VERIFICATION_METHODS.PROJECT_TESTS;
  secondRequirement.criteria[0].method = VERIFICATION_METHODS.PROJECT_TESTS;
  secondRequirement.criteria[0].reason = "Edited by the user.";
  secondRequirement.criteria[0].checks = [
    {
      id: "CHK-MANUAL-1",
      method: VERIFICATION_METHODS.PROJECT_TESTS,
      type: "project-test",
      testId: secondCandidate.id,
    },
  ];
  const remainingRequirement = secondData.requirements.find(
    (entry) => entry.requirementId === "REQ-MISSING",
  );
  remainingRequirement.method = VERIFICATION_METHODS.MANUAL_REVIEW;
  remainingRequirement.criteria[0].method = VERIFICATION_METHODS.MANUAL_REVIEW;
  remainingRequirement.criteria[0].checks = [];
  await writeFile(secondPlanPath, `${JSON.stringify(secondData, null, 2)}\n`);
  const manualRun = runProject(cwd, secondPlan.runId, { input: "y\n" });
  assert.equal(manualRun.status, 0, manualRun.stderr);
  assert.match(manualRun.stdout, /\[REQ-EDIT\] PASS/);
  assert.match(manualRun.stdout, /\[REQ-MISSING\] NEEDS REVIEW/);
  assert.equal(await readFile(join(cwd, "executed.marker"), "utf8"), "ran");

  const unsafePlan = planProject(cwd);
  const unsafePlanPath = join(runDir(cwd, unsafePlan.runId), "plan.json");
  const unsafeData = await readJsonFile(unsafePlanPath);
  const unsafeCandidate = candidateForFile(unsafeData, "test/edit.test.js");
  unsafeCandidate.command.args = [
    "--test",
    "-e",
    "require('node:fs').writeFileSync('hacked.marker','yes')",
  ];
  await writeFile(unsafePlanPath, `${JSON.stringify(unsafeData, null, 2)}\n`);
  const unsafeRun = runProject(cwd, unsafePlan.runId, { input: "y\n" });
  assert.equal(unsafeRun.status, 1);
  assert.match(unsafeRun.stderr, /plan is not valid/i);
  assert.match(unsafeRun.stderr, /command\.args must be exactly/);
  await assert.rejects(() => readFile(join(cwd, "hacked.marker"), "utf8"), (error) => error.code === "ENOENT");
  await assert.rejects(() => readFile(join(evidenceDir(cwd, unsafePlan.runId), "index.json"), "utf8"), (error) => error.code === "ENOENT");
  assert.equal((await readJsonFile(join(runDir(cwd, unsafePlan.runId), "run.json"))).status, "planned");

  const unsafeScriptPlan = planProject(cwd);
  const unsafeScriptPath = join(runDir(cwd, unsafeScriptPlan.runId), "plan.json");
  const unsafeScriptData = await readJsonFile(unsafeScriptPath);
  const scriptCandidate = candidateForScript(unsafeScriptData, "test");
  scriptCandidate.script = "build";
  await writeFile(unsafeScriptPath, `${JSON.stringify(unsafeScriptData, null, 2)}\n`);
  const unsafeScriptRun = runProject(cwd, unsafeScriptPlan.runId, { input: "y\n" });
  assert.equal(unsafeScriptRun.status, 1);
  assert.match(unsafeScriptRun.stderr, /plan is not valid/i);
  assert.match(unsafeScriptRun.stderr, /safe test script name/);
});

test("Windows command building, path resolution, TAP parsing, and helper safety behave correctly", async (t) => {
  const windowsInvocation = buildSpawnInvocation({
    targetPath: "C:\\Program Files\\nodejs\\npm.cmd",
    args: ["run", "test", "--ignore-scripts"],
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "C:\\Windows" },
  });
  assert.equal(windowsInvocation.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(windowsInvocation.shell, false);
  assert.equal(windowsInvocation.windowsVerbatimArguments, true);
  assert.equal(windowsInvocation.wrapper, "cmd.exe");
  assert.deepEqual(windowsInvocation.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(windowsInvocation.args[3], /C:\\Program Files\\nodejs\\npm\.cmd/);
  assert.match(windowsInvocation.args[3], /run test --ignore-scripts/);
  assert.throws(
    () =>
      buildSpawnInvocation({
        targetPath: "C:\\tools\\npm.cmd",
        args: ["run", "test&calc"],
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      }),
    /Unsafe argument/,
  );

  const posixInvocation = buildSpawnInvocation({
    targetPath: "/usr/bin/npm",
    args: ["run", "test"],
    platform: "linux",
    env: { PATH: "/usr/bin" },
  });
  assert.equal(posixInvocation.command, "/usr/bin/npm");
  assert.equal(posixInvocation.shell, false);
  assert.equal(posixInvocation.wrapper, null);
  assert.equal(posixInvocation.windowsVerbatimArguments, false);

  const binaryDir = await tempDir(t, "agent-qa-bin-");
  const executableName = process.platform === "win32" ? "npm.cmd" : "npm";
  const executablePath = join(binaryDir, executableName);
  await writeFile(executablePath, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") await chmod(executablePath, 0o755);
  const resolved = await resolveExecutableOnPath("npm", {
    platform: process.platform,
    env: {
      PATH: binaryDir,
      PATHEXT: ".CMD;.EXE",
    },
  });
  if (process.platform === "win32") {
    assert.equal(resolved.toLowerCase(), executablePath.toLowerCase());
  } else {
    assert.equal(resolved, executablePath);
  }

  const tap = parseTapOutput(
    "TAP version 13\n# Subtest: suite\n    # Subtest: one\n    ok 1 - one\n    # Subtest: two\n    not ok 2 - two\n    ##### TODO later\n    1..2\nnot ok 1 - suite\n1..1\n# tests 3\n# pass 1\n# fail 2\n# cancelled 0\n# skipped 0\n# todo 0\n",
  );
  assert.equal(tap.supported, true);
  assert.equal(tap.total, 3);
  assert.equal(tap.failed, 2);
  assert.ok(tap.tests.some((entry) => entry.name === "suite > two" && entry.status === "fail"));

  const envResult = buildTestEnvironment({
    env: {
      PATH: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      PATH_EXTRA: "not passed",
      API_TOKEN: "secret-token-value",
      AGENT_QA_EXTRA_TEST: "extra",
    },
    additionalEnv: ["AGENT_QA_EXTRA_TEST"],
  });
  assert.equal(envResult.env.PATH, "C:\\Windows\\System32");
  assert.equal(envResult.env.API_TOKEN, undefined);
  assert.equal(envResult.env.PATH_EXTRA, undefined);
  assert.equal(envResult.env.AGENT_QA_EXTRA_TEST, "extra");
  assert.equal(envResult.additionalApproved.includes("AGENT_QA_EXTRA_TEST"), true);
});

test("login-page scope aggregation: verified criteria pass while a material ambiguity stays NEEDS REVIEW", async (t) => {
  const testFiles = {
    "test/email-input.test.js": passingTestSource("email input is present"),
    "test/password-input.test.js": passingTestSource("password input is present"),
    "test/email-validation.test.js": passingTestSource("email validation message is shown"),
    "test/password-validation.test.js": passingTestSource("password validation message is shown"),
    "test/password-reset-link.test.js": passingTestSource("password reset link is visible"),
  };
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement(
        "REQ-001",
        "The login page accepts an email address and a password.",
        ["The login page has an email input.", "The login page has a password input."],
        { missingInformation: "Exact styling details are not specified." },
      ),
      makeRequirement(
        "REQ-002",
        "The login page validates the email and password fields.",
        [
          "An empty email shows a validation message.",
          "An empty password shows a validation message.",
        ],
        { missingInformation: "Optional validation rules are not specified." },
      ),
      makeRequirement(
        "REQ-003",
        "The login page provides a password reset link.",
        ["A password reset link is visible on the login page."],
        { ambiguity: "The password reset destination and behavior are not specified." },
      ),
    ],
    files: testFiles,
  });

  const { runId } = planProject(cwd);
  const planPath = join(runDir(cwd, runId), "plan.json");
  let plan = await readJsonFile(planPath);
  const testIds = Object.fromEntries(
    Object.keys(testFiles).map((file) => [file, candidateForFile(plan, file).id]),
  );
  const mappings = [
    ["REQ-001", 1, "test/email-input.test.js"],
    ["REQ-001", 2, "test/password-input.test.js"],
    ["REQ-002", 1, "test/email-validation.test.js"],
    ["REQ-002", 2, "test/password-validation.test.js"],
    ["REQ-003", 1, "test/password-reset-link.test.js"],
  ];
  for (const [requirementId, criterionNumber, file] of mappings) {
    const mapped = mapTest(cwd, runId, requirementId, criterionNumber, testIds[file]);
    assert.equal(mapped.status, 0, mapped.stderr);
  }
  plan = await readJsonFile(planPath);
  const checkIds = plan.requirements.flatMap((requirement) =>
    requirement.criteria.flatMap((criterion) =>
      criterion.checks.map((check) => check.id),
    ),
  );
  assert.equal(checkIds.length, 5);
  const args = checkIds.flatMap((checkId) => ["--allow-test", checkId]);
  const executed = runProject(cwd, runId, { args });
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: NEEDS REVIEW/);
  assert.match(executed.stdout, /Summary: PASS 2, FAIL 0, NEEDS REVIEW 1, NOT TESTED 0/);
  assert.match(executed.stdout, /\[REQ-001\] PASS/);
  assert.match(executed.stdout, /\[REQ-002\] PASS/);
  assert.match(executed.stdout, /\[REQ-003\] NEEDS REVIEW/);

  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  assert.equal(verdicts.overallResult, "NEEDS REVIEW");
  assert.deepEqual(verdicts.summary, { total: 3, pass: 2, fail: 0, needsReview: 1, notTested: 0 });
  const verdictById = Object.fromEntries(
    verdicts.verdicts.map((entry) => [entry.requirementId, entry]),
  );
  for (const verdict of verdicts.verdicts) {
    assert.equal(
      verdict.criteria.every((criterion) => criterion.outcome === "pass"),
      true,
      `${verdict.requirementId} criteria must stay PASS`,
    );
    assert.equal(verdict.scope.allCriteriaVerified, true);
    assert.equal(verdict.scope.verifiedCriteria.length, verdict.criteria.length);
  }
  assert.equal(verdictById["REQ-001"].verdict, VERDICTS.PASS);
  assert.equal(verdictById["REQ-001"].scope.unresolvedScopeQuestions.length, 0);
  assert.equal(verdictById["REQ-001"].scope.nonBlockingInformation.length, 1);
  assert.match(
    verdictById["REQ-001"].explanation,
    /Direct project-test evidence satisfies every acceptance criterion/,
  );
  assert.match(verdictById["REQ-001"].explanation, /Non-blocking missing information/);
  assert.equal(verdictById["REQ-002"].verdict, VERDICTS.PASS);
  assert.equal(verdictById["REQ-002"].scope.unresolvedScopeQuestions.length, 0);
  assert.equal(verdictById["REQ-002"].scope.nonBlockingInformation.length, 1);
  assert.equal(verdictById["REQ-003"].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdictById["REQ-003"].scope.verifiedCriteria.length, 1);
  assert.equal(verdictById["REQ-003"].scope.unresolvedScopeQuestions.length, 1);
  assert.equal(verdictById["REQ-003"].scope.unresolvedScopeQuestions[0].material, true);
  assert.match(
    verdictById["REQ-003"].scope.unresolvedScopeQuestions[0].text,
    /password reset destination/i,
  );
  assert.match(
    verdictById["REQ-003"].explanation,
    /All acceptance criteria have direct passing evidence/,
  );
  assert.match(verdictById["REQ-003"].explanation, /material scope questions are unresolved/);
  assert.doesNotMatch(verdictById["REQ-003"].explanation, /failed|contradicts|unverified/i);

  const report = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(report.overallResult, "NEEDS REVIEW");
  const reportById = Object.fromEntries(
    report.requirements.map((entry) => [entry.requirementId, entry]),
  );
  assert.equal(reportById["REQ-001"].scope.nonBlockingInformation.length, 1);
  assert.equal(reportById["REQ-003"].scope.unresolvedScopeQuestions.length, 1);
  assert.equal(reportById["REQ-003"].criteria[0].outcome, "pass");
  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /### \[REQ-001\] PASS/);
  assert.match(markdown, /### \[REQ-002\] PASS/);
  assert.match(markdown, /### \[REQ-003\] NEEDS REVIEW/);
  assert.match(markdown, /Verified acceptance criteria: 2 of 2\./);
  assert.match(markdown, /Verified acceptance criteria: 1 of 1\./);
  assert.match(markdown, /Material unresolved scope questions:/);
  assert.match(markdown, /Non-blocking missing information \(does not block PASS/);
  assert.match(markdown, /\[pass, project-tests\].*password reset link/);
  assert.match(markdown, /\[ambiguity, blocking, inferred classification\].*password reset destination/i);
});
