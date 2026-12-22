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
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  approvalRecordPath,
  computeRequirementSetHash,
  requirementsDirectory,
  verifyRequirementApproval,
} from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import {
  checkProjectPathPolicy,
  fileInspectionMethod,
  validateRelativeProjectPath,
} from "../src/verification/methods/file-inspection.js";
import { buildPlan, classifyCriterion, validatePlan } from "../src/verification/planner.js";
import { createVerificationPlan, executeVerificationRun } from "../src/verification/service.js";
import {
  combineCheckOutcomes,
  evaluateRequirement,
  overallResultFromVerdicts,
  summarizeVerdicts,
} from "../src/verification/verdicts.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-22222222-2222-4222-8222-222222222222";

function execute(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", ...options });
}

async function tempDir(t, prefix = "agent-qa-verify-") {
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
    project: { name: "Verify App", directory: "/tmp/verify-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-verify",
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
    verificationApproach: "Inspect the project and check the criterion.",
    priority: "medium",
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
    project: { name: "Verify App", directory: resolve(cwd) },
    extractedAt: "2026-12-21T11:00:00.000Z",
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

async function writeSet(cwd, set, fileNameVersion = set.version) {
  const directory = requirementsDirectory(cwd);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${set.taskId}.v${fileNameVersion}.json`);
  const text = `${JSON.stringify(set, null, 2)}\n`;
  await writeFile(path, text);
  return { path, text };
}

async function setupProject(t, { requirements = null, files = null, setExtra = {} } = {}) {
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
          name: "Verify App",
          root: cwd,
          setup: { languages: ["JavaScript"], manifests: ["package.json"], packageManager: "npm", scripts: {} },
        },
        codingAgent: { name: "Claude Code", source: "user" },
        developmentServer: { command: null, source: "not provided" },
      },
      null,
      2,
    )}\n`,
  );

  const chosenFiles = files ?? { "README.md": "# Demo\nHello from the project.\n" };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }
  const chosenRequirements = requirements ?? [
    makeRequirement("REQ-001", "The README file exists.", ["The file `README.md` exists."]),
  ];
  const set = makeSet(cwd, chosenRequirements, setExtra);
  const written = await writeSet(cwd, set);
  return { cwd, task, set, requirementPath: written.path, requirementText: written.text };
}

function approveProject(cwd) {
  const result = execute(["requirements", "approve", taskId], cwd);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function planProject(cwd) {
  const result = execute(["verify", "plan", taskId], cwd);
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/Verification run planned: (run-[0-9a-f-]+)/);
  assert.ok(match, result.stdout);
  return { result, runId: match[1] };
}

function runProject(cwd, runId) {
  return execute(["verify", "run", runId], cwd);
}

async function listRunIds(cwd) {
  try {
    return await readdir(join(cwd, ".agent-qa", "verification-runs"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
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

async function inspectFile(cwd, path, type = "file-exists", text = undefined) {
  const check = {
    id: "CHK-TEST",
    method: VERIFICATION_METHODS.FILE_INSPECTION,
    type,
    path,
    ...(type === "file-contains" ? { text } : {}),
  };
  return fileInspectionMethod.execute({
    projectRoot: cwd,
    requirementId: "REQ-001",
    criterionIndex: 0,
    check,
  });
}

test("approval records protect content and missing or stale records require reapproval", async (t) => {
  const { cwd } = await setupProject(t);
  const approve = approveProject(cwd);
  assert.match(approve.stdout, /Approved requirement set v1/);

  const requirementPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
  const requirementText = await readFile(requirementPath, "utf8");
  const set = JSON.parse(requirementText);
  const recordPath = approvalRecordPath(cwd, taskId, 1);
  const recordText = await readFile(recordPath, "utf8");
  const record = JSON.parse(recordText);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.taskId, taskId);
  assert.equal(record.version, 1);
  assert.equal(record.approvedAt, set.approvedAt);
  assert.match(record.contentHash, /^[a-f0-9]{64}$/);
  assert.equal(record.contentHash, computeRequirementSetHash(requirementText));

  const integrity = await verifyRequirementApproval(cwd, taskId, 1);
  assert.equal(integrity.ok, true);
  assert.equal(integrity.record.contentHash, record.contentHash);

  const list = execute(["requirements", "list"], cwd);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /Requirement sets \(1\):/);

  const approveAgain = approveProject(cwd);
  assert.match(approveAgain.stdout, /already approved/);
  assert.equal(await readFile(recordPath, "utf8"), recordText);

  const edited = JSON.parse(requirementText);
  edited.requirements[0].description = "The README was changed after approval.";
  await writeFile(requirementPath, `${JSON.stringify(edited, null, 2)}\n`);
  const changedIntegrity = await verifyRequirementApproval(cwd, taskId, 1);
  assert.equal(changedIntegrity.ok, false);
  assert.equal(changedIntegrity.code, "APPROVAL_HASH_MISMATCH");

  const rejectedPlan = execute(["verify", "plan", taskId], cwd);
  assert.equal(rejectedPlan.status, 1);
  assert.match(rejectedPlan.stderr, /changed after approval/);
  assert.match(rejectedPlan.stderr, /requirements approve/);
  assert.deepEqual(await listRunIds(cwd), []);

  const reapprove = approveProject(cwd);
  assert.match(reapprove.stdout, /approved again/);
  const newText = await readFile(requirementPath, "utf8");
  const newRecord = await readJsonFile(recordPath);
  assert.equal(newRecord.contentHash, computeRequirementSetHash(newText));
  assert.notEqual(newRecord.contentHash, record.contentHash);
  const plannedAfterReapproval = planProject(cwd);
  assert.ok(plannedAfterReapproval.runId);

  await rm(recordPath);
  const missingRecordPlan = execute(["verify", "plan", taskId], cwd);
  assert.equal(missingRecordPlan.status, 1);
  assert.match(missingRecordPlan.stderr, /has no approval record/);
  assert.match(missingRecordPlan.stderr, /requirements approve/);
  assert.equal((await listRunIds(cwd)).length, 1);

  const reapproveMissing = approveProject(cwd);
  assert.match(reapproveMissing.stdout, /approved again/);
  const repairedRecord = await readJsonFile(recordPath);
  assert.equal(repairedRecord.contentHash, computeRequirementSetHash(await readFile(requirementPath, "utf8")));
  assert.ok(planProject(cwd).runId);
});

test("verification refuses drafts and invalid sets, and keeps immutable snapshots across versions", async (t) => {
  const draft = await setupProject(t);
  const draftPlan = execute(["verify", "plan", taskId], draft.cwd);
  assert.equal(draftPlan.status, 1);
  assert.match(draftPlan.stderr, /is a draft/);
  assert.deepEqual(await listRunIds(draft.cwd), []);

  const invalid = await setupProject(t, {
    requirements: [makeRequirement("REQ-INVALID", "Broken requirement.", [])],
  });
  const invalidSet = {
    ...invalid.set,
    status: "approved",
    approvedAt: "2026-12-21T12:00:00.000Z",
  };
  const invalidText = `${JSON.stringify(invalidSet, null, 2)}\n`;
  await writeFile(invalid.requirementPath, invalidText);
  await writeFile(
    approvalRecordPath(invalid.cwd, taskId, 1),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        taskId,
        version: 1,
        approvedAt: invalidSet.approvedAt,
        contentHash: computeRequirementSetHash(invalidText),
      },
      null,
      2,
    )}\n`,
  );
  const invalidPlan = execute(["verify", "plan", taskId], invalid.cwd);
  assert.equal(invalidPlan.status, 1);
  assert.match(invalidPlan.stderr, /is not valid/);
  assert.match(invalidPlan.stderr, /acceptanceCriteria/);
  assert.deepEqual(await listRunIds(invalid.cwd), []);

  const project = await setupProject(t);
  approveProject(project.cwd);
  const requirementTextV1 = await readFile(project.requirementPath, "utf8");
  const first = planProject(project.cwd);
  const snapshotV1 = await readFile(join(runDir(project.cwd, first.runId), "requirements.snapshot.json"), "utf8");
  assert.equal(snapshotV1, requirementTextV1);
  const runV1 = await readJsonFile(join(runDir(project.cwd, first.runId), "run.json"));
  assert.equal(runV1.status, "planned");
  assert.equal(runV1.requirementSet.version, 1);
  assert.equal(runV1.requirementSet.contentHash, computeRequirementSetHash(requirementTextV1));
  const plannedRunTextV1 = await readFile(join(runDir(project.cwd, first.runId), "run.json"), "utf8");
  const planValidation = validatePlan(
    await readJsonFile(join(runDir(project.cwd, first.runId), "plan.json")),
    {
      runId: first.runId,
      taskId,
      snapshot: JSON.parse(snapshotV1),
      contentHash: runV1.requirementSet.contentHash,
    },
  );
  assert.equal(planValidation.valid, true, planValidation.errors.join(" "));

  const setV2 = makeSet(
    project.cwd,
    [makeRequirement("REQ-001", "The README is still present.", ["The file `README.md` exists."])],
    { version: 2 },
  );
  await writeSet(project.cwd, setV2);
  approveProject(project.cwd);
  const second = planProject(project.cwd);
  assert.notEqual(second.runId, first.runId);
  const runV2 = await readJsonFile(join(runDir(project.cwd, second.runId), "run.json"));
  assert.equal(runV2.requirementSet.version, 2);
  assert.equal(
    await readFile(join(runDir(project.cwd, first.runId), "requirements.snapshot.json"), "utf8"),
    snapshotV1,
  );
  assert.equal(await readFile(join(runDir(project.cwd, first.runId), "run.json"), "utf8"), plannedRunTextV1);
  assert.equal((await listRunIds(project.cwd)).length, 2);

  const executeFirst = runProject(project.cwd, first.runId);
  assert.equal(executeFirst.status, 0, executeFirst.stderr);
  assert.match(executeFirst.stdout, /Overall result: PASS/);
  assert.equal(
    await readFile(join(runDir(project.cwd, first.runId), "requirements.snapshot.json"), "utf8"),
    snapshotV1,
  );
  const completedRun = await readJsonFile(join(runDir(project.cwd, first.runId), "run.json"));
  assert.equal(completedRun.status, "completed");
  assert.equal(completedRun.requirementSet.version, 1);
  const reportBeforeRerun = await readFile(reportJsonPath(project.cwd, first.runId), "utf8");

  const rerun = runProject(project.cwd, first.runId);
  assert.equal(rerun.status, 1);
  assert.match(rerun.stderr, /already completed/);
  assert.equal(await readFile(reportJsonPath(project.cwd, first.runId), "utf8"), reportBeforeRerun);

  const secondRun = runProject(project.cwd, second.runId);
  assert.equal(secondRun.status, 0, secondRun.stderr);
  const secondReport = await readJsonFile(reportJsonPath(project.cwd, second.runId));
  assert.equal(secondReport.requirementSet.version, 2);
  assert.equal(reportBeforeRerun, await readFile(reportJsonPath(project.cwd, first.runId), "utf8"));
});

test("planner assigns methods conservatively and plan validation rejects unsafe edits", async (t) => {
  assert.equal(classifyCriterion("The file `README.md` exists.").method, VERIFICATION_METHODS.FILE_INSPECTION);
  assert.deepEqual(classifyCriterion("The file `README.md` exists.").check, {
    type: "file-exists",
    path: "README.md",
  });
  assert.deepEqual(
    classifyCriterion('The file `config.js` contains "apiKey".').check,
    { type: "file-contains", path: "config.js", text: "apiKey" },
  );
  assert.equal(classifyCriterion("The login page works in a browser.").method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(classifyCriterion("The file `src/app.js` loads without errors.").method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(classifyCriterion("The button is green.").method, VERIFICATION_METHODS.MANUAL_REVIEW);

  const cwd = await tempDir(t);
  const set = makeSet(cwd, [
    makeRequirement("REQ-FILE", "README facts.", [
      "The file `README.md` exists.",
      'The file `README.md` contains "Hello".',
    ]),
    makeRequirement("REQ-RUNTIME", "Login works.", ["The login page works in a browser."]),
    makeRequirement("REQ-MIXED", "Mixed criteria.", [
      "The file `package.json` exists.",
      "The button shows a green color.",
    ]),
    makeRequirement("REQ-AMBIGUOUS", "Fast page.", ["The file `README.md` exists."], {
      ambiguity: "The target loading time is not defined.",
    }),
  ]);
  set.ambiguities = [
    {
      id: "AMB-1",
      description: "No loading target was given.",
      source: { type: "original-prompt", promptId: "prompt-original", followUpIndex: null, quote: "Fast." },
      relatedRequirementIds: ["REQ-AMBIGUOUS"],
      question: "What loading time counts as fast?",
    },
  ];
  const contentHash = "a".repeat(64);
  const planOptions = {
    runId: "run-test",
    taskId,
    snapshot: set,
    contentHash,
  };
  const plan = buildPlan({
    runId: "run-test",
    taskId,
    set,
    contentHash,
    generatedAt: "2026-12-21T12:00:00.000Z",
  });
  const validation = validatePlan(plan, planOptions);
  assert.equal(validation.valid, true, validation.errors.join(" "));

  const byId = Object.fromEntries(plan.requirements.map((entry) => [entry.requirementId, entry]));
  assert.equal(byId["REQ-FILE"].method, VERIFICATION_METHODS.FILE_INSPECTION);
  assert.equal(byId["REQ-FILE"].criteria.length, 2);
  assert.ok(byId["REQ-FILE"].criteria.every((criterion) => criterion.method === "file-inspection"));
  assert.equal(byId["REQ-FILE"].criteria[0].checks[0].type, "file-exists");
  assert.equal(byId["REQ-FILE"].criteria[1].checks[0].type, "file-contains");

  assert.equal(byId["REQ-RUNTIME"].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(byId["REQ-RUNTIME"].criteria[0].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.deepEqual(byId["REQ-RUNTIME"].criteria[0].checks, []);

  assert.equal(byId["REQ-MIXED"].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(byId["REQ-MIXED"].criteria[0].method, VERIFICATION_METHODS.FILE_INSPECTION);
  assert.equal(byId["REQ-MIXED"].criteria[1].method, VERIFICATION_METHODS.MANUAL_REVIEW);

  assert.equal(byId["REQ-AMBIGUOUS"].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.equal(byId["REQ-AMBIGUOUS"].criteria[0].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.match(byId["REQ-AMBIGUOUS"].criteria[0].reason, /unresolved ambiguity/i);
  assert.match(byId["REQ-AMBIGUOUS"].unresolved.join(" "), /What loading time counts as fast/);

  const runtimeUpgrade = structuredClone(plan);
  const runtimePlan = runtimeUpgrade.requirements.find((entry) => entry.requirementId === "REQ-RUNTIME");
  runtimePlan.method = "file-inspection";
  runtimePlan.criteria[0].method = "file-inspection";
  runtimePlan.criteria[0].checks = [
    { id: "CHK-EDIT", method: "file-inspection", type: "file-exists", path: "README.md" },
  ];
  const runtimeValidation = validatePlan(runtimeUpgrade, planOptions);
  assert.equal(runtimeValidation.valid, false);
  assert.match(runtimeValidation.errors.join(" "), /file inspection cannot verify this criterion/);

  const downgrade = structuredClone(plan);
  const downgraded = downgrade.requirements.find((entry) => entry.requirementId === "REQ-FILE");
  downgraded.method = "manual-review";
  downgraded.criteria[0].method = "manual-review";
  downgraded.criteria[0].checks = [];
  assert.equal(validatePlan(downgrade, planOptions).valid, true);

  const changedText = structuredClone(plan);
  changedText.requirements[0].criteria[0].criterion = "Changed criterion text.";
  const changedValidation = validatePlan(changedText, planOptions);
  assert.equal(changedValidation.valid, false);
  assert.match(changedValidation.errors.join(" "), /must match the approved acceptance criterion/);

  const unsafePath = structuredClone(plan);
  unsafePath.requirements[0].criteria[0].checks[0].path = "../outside.txt";
  const unsafeValidation = validatePlan(unsafePath, planOptions);
  assert.equal(unsafeValidation.valid, false);
  assert.match(unsafeValidation.errors.join(" "), /is not safe/);

  const missingCheck = structuredClone(plan);
  missingCheck.requirements[0].criteria[0].checks = [];
  const missingValidation = validatePlan(missingCheck, planOptions);
  assert.equal(missingValidation.valid, false);
  assert.match(missingValidation.errors.join(" "), /at least one file-inspection check/);
});

test("file inspection blocks traversal, secret paths, and symbolic-link escapes", async (t) => {
  const cwd = await tempDir(t);
  const outside = await tempDir(t, "agent-qa-verify-outside-");
  const outsideSecret = "OUTSIDE-SECRET-CONTENT";
  await writeFile(join(outside, "escape.txt"), outsideSecret);
  await writeProjectFile(cwd, "README.md", "# Demo\nHello from the project.\n");

  const blockedPaths = [
    { path: "../escape.txt", rule: "outside-project", secret: outsideSecret },
    { path: join(outside, "escape.txt"), rule: "outside-project", secret: outsideSecret },
    { path: ".env", rule: "secret-file", secret: "ENV-SECRET-CONTENT" },
    { path: ".env.local", rule: "secret-file", secret: "ENV-LOCAL-SECRET" },
    { path: "credentials.json", rule: "credentials", secret: "CREDENTIALS-SECRET" },
    { path: "private.pem", rule: "private-key", secret: "PRIVATE-KEY-SECRET" },
    { path: "id_rsa", rule: "private-key", secret: "SSH-KEY-SECRET" },
    { path: ".git/config", rule: "protected-directory", secret: "GIT-CONFIG-SECRET" },
    { path: ".agent-qa/tasks/private.json", rule: "protected-directory", secret: "AGENT-QA-PRIVATE" },
  ];
  for (const entry of blockedPaths) {
    if (entry.path.startsWith("../") || entry.path === join(outside, "escape.txt")) continue;
    await writeProjectFile(cwd, entry.path, `${entry.secret}\n`);
  }

  assert.equal(validateRelativeProjectPath("src/app.js").valid, true);
  assert.equal(validateRelativeProjectPath("../outside.txt").valid, false);
  assert.equal(validateRelativeProjectPath("/etc/passwd").valid, false);
  assert.equal(validateRelativeProjectPath("C:/Windows/win.ini").valid, false);
  assert.equal(validateRelativeProjectPath("src/../../outside.txt").valid, false);
  assert.equal(validateRelativeProjectPath("src\\app.js").normalized, "src/app.js");
  assert.equal(checkProjectPathPolicy(".env").allowed, false);
  assert.equal(checkProjectPathPolicy("README.md").allowed, true);

  for (const entry of blockedPaths) {
    const result = await inspectFile(cwd, entry.path);
    assert.equal(result.outcome, "blocked", `${entry.path}: ${result.summary}`);
    assert.equal(result.data.policy.rule, entry.rule, entry.path);
    assert.equal(JSON.stringify(result).includes(entry.secret), false, entry.path);
  }

  const allowed = await inspectFile(cwd, "README.md");
  assert.equal(allowed.outcome, "pass");
  assert.equal(allowed.data.observed.file.path, "README.md");
  assert.equal(
    allowed.data.observed.file.sha256,
    createHash("sha256").update(await readFile(join(cwd, "README.md"))).digest("hex"),
  );
  assert.ok(allowed.data.observed.file.lineCount >= 2);
  assert.equal(allowed.data.observed.snippet.lineStart, 1);
  assert.match(allowed.data.observed.snippet.text, /# Demo/);

  const contains = await inspectFile(cwd, "README.md", "file-contains", "Hello");
  assert.equal(contains.outcome, "pass");
  assert.equal(contains.data.observed.matches[0].line, 2);
  assert.match(contains.data.observed.matches[0].snippet, /Hello/);

  const missingLiteral = await inspectFile(cwd, "README.md", "file-contains", "Not there");
  assert.equal(missingLiteral.outcome, "fail");
  assert.equal(missingLiteral.kind, "file-inspection");

  const missingFile = await inspectFile(cwd, "missing.txt");
  assert.equal(missingFile.outcome, "fail");
  assert.equal(missingFile.data.result, "not-found");

  await t.test("symbolic-link escapes are blocked", async (st) => {
    let fileLink = false;
    let directoryLink = false;
    try {
      await symlink(join(outside, "escape.txt"), join(cwd, "link.txt"), "file");
      fileLink = true;
    } catch (error) {
      if (!["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) throw error;
    }
    if (!directoryLink) {
      try {
        await symlink(outside, join(cwd, "linked-dir"), process.platform === "win32" ? "junction" : "dir");
        directoryLink = true;
      } catch (error) {
        if (!["EPERM", "EACCES", "UNKNOWN"].includes(error.code)) throw error;
      }
    }
    if (!fileLink && !directoryLink) {
      st.skip("Symbolic links are not available in this test environment.");
      return;
    }
    if (fileLink) {
      const result = await inspectFile(cwd, "link.txt");
      assert.equal(result.outcome, "blocked");
      assert.ok(["symbolic-link", "outside-project"].includes(result.data.policy.rule));
      assert.equal(JSON.stringify(result).includes(outsideSecret), false);
    }
    if (directoryLink) {
      const result = await inspectFile(cwd, "linked-dir/escape.txt");
      assert.equal(result.outcome, "blocked");
      assert.ok(["symbolic-link", "outside-project"].includes(result.data.policy.rule));
      assert.equal(JSON.stringify(result).includes(outsideSecret), false);
    }
  });
});

test("verification produces all four verdicts, reports, and secret-safe evidence", async (t) => {
  const fileSecret = "super-secret-value-123";
  const envSecret = "env-secret-value-456";
  const requirements = [
    makeRequirement("REQ-PASS", "README exists and has a greeting.", [
      "The file `README.md` exists.",
      'The file `README.md` contains "Hello".',
    ]),
    makeRequirement("REQ-FAIL", "A required file exists.", ["The file `missing.txt` exists."]),
    makeRequirement("REQ-REVIEW", "Login behavior works.", ["The login page works in a browser."]),
    makeRequirement("REQ-NOT-TESTED", "An environment file exists.", ["The file `.env` exists."]),
    makeRequirement("REQ-REDACT", "The config names apiKey.", ['The file `config.js` contains "apiKey".']),
  ];
  const { cwd } = await setupProject(t, {
    requirements,
    files: {
      "README.md": "# Demo\nHello from the project.\n",
      "config.js": `export const settings = {\n  apiKey: "${fileSecret}",\n};\n`,
      ".env": `GEMINI_API_KEY=${envSecret}\n`,
    },
  });
  const taskPath = join(cwd, ".agent-qa", "tasks", `${taskId}.json`);
  const taskBefore = await readFile(taskPath, "utf8");
  approveProject(cwd);
  const requirementPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
  const requirementBefore = await readFile(requirementPath, "utf8");
  const recordPath = approvalRecordPath(cwd, taskId, 1);
  const recordBefore = await readFile(recordPath, "utf8");

  const planned = planProject(cwd);
  assert.match(planned.result.stdout, /Requirement set: version 1/);
  assert.match(planned.result.stdout, /file-inspection: 5, manual-review: 1/);
  const runId = planned.runId;
  assert.equal(
    await readFile(join(runDir(cwd, runId), "requirements.snapshot.json"), "utf8"),
    requirementBefore,
  );
  const plan = await readJsonFile(join(runDir(cwd, runId), "plan.json"));
  const planById = Object.fromEntries(plan.requirements.map((entry) => [entry.requirementId, entry]));
  assert.equal(planById["REQ-PASS"].method, "file-inspection");
  assert.equal(planById["REQ-FAIL"].method, "file-inspection");
  assert.equal(planById["REQ-REVIEW"].method, "manual-review");
  assert.equal(planById["REQ-NOT-TESTED"].method, "file-inspection");
  assert.equal(planById["REQ-REDACT"].method, "file-inspection");
  assert.equal(planById["REQ-REVIEW"].criteria[0].checks.length, 0);

  const showPlanned = execute(["verify", "show", runId], cwd);
  assert.equal(showPlanned.status, 0, showPlanned.stderr);
  assert.match(showPlanned.stdout, /Status: planned/);
  assert.match(showPlanned.stdout, /The plan has not run yet/);
  assert.match(showPlanned.stdout, /Plan:/);
  assert.match(showPlanned.stdout, /\[REQ-REVIEW\] manual-review/);

  const executed = runProject(cwd, runId);
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: FAIL/);
  assert.match(executed.stdout, /PASS 2, FAIL 1, NEEDS REVIEW 1, NOT TESTED 1/);
  assert.match(executed.stdout, /JSON report:/);
  assert.match(executed.stdout, /Markdown report:/);

  const completedRun = await readJsonFile(join(runDir(cwd, runId), "run.json"));
  assert.equal(completedRun.status, "completed");
  assert.equal(completedRun.overallResult, "FAIL");
  assert.equal(completedRun.planHash.length, 64);
  assert.match(await readFile(join(runDir(cwd, runId), "requirements.snapshot.json"), "utf8"), /missing\.txt/);
  assert.equal(await readFile(taskPath, "utf8"), taskBefore);
  assert.equal(await readFile(requirementPath, "utf8"), requirementBefore);
  assert.equal(await readFile(recordPath, "utf8"), recordBefore);

  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  assert.equal(verdicts.overallResult, "FAIL");
  assert.deepEqual(verdicts.summary, { total: 5, pass: 2, fail: 1, needsReview: 1, notTested: 1 });
  const verdictById = Object.fromEntries(verdicts.verdicts.map((entry) => [entry.requirementId, entry]));
  assert.equal(verdictById["REQ-PASS"].verdict, "PASS");
  assert.equal(verdictById["REQ-FAIL"].verdict, "FAIL");
  assert.equal(verdictById["REQ-REVIEW"].verdict, "NEEDS REVIEW");
  assert.equal(verdictById["REQ-NOT-TESTED"].verdict, "NOT TESTED");
  assert.equal(verdictById["REQ-REDACT"].verdict, "PASS");

  const evidenceIndex = await readJsonFile(join(evidenceDir(cwd, runId), "index.json"));
  const evidenceIds = new Set(evidenceIndex.items.map((item) => item.id));
  for (const verdict of verdicts.verdicts) {
    assert.ok(verdict.evidenceIds.length > 0, `${verdict.requirementId} needs evidence`);
    for (const evidenceId of verdict.evidenceIds) {
      assert.ok(evidenceIds.has(evidenceId), `${verdict.requirementId} references ${evidenceId}`);
    }
    assert.match(verdict.explanation, verdict.verdict === "PASS" ? /Direct file-inspection evidence satisfies/ : /./);
  }
  assert.match(verdictById["REQ-FAIL"].explanation, /Direct evidence contradicts/);
  assert.match(verdictById["REQ-REVIEW"].explanation, /incomplete or needs human review/);
  assert.match(verdictById["REQ-NOT-TESTED"].explanation, /skipped because access or a prerequisite was missing/);
  assert.equal(verdictById["REQ-REVIEW"].method, "manual-review");
  assert.ok(verdictById["REQ-REVIEW"].criteria.every((criterion) => criterion.outcome === "manual-review"));

  const payloadById = {};
  for (const item of evidenceIndex.items) {
    const text = await readFile(join(evidenceDir(cwd, runId), item.file), "utf8");
    assert.equal(createHash("sha256").update(text, "utf8").digest("hex"), item.contentHash);
    assert.equal(Buffer.byteLength(text, "utf8"), item.size);
    payloadById[item.id] = JSON.parse(text);
  }
  const passEvidence = payloadById[verdictById["REQ-PASS"].evidenceIds[0]];
  assert.equal(passEvidence.data.observed.file.path, "README.md");
  assert.equal(
    passEvidence.data.observed.file.sha256,
    createHash("sha256").update(await readFile(join(cwd, "README.md"))).digest("hex"),
  );
  const greetingEvidence = payloadById[verdictById["REQ-PASS"].evidenceIds[1]];
  assert.equal(greetingEvidence.data.observed.matches[0].line, 2);
  const failedEvidence = payloadById[verdictById["REQ-FAIL"].evidenceIds[0]];
  assert.equal(failedEvidence.data.result, "not-found");
  const manualEvidence = payloadById[verdictById["REQ-REVIEW"].evidenceIds[0]];
  assert.equal(manualEvidence.kind, "manual-review");
  const blockedEvidence = payloadById[verdictById["REQ-NOT-TESTED"].evidenceIds[0]];
  assert.equal(blockedEvidence.kind, "check-blocked");
  assert.equal(blockedEvidence.data.policy.rule, "secret-file");
  const redactedEvidence = payloadById[verdictById["REQ-REDACT"].evidenceIds[0]];
  assert.match(redactedEvidence.data.observed.matches[0].snippet, /\[REDACTED\]/);
  assert.equal(JSON.stringify(redactedEvidence).includes(fileSecret), false);

  const reportJson = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(reportJson.overallResult, "FAIL");
  assert.deepEqual(reportJson.summary, verdicts.summary);
  assert.equal(reportJson.requirementSet.version, 1);
  assert.equal(reportJson.requirementSet.contentHash, computeRequirementSetHash(requirementBefore));
  assert.equal(reportJson.requirements.length, 5);
  const reportPass = reportJson.requirements.find((entry) => entry.requirementId === "REQ-PASS");
  assert.equal(reportPass.verdict, "PASS");
  assert.ok(reportPass.evidence.length >= 2);
  assert.equal(reportPass.evidence[0].file.startsWith(`.agent-qa/evidence/${runId}/`), true);
  assert.equal(reportPass.evidence[0].data.observed.file.path, "README.md");
  assert.ok(reportJson.limitations.some((item) => /No project tests, servers, commands, or browsers/.test(item)));

  const reportMarkdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(reportMarkdown, /^# Agent QA Verification Report/);
  assert.match(reportMarkdown, /Overall result: FAIL/);
  assert.match(reportMarkdown, /PASS: 2/);
  assert.match(reportMarkdown, /FAIL: 1/);
  assert.match(reportMarkdown, /NEEDS REVIEW: 1/);
  assert.match(reportMarkdown, /NOT TESTED: 1/);
  for (const requirement of requirements) {
    assert.match(reportMarkdown, new RegExp(`\\[${requirement.id}\\]`));
  }
  assert.match(reportMarkdown, /REQ-REVIEW\] NEEDS REVIEW/);
  assert.match(reportMarkdown, /Evidence file:/);
  assert.match(reportMarkdown, /No project tests, servers, commands, or browsers were run/);
  assert.match(reportMarkdown, /\[REDACTED\]/);

  const evidenceAndReportTexts = [];
  for (const item of evidenceIndex.items) {
    evidenceAndReportTexts.push(await readFile(join(evidenceDir(cwd, runId), item.file), "utf8"));
  }
  evidenceAndReportTexts.push(await readFile(join(evidenceDir(cwd, runId), "index.json"), "utf8"));
  evidenceAndReportTexts.push(await readFile(reportJsonPath(cwd, runId), "utf8"));
  evidenceAndReportTexts.push(reportMarkdown);
  const combined = evidenceAndReportTexts.join("\n");
  assert.equal(combined.includes(fileSecret), false);
  assert.equal(combined.includes(envSecret), false);
  assert.equal(combined.includes("env-secret-value"), false);

  const gitignore = await readFile(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");
  assert.match(gitignore, /^\.agent-qa\/verification-runs\/$/m);
  assert.match(gitignore, /^\.agent-qa\/evidence\/$/m);
  assert.match(gitignore, /^\.agent-qa\/reports\/$/m);

  const showCompleted = execute(["verify", "show", runId], cwd);
  assert.equal(showCompleted.status, 0, showCompleted.stderr);
  assert.match(showCompleted.stdout, /Status: completed/);
  assert.match(showCompleted.stdout, /Overall result: FAIL/);
  assert.match(showCompleted.stdout, /\[REQ-REVIEW\] NEEDS REVIEW/);
  assert.match(showCompleted.stdout, /Evidence: EV-/);
  assert.match(showCompleted.stdout, /Markdown report:/);
  assert.equal(showCompleted.stdout.includes(fileSecret), false);

  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
  const firstEvidenceFile = join(evidenceDir(cwd, runId), evidenceIndex.items[0].file);
  await writeFile(firstEvidenceFile, `${await readFile(firstEvidenceFile, "utf8")} `);
  const tampered = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(tampered.valid, false);
  assert.match(tampered.errors.join(" "), /hash does not match/);
  const showTampered = execute(["verify", "show", runId], cwd);
  assert.equal(showTampered.status, 0, showTampered.stderr);
  assert.match(showTampered.stdout, /Warning: evidence integrity check failed/);
});

test("plans are editable before execution, but runtime criteria cannot use file inspection", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-STATIC", "The README exists.", ["The file `README.md` exists."]),
      makeRequirement("REQ-RUNTIME", "The login page works.", ["The login page works in a browser."]),
    ],
  });
  approveProject(cwd);
  const { runId } = planProject(cwd);
  const planPath = join(runDir(cwd, runId), "plan.json");
  const originalPlanText = await readFile(planPath, "utf8");

  const runtimePlan = JSON.parse(originalPlanText);
  const runtimeRequirement = runtimePlan.requirements.find((entry) => entry.requirementId === "REQ-RUNTIME");
  runtimeRequirement.method = "file-inspection";
  runtimeRequirement.criteria[0].method = "file-inspection";
  runtimeRequirement.criteria[0].reason = "Edited by the user.";
  runtimeRequirement.criteria[0].checks = [
    { id: "CHK-EDIT", method: "file-inspection", type: "file-exists", path: "README.md" },
  ];
  await writeFile(planPath, `${JSON.stringify(runtimePlan, null, 2)}\n`);
  const rejected = runProject(cwd, runId);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /file inspection cannot verify this criterion/);
  assert.equal(
    (await readdir(runDir(cwd, runId))).includes("verdicts.json"),
    false,
  );
  await assert.rejects(() => readFile(evidenceDir(cwd, runId), "utf8"), (error) => error.code === "ENOENT");
  await assert.rejects(
    () => readFile(reportJsonPath(cwd, runId), "utf8"),
    (error) => error.code === "ENOENT",
  );
  assert.equal((await readJsonFile(join(runDir(cwd, runId), "run.json"))).status, "planned");

  const editedPlan = JSON.parse(originalPlanText);
  const staticRequirement = editedPlan.requirements.find((entry) => entry.requirementId === "REQ-STATIC");
  staticRequirement.method = "manual-review";
  staticRequirement.criteria[0].method = "manual-review";
  staticRequirement.criteria[0].reason = "The user chose manual review.";
  staticRequirement.criteria[0].checks = [];
  await writeFile(planPath, `${JSON.stringify(editedPlan, null, 2)}\n`);

  const executed = runProject(cwd, runId);
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: NEEDS REVIEW/);
  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  assert.ok(verdicts.verdicts.every((entry) => entry.verdict === "NEEDS REVIEW"));
  const evidenceIndex = await readJsonFile(join(evidenceDir(cwd, runId), "index.json"));
  assert.ok(evidenceIndex.items.every((item) => item.kind === "manual-review"));
});

test("verdict engine requires evidence and applies verdict and overall precedence", async () => {
  const requirement = makeRequirement("REQ-X", "One requirement.", ["A criterion."]);
  const passResult = {
    index: 0,
    criterion: "A criterion.",
    method: VERIFICATION_METHODS.FILE_INSPECTION,
    outcome: "pass",
    summary: "The file check passed.",
    evidenceIds: ["EV-0001"],
    checkIds: ["CHK-001"],
  };
  const evaluate = (criteriaResults, planRequirement) =>
    evaluateRequirement({
      requirement,
      planRequirement,
      criteriaResults,
    });

  assert.equal(
    evaluate([passResult], { method: "file-inspection", unresolved: [] }).verdict,
    VERDICTS.PASS,
  );
  assert.throws(
    () => evaluate([{ ...passResult, evidenceIds: [] }], { method: "file-inspection", unresolved: [] }),
    (error) => error instanceof Error && error.code === "EVIDENCE_REQUIRED",
  );
  assert.equal(
    evaluate([{ ...passResult, outcome: "fail", summary: "File was not found." }], {
      method: "file-inspection",
      unresolved: [],
    }).verdict,
    VERDICTS.FAIL,
  );
  assert.equal(
    evaluate([{ ...passResult, outcome: "blocked", summary: "Check skipped." }], {
      method: "file-inspection",
      unresolved: [],
    }).verdict,
    VERDICTS.NOT_TESTED,
  );
  assert.equal(
    evaluate([passResult], { method: "file-inspection", unresolved: ["Unclear target."] }).verdict,
    VERDICTS.NEEDS_REVIEW,
  );
  assert.equal(
    evaluate([{ ...passResult, outcome: "inconclusive", summary: "Error." }], {
      method: "file-inspection",
      unresolved: [],
    }).verdict,
    VERDICTS.NEEDS_REVIEW,
  );

  const manual = evaluate(
    [
      {
        ...passResult,
        method: VERIFICATION_METHODS.MANUAL_REVIEW,
        outcome: "manual-review",
        summary: "Manual review is required.",
        evidenceIds: ["EV-0002"],
      },
    ],
    { method: "manual-review", unresolved: [] },
  );
  assert.equal(manual.verdict, VERDICTS.NEEDS_REVIEW);
  const forcedPass = evaluate(
    [
      {
        ...passResult,
        method: VERIFICATION_METHODS.MANUAL_REVIEW,
        outcome: "pass",
        summary: "Should not pass.",
        evidenceIds: ["EV-0003"],
      },
    ],
    { method: "manual-review", unresolved: [] },
  );
  assert.equal(forcedPass.verdict, VERDICTS.NEEDS_REVIEW);

  assert.equal(combineCheckOutcomes([{ outcome: "pass" }, { outcome: "pass" }]), "pass");
  assert.equal(combineCheckOutcomes([{ outcome: "pass" }, { outcome: "blocked" }]), "blocked");
  assert.equal(combineCheckOutcomes([{ outcome: "blocked" }, { outcome: "fail" }]), "fail");
  assert.equal(combineCheckOutcomes([{ outcome: "blocked" }, { outcome: "inconclusive" }]), "inconclusive");

  assert.equal(overallResultFromVerdicts(["PASS", "PASS"]), "PASS");
  assert.equal(overallResultFromVerdicts(["PASS", "NOT TESTED"]), "NOT TESTED");
  assert.equal(overallResultFromVerdicts(["NOT TESTED", "NEEDS REVIEW"]), "NEEDS REVIEW");
  assert.equal(overallResultFromVerdicts(["NEEDS REVIEW", "FAIL"]), "FAIL");
  assert.deepEqual(
    summarizeVerdicts([
      { verdict: "PASS" },
      { verdict: "FAIL" },
      { verdict: "NEEDS REVIEW" },
      { verdict: "NOT TESTED" },
    ]),
    { total: 4, pass: 1, fail: 1, needsReview: 1, notTested: 1 },
  );
});

test("verify CLI reports help and errors for missing, invalid, and unapproved inputs", async (t) => {
  const uninitialized = await tempDir(t);
  const uninitializedHelp = execute(["verify", "--help"], uninitialized);
  assert.equal(uninitializedHelp.status, 0, uninitializedHelp.stderr);
  assert.match(uninitializedHelp.stdout, /Usage: agent-qa verify <command>/);
  assert.match(uninitializedHelp.stdout, /plan <task-id>/);
  assert.match(uninitializedHelp.stdout, /run <run-id>/);
  assert.match(uninitializedHelp.stdout, /show <run-id>/);
  assert.match(uninitializedHelp.stdout, /does not run project code/);
  const noArgs = execute(["verify"], uninitialized);
  assert.equal(noArgs.status, 0, noArgs.stderr);
  assert.match(noArgs.stdout, /Usage: agent-qa verify <command>/);
  const unknown = execute(["verify", "bogus"], uninitialized);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown verify command or option/);
  const missingTitle = execute(["verify", "plan"], uninitialized);
  assert.equal(missingTitle.status, 1);
  assert.match(missingTitle.stderr, /Usage: agent-qa verify plan <task-id>/);
  const notInitialized = execute(["verify", "plan", taskId], uninitialized);
  assert.equal(notInitialized.status, 1);
  assert.match(notInitialized.stderr, /not initialized/);

  const topHelp = execute(["--help"], process.cwd());
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /verify plan <task-id>/);
  assert.match(topHelp.stdout, /verify run <run-id>/);
  assert.match(topHelp.stdout, /verify show <run-id>/);

  const { cwd } = await setupProject(t);
  approveProject(cwd);
  const missingTask = execute(["verify", "plan", "task-missing"], cwd);
  assert.equal(missingTask.status, 1);
  assert.match(missingTask.stderr, /Task not found/);

  const { runId } = planProject(cwd);
  const missingRunId = "run-00000000-0000-0000-0000-000000000000";
  const showMissing = execute(["verify", "show", missingRunId], cwd);
  assert.equal(showMissing.status, 1);
  assert.match(showMissing.stderr, /Verification run not found/);
  const runMissing = execute(["verify", "run", missingRunId], cwd);
  assert.equal(runMissing.status, 1);
  assert.match(runMissing.stderr, /Verification run not found/);
  const invalidRunId = execute(["verify", "show", "../outside"], cwd);
  assert.equal(invalidRunId.status, 1);
  assert.match(invalidRunId.stderr, /Invalid verification run ID/);
  const wrongArgs = execute(["verify", "run"], cwd);
  assert.equal(wrongArgs.status, 1);
  assert.match(wrongArgs.stderr, /Usage: agent-qa verify run <run-id>/);
  assert.ok(runId.startsWith("run-"));
});

test("verification service refuses a plan whose approved set changed before execution", async (t) => {
  const { cwd } = await setupProject(t);
  approveProject(cwd);
  const { runId } = planProject(cwd);
  const requirementPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
  const current = await readJsonFile(requirementPath);
  current.requirements[0].description = "Changed after planning.";
  await writeFile(requirementPath, `${JSON.stringify(current, null, 2)}\n`);

  const executed = runProject(cwd, runId);
  assert.equal(executed.status, 1);
  assert.match(executed.stderr, /changed after approval/);
  assert.equal((await readJsonFile(join(runDir(cwd, runId), "run.json"))).status, "planned");
  assert.equal(
    (await readdir(runDir(cwd, runId))).includes("verdicts.json"),
    false,
  );

  approveProject(cwd);
  const executedAfterReapproval = runProject(cwd, runId);
  assert.equal(executedAfterReapproval.status, 1);
  assert.match(executedAfterReapproval.stderr, /changed after this plan was created/);
});

test("verification exports usable service functions for future methods", async (t) => {
  const { cwd } = await setupProject(t);
  approveProject(cwd);
  const planned = await createVerificationPlan({ cwd, taskId });
  assert.match(planned.runId, /^run-[0-9a-f-]+$/);
  const executed = await executeVerificationRun({ cwd, runId: planned.runId });
  assert.equal(executed.verdicts.overallResult, "PASS");
  assert.equal(executed.verdicts.verdicts[0].verdict, "PASS");
});

test("completed runs reject a second execution without changing any artifacts", async (t) => {
  const { cwd } = await setupProject(t);
  approveProject(cwd);
  const { runId } = planProject(cwd);
  const first = runProject(cwd, runId);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Verification run completed:/);

  const trackedPaths = [
    join(runDir(cwd, runId), "run.json"),
    join(runDir(cwd, runId), "plan.json"),
    join(runDir(cwd, runId), "verdicts.json"),
    join(runDir(cwd, runId), "requirements.snapshot.json"),
    join(evidenceDir(cwd, runId), "index.json"),
    ...(await readdir(evidenceDir(cwd, runId)))
      .filter((file) => file !== "index.json")
      .sort()
      .map((file) => join(evidenceDir(cwd, runId), file)),
    reportJsonPath(cwd, runId),
    reportMarkdownPath(cwd, runId),
  ];
  const artifactsBefore = Object.fromEntries(
    await Promise.all(trackedPaths.map(async (path) => [path, await readFile(path, "utf8")])),
  );
  const runBefore = JSON.parse(artifactsBefore[join(runDir(cwd, runId), "run.json")]);
  assert.equal(runBefore.status, "completed");
  assert.match(runBefore.completedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(runBefore.updatedAt);

  const second = runProject(cwd, runId);
  assert.equal(second.status, 1);
  assert.equal(second.stdout.trim(), "");
  assert.match(second.stderr, /already completed/);
  assert.match(second.stderr, /It was not run again/);
  assert.match(second.stderr, /No evidence, verdicts, reports, or timestamps were changed/);
  assert.doesNotMatch(second.stderr, /Verification run completed:/);

  const runAfter = await readJsonFile(join(runDir(cwd, runId), "run.json"));
  assert.equal(runAfter.status, "completed");
  assert.equal(runAfter.completedAt, runBefore.completedAt);
  assert.equal(runAfter.updatedAt, runBefore.updatedAt);
  for (const path of trackedPaths) {
    assert.equal(await readFile(path, "utf8"), artifactsBefore[path], path);
  }
  assert.deepEqual(
    (await readdir(evidenceDir(cwd, runId))).sort(),
    trackedPaths
      .filter((path) => path.startsWith(evidenceDir(cwd, runId)))
      .map((path) => path.slice(evidenceDir(cwd, runId).length + 1))
      .sort(),
  );

  await assert.rejects(
    () => executeVerificationRun({ cwd, runId }),
    (error) =>
      error?.code === "RUN_ALREADY_COMPLETED" &&
      /No evidence, verdicts, reports, or timestamps were changed/.test(error.message),
  );
  for (const path of trackedPaths) {
    assert.equal(await readFile(path, "utf8"), artifactsBefore[path], path);
  }
});

test("verify show prints a manual-review explanation once and keeps evidence references", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-MANUAL", "Login behavior works.", [
        "The login page works in a browser.",
      ]),
      makeRequirement("REQ-FILE", "The README exists.", ["The file `README.md` exists."]),
    ],
  });
  approveProject(cwd);
  const { runId } = planProject(cwd);
  const executed = runProject(cwd, runId);
  assert.equal(executed.status, 0, executed.stderr);
  assert.match(executed.stdout, /Overall result: NEEDS REVIEW/);

  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Overall result: NEEDS REVIEW/);
  const repeatedExplanation = "Manual review is required. No automatic verdict was made.";
  assert.equal(
    shown.stdout.split(repeatedExplanation).length - 1,
    1,
    `Expected one manual-review explanation. Output:\n${shown.stdout}`,
  );

  const manualStart = shown.stdout.indexOf("[REQ-MANUAL]");
  const fileStart = shown.stdout.indexOf("[REQ-FILE]");
  assert.ok(manualStart >= 0 && fileStart > manualStart);
  const manualSection = shown.stdout.slice(manualStart, fileStart);
  assert.match(
    manualSection,
    /Explanation: Evidence is incomplete or needs human review\. Manual review is required\. No automatic verdict was made\./,
  );
  assert.match(manualSection, /Evidence: EV-0001/);
  assert.match(
    manualSection,
    /1\. \[manual-review, manual-review\] The login page works in a browser\./,
  );
  assert.doesNotMatch(
    manualSection,
    /\n\s+Manual review is required\. No automatic verdict was made\./,
  );

  const fileSection = shown.stdout.slice(fileStart, shown.stdout.indexOf("\nFiles:"));
  assert.match(fileSection, /File exists: README\.md/);
  assert.match(fileSection, /Evidence: EV-0002/);

  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  const manualVerdict = verdicts.verdicts.find((entry) => entry.requirementId === "REQ-MANUAL");
  assert.equal(manualVerdict.verdict, "NEEDS REVIEW");
  assert.equal(
    manualVerdict.criteria[0].summary,
    "Manual review is required. No automatic verdict was made.",
  );
  assert.ok(manualVerdict.evidenceIds.length > 0);
});
