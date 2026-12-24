import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { run } from "../src/cli.js";
import { storeEvent } from "../src/integrations/events.js";
import { writeFileAtomic, writeFileExclusive } from "../src/storage/safe-storage.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import { agentQaIgnoreText, projectDirectories } from "../src/init.js";

const TASK_ID = "task-safe";
const UNSAFE_ENDPOINT =
  "https://alice:password@example.test:8443/v1?token=ENDPOINT-SECRET#fragment";
const REDACTED_ENDPOINT = "https://example.test:8443/v1";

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

async function tempDir(t, prefix = "veriqo-safe-read-") {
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

async function createDirectoryLinkOrSkip(t, target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await symlink(resolve(target), linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    throw new Error(
      `Directory links and Windows junctions are required on supported platforms (${error.code}): ${linkPath}`,
      { cause: error },
    );
  }
}

async function createFileLinkOrSkip(t, target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await symlink(resolve(target), linkPath, process.platform === "win32" ? "file" : undefined);
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "UNKNOWN"].includes(error.code)
    ) {
      t.skip(
        `File symlinks are unavailable on Windows without Developer Mode or symlink privilege (${error.code}). Directory junction tests still run.`,
      );
      return false;
    }
    throw error;
  }
}

async function createHardLinkOrSkip(t, target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await link(target, linkPath);
    return true;
  } catch (error) {
    throw new Error(`Hard links are required on supported platforms (${error.code}): ${linkPath}`, {
      cause: error,
    });
  }
}

function makeConfig(cwd, overrides = {}) {
  return {
    schemaVersion: 1,
    project: {
      name: "Safe Read App",
      root: resolve(cwd),
      setup: {
        languages: ["JavaScript"],
        manifests: ["README.md"],
        packageManager: null,
        scripts: {},
      },
    },
    codingAgent: { name: "My Custom Agent", source: "user" },
    developmentServer: { command: null, source: "not provided" },
    promptCapture: { enabled: true },
    requirementsExtraction: {
      provider: "ollama",
      model: "qwen-test",
      providers: { ollama: { endpoint: "http://localhost:11434" } },
    },
    verificationAuthoring: {
      provider: "ollama",
      model: "qwen-test",
      providers: { ollama: { endpoint: "http://localhost:11434" } },
    },
    ...overrides,
  };
}

function makeTask(cwd) {
  return {
    schemaVersion: 1,
    id: TASK_ID,
    project: { name: "Safe Read App", directory: resolve(cwd) },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-safe-read",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:01:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: "Build the safe feature.",
      timestamp: "2026-12-22T10:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps: [],
    dedupeKeys: [],
    events: [],
  };
}

function makeRequirementSet(cwd, { endpoint = UNSAFE_ENDPOINT } = {}) {
  return {
    schemaVersion: 1,
    taskId: TASK_ID,
    version: 1,
    project: { name: "Safe Read App", directory: resolve(cwd) },
    extractedAt: "2026-12-22T11:00:00.000Z",
    provider: {
      id: "ollama",
      name: "Ollama",
      model: "qwen-test",
      ...(endpoint ? { endpoint } : {}),
    },
    status: "draft",
    approvedAt: null,
    requirements: [
      {
        id: "REQ-001",
        description: "The README file exists.",
        source: {
          type: "original-prompt",
          promptId: "prompt-original",
          followUpIndex: null,
          quote: "Build the safe feature.",
        },
        classification: "explicit",
        acceptanceCriteria: ["The file `README.md` exists."],
        verificationApproach: "Inspect the project and check the criterion.",
        priority: "medium",
        assumptions: [],
        ambiguity: null,
        missingInformation: null,
      },
    ],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
}

async function createProject(t, { setOptions = {}, configOverrides = {} } = {}) {
  const cwd = await tempDir(t);
  const agentQa = join(cwd, ".agent-qa");
  await mkdir(agentQa, { recursive: true });
  for (const directory of projectDirectories) {
    await mkdir(join(agentQa, directory), { recursive: true });
  }
  await writeFile(join(agentQa, ".gitignore"), agentQaIgnoreText, "utf8");
  await writeFile(
    join(agentQa, "config.json"),
    `${JSON.stringify(makeConfig(cwd, configOverrides), null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(agentQa, "tasks", `${TASK_ID}.json`),
    `${JSON.stringify(makeTask(cwd), null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(agentQa, "requirements", `${TASK_ID}.v1.json`),
    `${JSON.stringify(makeRequirementSet(cwd, setOptions), null, 2)}\n`,
    "utf8",
  );
  await writeProjectFile(cwd, "README.md", "# Safe Read App\nDemo content.\n");
  return cwd;
}

async function createApprovedPlannedRun(t, cwd) {
  let result = await runCli(["requirements", "approve", TASK_ID, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  result = await runCli(["verify", "plan", TASK_ID], cwd);
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/Verification run planned: (run-[0-9a-f-]+)/);
  assert.ok(match, result.stdout);
  return match[1];
}

async function writeProposalDocument(cwd, runId, endpoint) {
  const runDir = join(cwd, ".agent-qa", "verification-runs", runId);
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  const snapshot = JSON.parse(await readFile(join(runDir, "requirements.snapshot.json"), "utf8"));
  const now = "2026-12-22T12:00:00.000Z";
  const doc = {
    schemaVersion: 1,
    runId,
    taskId: TASK_ID,
    requirementSet: {
      version: snapshot.version,
      contentHash: run.requirementSet.contentHash,
    },
    createdAt: now,
    updatedAt: now,
    context: {
      hash: "a".repeat(64),
      contextChars: 0,
      includedFileCount: 0,
      includedFiles: [],
      truncated: false,
      redacted: false,
      provider: {
        id: "ollama",
        name: "Ollama",
        model: "qwen-test",
        endpoint,
      },
      generatedAt: now,
    },
    history: [],
    proposals: [
      {
        id: "PROP-001",
        requirementId: "REQ-001",
        criterionIndex: 0,
        targetCriterion: snapshot.requirements[0].acceptanceCriteria[0],
        baseCriterionHash: null,
        method: "file-inspection",
        fileCheck: { type: "file-exists", path: "README.md" },
        rationale: "Checks that README.md exists.",
        status: "rejected",
        rejectionReason: "Not needed for this review.",
        rejectedBy: "human",
        staleReason: null,
        appliedCheckId: null,
        createdAt: now,
        updatedAt: now,
        reviewedAt: now,
        validation: { valid: false, errors: [] },
      },
    ],
  };
  const path = join(runDir, "proposals.json");
  await writeFile(path, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return { doc, path };
}

function assertNoMarkers(text, markers, label) {
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, `${label} leaked ${marker}`);
  }
}

test("requirements outputs redact the stored endpoint in text and JSON without changing the stored document", async (t) => {
  const cwd = await createProject(t);
  const requirementPath = join(cwd, ".agent-qa", "requirements", `${TASK_ID}.v1.json`);
  const storedBefore = await readFile(requirementPath, "utf8");
  const secrets = ["alice", "password", "ENDPOINT-SECRET", "fragment"];
  const cases = [
    [["requirements", "show", TASK_ID, "--json"], true],
    [["requirements", "show", TASK_ID], false],
    [["requirements", "status", TASK_ID, "--json"], true],
    [["requirements", "status", TASK_ID], false],
    [["requirements", "list", "--json"], true],
    [["requirements", "list"], false],
    [["requirements", "validate", TASK_ID, "--json"], true],
    [["requirements", "validate", TASK_ID], false],
  ];
  for (const [args, expectsRedactedEndpoint] of cases) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stderr, "", args.join(" "));
    assertNoMarkers(result.stdout, secrets, args.join(" "));
    if (expectsRedactedEndpoint) {
      assert.ok(
        result.stdout.includes(REDACTED_ENDPOINT),
        `${args.join(" ")} did not show the safe endpoint`,
      );
    }
  }
  assert.equal(await readFile(requirementPath, "utf8"), storedBefore);

  for (const args of [
    ["requirements", "approve", TASK_ID, "--json"],
    ["requirements", "approve", TASK_ID],
  ]) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stderr, "", args.join(" "));
    assertNoMarkers(result.stdout, secrets, args.join(" "));
    if (args.includes("--json")) {
      assert.ok(result.stdout.includes(REDACTED_ENDPOINT));
    }
  }
  const storedAfter = await readFile(requirementPath, "utf8");
  assert.equal(storedAfter.includes(UNSAFE_ENDPOINT), true);
});

test("verify proposals, proposal show, and coverage redact the stored provider endpoint", async (t) => {
  const cwd = await createProject(t);
  const runId = await createApprovedPlannedRun(t, cwd);
  await writeProposalDocument(cwd, runId, UNSAFE_ENDPOINT);
  const secrets = ["alice", "password", "ENDPOINT-SECRET", "fragment"];

  const commands = [
    [["verify", "proposals", runId, "--json"], true],
    [["verify", "proposals", runId], false],
    [["verify", "proposal", "show", runId, "PROP-001", "--json"], true],
    [["verify", "proposal", "show", runId, "PROP-001"], false],
    [["verify", "coverage", runId, "--json"], true],
    [["verify", "coverage", runId], false],
  ];
  for (const [args, expectsRedactedEndpoint] of commands) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stderr, "", args.join(" "));
    assertNoMarkers(result.stdout, secrets, args.join(" "));
    if (expectsRedactedEndpoint) {
      assert.ok(
        result.stdout.includes(REDACTED_ENDPOINT),
        `${args.join(" ")} did not show the safe endpoint`,
      );
    }
  }
});

test("verify propose reports malformed configuration as CONFIG_READ_FAILED in JSON and text", async (t) => {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, ".agent-qa/config.json", '{"apiKey":"CONFIG-SECRET"');
  for (const args of [
    ["verify", "propose", "run-malformed", "--json"],
    ["verify", "propose", "run-malformed"],
  ]) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.equal(result.stderr.includes("CONFIG-SECRET"), false, args.join(" "));
    if (args.includes("--json")) {
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "CONFIG_READ_FAILED");
      assert.match(payload.error.message, /not valid JSON/);
    } else {
      assert.match(result.stderr, /^Code: CONFIG_READ_FAILED$/m);
      assert.match(result.stderr, /not valid JSON/);
    }
  }
});

test("ordinary commands reject a linked .agent-qa root without reading external metadata", async (t) => {
  const cwd = await tempDir(t);
  const external = await tempDir(t, "veriqo-safe-read-external-");
  const externalConfig = makeConfig(cwd, {
    project: { name: "EXTERNAL-CONFIG-NAME", root: resolve(cwd), setup: {} },
    codingAgent: { name: "EXTERNAL-AGENT-NAME", source: "user" },
    promptCapture: { enabled: true },
    requirementsExtraction: {
      provider: "ollama",
      model: "EXTERNAL-MODEL",
      providers: {
        ollama: { endpoint: "http://localhost:11434/api?token=EXTERNAL-ENDPOINT-SECRET" },
      },
    },
  });
  await writeProjectFile(external, "config.json", `${JSON.stringify(externalConfig, null, 2)}\n`);
  const externalTask = makeTask(cwd);
  externalTask.id = "task-external";
  externalTask.originalPrompt.text = "EXTERNAL-PROMPT-MARKER";
  await writeProjectFile(external, "tasks/task-external.json", `${JSON.stringify(externalTask)}\n`);
  const externalSet = makeRequirementSet(cwd, { endpoint: UNSAFE_ENDPOINT });
  externalSet.taskId = "task-external";
  externalSet.requirements[0].description = "EXTERNAL-REQ-MARKER";
  await writeProjectFile(
    external,
    "requirements/task-external.v1.json",
    `${JSON.stringify(externalSet, null, 2)}\n`,
  );
  await writeProjectFile(external, ".gitignore", `# EXTERNAL-GITIGNORE-MARKER\n${agentQaIgnoreText}`);
  await writeProjectFile(external, "EXTERNAL-FILENAME-CONFIG.json", "marker\n");
  if (!(await createDirectoryLinkOrSkip(t, external, join(cwd, ".agent-qa")))) return;

  const markers = [
    "EXTERNAL-CONFIG-NAME",
    "EXTERNAL-AGENT-NAME",
    "EXTERNAL-MODEL",
    "EXTERNAL-PROMPT-MARKER",
    "EXTERNAL-REQ-MARKER",
    "EXTERNAL-ENDPOINT-SECRET",
    "EXTERNAL-FILENAME-CONFIG.json",
    "EXTERNAL-GITIGNORE-MARKER",
    "alice",
    "password",
    "ENDPOINT-SECRET",
    "fragment",
  ];
  const commands = [
    ["init"],
    ["requirements", "configure", "--json"],
    ["requirements", "configure"],
    ["requirements", "list", "--json"],
    ["requirements", "list"],
    ["tasks", "status", "--json"],
    ["tasks", "status"],
    ["tasks", "list", "--json"],
  ];
  for (const args of commands) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assertNoMarkers(result.stderr, markers, args.join(" "));
    assert.match(result.stderr, /symbolic link or junction/i, args.join(" "));
    if (args.includes("--json")) {
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "CONFIG_READ_FAILED", args.join(" "));
    }
  }
  assert.equal(
    await readFile(join(external, "tasks", "task-external.json"), "utf8").then((text) =>
      text.includes("EXTERNAL-PROMPT-MARKER"),
    ),
    true,
  );
});

test("ordinary commands reject linked configuration and nested storage files without reading external data", async (t) => {
  const external = await tempDir(t, "veriqo-safe-read-linked-");
  const externalTask = makeTask(resolve(external));
  externalTask.originalPrompt.text = "EXTERNAL-TASK-PROMPT";
  await writeProjectFile(external, "EXTERNAL-TASK-FILENAME.json", `${JSON.stringify(externalTask)}\n`);
  const externalSet = makeRequirementSet(external, { endpoint: UNSAFE_ENDPOINT });
  externalSet.requirements[0].description = "EXTERNAL-REQ-MARKER";
  await writeProjectFile(
    external,
    "EXTERNAL-REQ-FILENAME.json",
    `${JSON.stringify(externalSet, null, 2)}\n`,
  );
  const externalConfig = makeConfig(external, {
    project: { name: "EXTERNAL-CONFIG-NAME", root: resolve(external), setup: {} },
    requirementsExtraction: {
      provider: "ollama",
      model: "EXTERNAL-MODEL",
      providers: {
        ollama: { endpoint: "http://localhost:11434/api?token=EXTERNAL-CONFIG-SECRET" },
      },
    },
  });
  await writeProjectFile(
    external,
    "EXTERNAL-CONFIG-FILENAME.json",
    `${JSON.stringify(externalConfig, null, 2)}\n`,
  );
  const markers = [
    "EXTERNAL-TASK-PROMPT",
    "EXTERNAL-REQ-MARKER",
    "EXTERNAL-CONFIG-NAME",
    "EXTERNAL-MODEL",
    "EXTERNAL-CONFIG-SECRET",
    "EXTERNAL-TASK-FILENAME.json",
    "EXTERNAL-REQ-FILENAME.json",
    "EXTERNAL-CONFIG-FILENAME.json",
    "alice",
    "password",
    "ENDPOINT-SECRET",
    "fragment",
  ];

  await t.test("linked config file", async (t) => {
    const cwd = await createProject(t);
    const configPath = join(cwd, ".agent-qa", "config.json");
    await rm(configPath);
    if (!(await createFileLinkOrSkip(t, join(external, "EXTERNAL-CONFIG-FILENAME.json"), configPath))) {
      return;
    }
    for (const args of [
      ["requirements", "configure", "--json"],
      ["tasks", "status", "--json"],
    ]) {
      const result = await runCli(args, cwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, markers, args.join(" "));
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "CONFIG_READ_FAILED");
      assert.match(payload.error.message, /symbolic link or junction|regular file/i);
    }
  });

  await t.test("linked tasks directory and task file", async (t) => {
    const cwd = await createProject(t);
    const tasksDir = join(cwd, ".agent-qa", "tasks");
    await rm(tasksDir, { recursive: true, force: true });
    await mkdir(join(external, "linked-tasks"), { recursive: true });
    await writeFile(
      join(external, "linked-tasks", "task-external.json"),
      await readFile(join(external, "EXTERNAL-TASK-FILENAME.json"), "utf8"),
      "utf8",
    );
    if (!(await createDirectoryLinkOrSkip(t, join(external, "linked-tasks"), tasksDir))) return;
    for (const args of [
      ["tasks", "status", "--json"],
      ["tasks", "list", "--json"],
      ["tasks", "show", "task-external", "--json"],
    ]) {
      const result = await runCli(args, cwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, markers, args.join(" "));
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED", args.join(" "));
    }

    const fileCwd = await createProject(t);
    const taskPath = join(fileCwd, ".agent-qa", "tasks", `${TASK_ID}.json`);
    await rm(taskPath);
    if (
      !(await createFileLinkOrSkip(
        t,
        join(external, "EXTERNAL-TASK-FILENAME.json"),
        taskPath,
      ))
    ) {
      return;
    }
    for (const args of [
      ["tasks", "show", TASK_ID, "--json"],
      ["tasks", "list", "--json"],
    ]) {
      const result = await runCli(args, fileCwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, markers, args.join(" "));
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED", args.join(" "));
    }
  });

  await t.test("linked requirements directory and requirement file", async (t) => {
    const cwd = await createProject(t);
    const requirementsDir = join(cwd, ".agent-qa", "requirements");
    await rm(requirementsDir, { recursive: true, force: true });
    await mkdir(join(external, "linked-requirements"), { recursive: true });
    await writeFile(
      join(external, "linked-requirements", `${TASK_ID}.v1.json`),
      await readFile(join(external, "EXTERNAL-REQ-FILENAME.json"), "utf8"),
      "utf8",
    );
    if (!(await createDirectoryLinkOrSkip(t, join(external, "linked-requirements"), requirementsDir))) {
      return;
    }
    for (const args of [
      ["requirements", "list", "--json"],
      ["requirements", "show", TASK_ID, "--json"],
    ]) {
      const result = await runCli(args, cwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, markers, args.join(" "));
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED", args.join(" "));
    }

    const fileCwd = await createProject(t);
    const requirementPath = join(fileCwd, ".agent-qa", "requirements", `${TASK_ID}.v1.json`);
    await rm(requirementPath);
    if (
      !(await createFileLinkOrSkip(
        t,
        join(external, "EXTERNAL-REQ-FILENAME.json"),
        requirementPath,
      ))
    ) {
      return;
    }
    for (const args of [
      ["requirements", "show", TASK_ID, "--json"],
      ["requirements", "list", "--json"],
    ]) {
      const result = await runCli(args, fileCwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, markers, args.join(" "));
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED", args.join(" "));
    }
  });

  await t.test("linked verification run and proposals files", async (t) => {
    const cwd = await createProject(t);
    const runId = "run-linked";
    const externalRun = join(external, "EXTERNAL-RUN-FILENAME.json");
    const runData = {
      schemaVersion: 1,
      id: runId,
      taskId: TASK_ID,
      project: { name: "EXTERNAL-RUN-MARKER", directory: resolve(cwd) },
      requirementSet: { version: 1, contentHash: "b".repeat(64), approvedAt: "2026-12-22T12:00:00.000Z" },
      status: "planned",
      createdAt: "2026-12-22T12:00:00.000Z",
    };
    await writeProjectFile(external, "EXTERNAL-RUN-FILENAME.json", `${JSON.stringify(runData)}\n`);
    const runPath = join(cwd, ".agent-qa", "verification-runs", runId, "run.json");
    await mkdir(dirname(runPath), { recursive: true });
    if (!(await createFileLinkOrSkip(t, externalRun, runPath))) return;
    let result = await runCli(["verify", "show", runId, "--json"], cwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assertNoMarkers(result.stderr, [...markers, "EXTERNAL-RUN-MARKER", "EXTERNAL-RUN-FILENAME.json"], "verify show");
    assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED");

    const proposalCwd = await createProject(t);
    const proposalRunId = await createApprovedPlannedRun(t, proposalCwd);
    const externalProposal = join(external, "EXTERNAL-PROPOSAL-FILENAME.json");
    await writeProjectFile(
      external,
      "EXTERNAL-PROPOSAL-FILENAME.json",
      `${JSON.stringify({ marker: "EXTERNAL-PROPOSAL-MARKER" })}\n`,
    );
    const proposalPath = join(
      proposalCwd,
      ".agent-qa",
      "verification-runs",
      proposalRunId,
      "proposals.json",
    );
    if (!(await createFileLinkOrSkip(t, externalProposal, proposalPath))) return;
    for (const args of [
      ["verify", "proposals", proposalRunId, "--json"],
      ["verify", "coverage", proposalRunId, "--json"],
    ]) {
      result = await runCli(args, proposalCwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(
        result.stderr,
        [...markers, "EXTERNAL-PROPOSAL-MARKER", "EXTERNAL-PROPOSAL-FILENAME.json"],
        args.join(" "),
      );
      assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED", args.join(" "));
    }
  });

  await t.test("linked evidence index and evidence file", async (t) => {
    const cwd = await createProject(t);
    const evidenceRunId = "run-evidence";
    const evidenceDir = join(cwd, ".agent-qa", "evidence", evidenceRunId);
    await mkdir(evidenceDir, { recursive: true });
    const externalIndex = join(external, "EXTERNAL-EVIDENCE-INDEX.json");
    await writeProjectFile(
      external,
      "EXTERNAL-EVIDENCE-INDEX.json",
      `${JSON.stringify({ marker: "EXTERNAL-EVIDENCE-MARKER", runId: evidenceRunId, items: [] })}\n`,
    );
    if (!(await createFileLinkOrSkip(t, externalIndex, join(evidenceDir, "index.json")))) return;
    const runDir = join(cwd, ".agent-qa", "verification-runs", evidenceRunId);
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, "run.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        id: evidenceRunId,
        taskId: TASK_ID,
        project: { name: "Evidence test", directory: resolve(cwd) },
        requirementSet: {
          version: 1,
          contentHash: "b".repeat(64),
          approvedAt: "2026-12-22T12:00:00.000Z",
        },
        status: "completed",
        createdAt: "2026-12-22T12:00:00.000Z",
        completedAt: "2026-12-22T12:01:00.000Z",
        overallResult: "PASS",
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(runDir, "verdicts.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        runId: evidenceRunId,
        overallResult: "PASS",
        verdicts: [],
      })}\n`,
      "utf8",
    );
    const cliResult = await runCli(["verify", "show", evidenceRunId, "--json"], cwd);
    assert.equal(cliResult.status, 1);
    assert.equal(cliResult.stdout, "");
    assertNoMarkers(
      cliResult.stderr,
      [...markers, "EXTERNAL-EVIDENCE-MARKER", "EXTERNAL-EVIDENCE-INDEX.json"],
      "verify show evidence index",
    );
    assert.equal(
      JSON.parse(cliResult.stderr).error.code,
      "STORAGE_SYMLINK_BLOCKED",
      "verify show evidence index",
    );
    await assert.rejects(
      () => verifyEvidenceIntegrity(cwd, evidenceRunId),
      (error) => {
        assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
        assertNoMarkers(
          error.message,
          [...markers, "EXTERNAL-EVIDENCE-MARKER", "EXTERNAL-EVIDENCE-INDEX.json"],
          "evidence index",
        );
        return true;
      },
    );

    const fileCwd = await createProject(t);
    const fileEvidenceRunId = "run-evidence-file";
    const fileEvidenceDir = join(fileCwd, ".agent-qa", "evidence", fileEvidenceRunId);
    await mkdir(fileEvidenceDir, { recursive: true });
    const externalEvidence = join(external, "EXTERNAL-EVIDENCE-FILE.json");
    await writeProjectFile(
      external,
      "EXTERNAL-EVIDENCE-FILE.json",
      `${JSON.stringify({ marker: "EXTERNAL-EVIDENCE-MARKER" })}\n`,
    );
    const index = {
      schemaVersion: 1,
      runId: fileEvidenceRunId,
      createdAt: "2026-12-22T12:00:00.000Z",
      items: [
        {
          id: "EV-0001",
          kind: "file-inspection",
          method: "file-inspection",
          requirementIds: ["REQ-001"],
          checkIds: [],
          criterionIndex: 0,
          createdAt: "2026-12-22T12:00:00.000Z",
          summary: "Exists",
          file: "ev-0001.json",
          contentHash: "c".repeat(64),
          size: 10,
        },
      ],
    };
    await writeFile(join(fileEvidenceDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");
    if (
      !(await createFileLinkOrSkip(
        t,
        externalEvidence,
        join(fileEvidenceDir, "ev-0001.json"),
      ))
    ) {
      return;
    }
    await assert.rejects(
      () => verifyEvidenceIntegrity(fileCwd, fileEvidenceRunId),
      (error) => {
        assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
        assertNoMarkers(
          error.message,
          [...markers, "EXTERNAL-EVIDENCE-MARKER", "EXTERNAL-EVIDENCE-FILE.json"],
          "evidence file",
        );
        return true;
      },
    );
  });
});

test("hard-linked config and managed JSON files are rejected by doctor and ordinary commands", async (t) => {
  const outside = await tempDir(t, "veriqo-safe-read-hardlink-");
  const externalConfig = join(outside, "EXTERNAL-CONFIG-FILENAME.json");
  const externalConfigData = makeConfig(outside, {
    project: { name: "EXTERNAL-HARDLINK-CONFIG", root: resolve(outside), setup: {} },
    requirementsExtraction: {
      provider: "ollama",
      model: "EXTERNAL-HARDLINK-MODEL",
      providers: {
        ollama: { endpoint: "http://localhost:11434/api?token=EXTERNAL-HARDLINK-SECRET" },
      },
    },
  });
  await writeProjectFile(
    outside,
    "EXTERNAL-CONFIG-FILENAME.json",
    `${JSON.stringify(externalConfigData, null, 2)}\n`,
  );
  const configCwd = await tempDir(t);
  await mkdir(join(configCwd, ".agent-qa"), { recursive: true });
  const configPath = join(configCwd, ".agent-qa", "config.json");
  if (!(await createHardLinkOrSkip(t, externalConfig, configPath))) return;
  assert.equal((await lstat(configPath)).nlink, 2);
  const configMarkers = [
    "EXTERNAL-HARDLINK-CONFIG",
    "EXTERNAL-HARDLINK-MODEL",
    "EXTERNAL-HARDLINK-SECRET",
    "EXTERNAL-CONFIG-FILENAME.json",
  ];

  let result = await runCli(["doctor", "--json"], configCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assertNoMarkers(result.stdout, configMarkers, "doctor");
  const doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, false);
  const configuration = doctor.checks.find((check) => check.id === "configuration");
  assert.equal(configuration.level, "error");
  assert.match(configuration.message, /more than one hard link/);
  const hardLinks = doctor.checks.find((check) => check.id === "storage-hard-links");
  assert.equal(hardLinks.ok, false);
  assert.equal(hardLinks.level, "error");
  assert.ok(hardLinks.details.paths.includes(".agent-qa/config.json"));
  assert.match(hardLinks.message, /Hard-linked files were found/);
  assert.deepEqual(
    doctor.checks.some((check) => JSON.stringify(check).includes("EXTERNAL-HARDLINK")),
    false,
  );

  result = await runCli(["integrations", "doctor", "--json"], configCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assertNoMarkers(result.stdout, configMarkers, "integrations doctor");
  assert.match(
    JSON.parse(result.stdout).checks.find((check) => check.id === "configuration").message,
    /more than one hard link/,
  );

  for (const args of [
    ["requirements", "configure", "--json"],
    ["requirements", "list", "--json"],
    ["tasks", "status", "--json"],
    ["verify", "propose", "run-hardlink", "--json"],
  ]) {
    result = await runCli(args, configCwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assertNoMarkers(result.stderr, configMarkers, args.join(" "));
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.error.code, "CONFIG_READ_FAILED", args.join(" "));
    assert.match(payload.error.message, /hard link/);
  }
  assert.equal(
    await readFile(externalConfig, "utf8").then((text) => text.includes("EXTERNAL-HARDLINK-CONFIG")),
    true,
  );

  const taskCwd = await createProject(t);
  const externalTask = join(outside, "EXTERNAL-TASK-HARDLINK.json");
  const externalTaskData = makeTask(taskCwd);
  externalTaskData.originalPrompt.text = "EXTERNAL-HARDLINK-PROMPT";
  await writeProjectFile(
    outside,
    "EXTERNAL-TASK-HARDLINK.json",
    `${JSON.stringify(externalTaskData, null, 2)}\n`,
  );
  const taskPath = join(taskCwd, ".agent-qa", "tasks", `${TASK_ID}.json`);
  await rm(taskPath);
  if (!(await createHardLinkOrSkip(t, externalTask, taskPath))) return;
  const taskMarkers = [
    "EXTERNAL-HARDLINK-PROMPT",
    "EXTERNAL-TASK-HARDLINK.json",
  ];
  result = await runCli(["doctor", "--json"], taskCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assertNoMarkers(result.stdout, taskMarkers, "doctor task hardlink");
  const taskDoctor = JSON.parse(result.stdout);
  assert.equal(
    taskDoctor.checks.find((check) => check.id === "storage-hard-links").ok,
    false,
  );
  assert.ok(
    taskDoctor.checks
      .find((check) => check.id === "storage-hard-links")
      .details.paths.includes(`.agent-qa/tasks/${TASK_ID}.json`),
  );
  for (const args of [
    ["tasks", "list", "--json"],
    ["tasks", "status", "--json"],
    ["tasks", "show", TASK_ID, "--json"],
  ]) {
    result = await runCli(args, taskCwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assertNoMarkers(result.stderr, taskMarkers, args.join(" "));
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.error.code, "STORAGE_HARDLINK_BLOCKED", args.join(" "));
    assert.match(payload.error.message, /more than one hard link/);
  }

  const requirementCwd = await createProject(t);
  const externalSet = join(outside, "EXTERNAL-REQ-HARDLINK.json");
  const externalSetData = makeRequirementSet(requirementCwd, { endpoint: UNSAFE_ENDPOINT });
  externalSetData.requirements[0].description = "EXTERNAL-HARDLINK-REQ-MARKER";
  await writeProjectFile(
    outside,
    "EXTERNAL-REQ-HARDLINK.json",
    `${JSON.stringify(externalSetData, null, 2)}\n`,
  );
  const requirementPath = join(requirementCwd, ".agent-qa", "requirements", `${TASK_ID}.v1.json`);
  await rm(requirementPath);
  if (!(await createHardLinkOrSkip(t, externalSet, requirementPath))) return;
  const requirementMarkers = [
    "EXTERNAL-HARDLINK-REQ-MARKER",
    "EXTERNAL-REQ-HARDLINK.json",
    "ENDPOINT-SECRET",
    "alice",
    "password",
    "fragment",
  ];
  for (const args of [
    ["requirements", "list", "--json"],
    ["requirements", "show", TASK_ID, "--json"],
    ["requirements", "validate", TASK_ID, "--json"],
    ["requirements", "approve", TASK_ID, "--json"],
  ]) {
    result = await runCli(args, requirementCwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assertNoMarkers(result.stderr, requirementMarkers, args.join(" "));
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.error.code, "STORAGE_HARDLINK_BLOCKED", args.join(" "));
  }

  const evidenceCwd = await createProject(t);
  const evidenceDir = join(evidenceCwd, ".agent-qa", "evidence", "run-hardlink-evidence");
  await mkdir(evidenceDir, { recursive: true });
  const externalEvidenceIndex = join(outside, "EXTERNAL-EVIDENCE-HARDLINK.json");
  await writeProjectFile(
    outside,
    "EXTERNAL-EVIDENCE-HARDLINK.json",
    `${JSON.stringify({ marker: "EXTERNAL-HARDLINK-EVIDENCE-MARKER", items: [] })}\n`,
  );
  if (
    !(await createHardLinkOrSkip(
      t,
      externalEvidenceIndex,
      join(evidenceDir, "index.json"),
    ))
  ) {
    return;
  }
  await assert.rejects(
    () => verifyEvidenceIntegrity(evidenceCwd, "run-hardlink-evidence"),
    (error) => {
      assert.equal(error.code, "STORAGE_HARDLINK_BLOCKED");
      assertNoMarkers(
        error.message,
        ["EXTERNAL-HARDLINK-EVIDENCE-MARKER", "EXTERNAL-EVIDENCE-HARDLINK.json"],
        "evidence hardlink",
      );
      return true;
    },
  );
});

test("healthy projects continue to work with safe storage reads", async (t) => {
  const cwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  let result = await runCli(["requirements", "configure", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).endpoint, "http://localhost:11434");

  result = await runCli(["tasks", "status", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptCaptureEnabled, true);
  assert.equal(JSON.parse(result.stdout).tasksCount, 1);

  result = await runCli(["tasks", "list", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).tasks[0].id, TASK_ID);

  result = await runCli(["tasks", "show", TASK_ID, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).task.id, TASK_ID);

  result = await runCli(["requirements", "show", TASK_ID, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).set.provider.endpoint, "http://localhost:11434");

  result = await runCli(["requirements", "list", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).requirementSets.length, 1);

  result = await runCli(["requirements", "validate", TASK_ID, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).valid, true);

  result = await runCli(["requirements", "approve", TASK_ID, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).approved, true);
  assert.equal(JSON.parse(result.stdout).set.provider.endpoint, "http://localhost:11434");
});

test("doctor reports hard links without failing healthy projects", async (t) => {
  const cwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const result = await runCli(["doctor", "--json"], cwd);
  const doctor = JSON.parse(result.stdout);
  const hardLinks = doctor.checks.find((check) => check.id === "storage-hard-links");
  assert.equal(hardLinks.ok, true);
  assert.equal(hardLinks.level, "info");
  assert.match(hardLinks.message, /No hard-linked files/);
});

test("verify run rejects linked evidence and reports paths before probing external files", async (t) => {
  for (const kind of ["evidence", "reports"]) {
    await t.test(kind, async (t) => {
      const cwd = await createProject(t, {
        setOptions: { endpoint: "http://localhost:11434" },
      });
      const runId = await createApprovedPlannedRun(t, cwd);
      const external = await tempDir(t, `veriqo-linked-${kind}-`);
      if (kind === "evidence") {
        await writeProjectFile(
          external,
          `${runId}/index.json`,
          `${JSON.stringify({ marker: "EXTERNAL-VERIFY-RUN-MARKER", runId, items: [] })}\n`,
        );
        await rm(join(cwd, ".agent-qa", "evidence"), { recursive: true, force: true });
        if (
          !(await createDirectoryLinkOrSkip(
            t,
            external,
            join(cwd, ".agent-qa", "evidence"),
          ))
        ) {
          return;
        }
      } else {
        await writeProjectFile(
          external,
          `${runId}.json`,
          `${JSON.stringify({ marker: "EXTERNAL-VERIFY-RUN-MARKER" })}\n`,
        );
        await rm(join(cwd, ".agent-qa", "reports"), { recursive: true, force: true });
        if (
          !(await createDirectoryLinkOrSkip(
            t,
            external,
            join(cwd, ".agent-qa", "reports"),
          ))
        ) {
          return;
        }
      }
      const before = await readFile(
        kind === "evidence"
          ? join(external, runId, "index.json")
          : join(external, `${runId}.json`),
        "utf8",
      );
      const result = await runCli(["verify", "run", runId, "--json"], cwd);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assertNoMarkers(result.stderr, ["EXTERNAL-VERIFY-RUN-MARKER"], `verify run ${kind}`);
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED", kind);
      assert.notEqual(payload.error.code, "RUN_ALREADY_COMPLETED", kind);
      assert.equal(
        await readFile(
          kind === "evidence"
            ? join(external, runId, "index.json")
            : join(external, `${runId}.json`),
          "utf8",
        ),
        before,
      );
    });
  }
});

test("linked event and verification storage paths are rejected", async (t) => {
  await t.test("linked events directory", async (t) => {
    const cwd = await createProject(t, {
      setOptions: { endpoint: "http://localhost:11434" },
    });
    const external = await tempDir(t, "veriqo-linked-events-");
    await writeProjectFile(
      external,
      "EXTERNAL-EVENT-FILENAME.json",
      `${JSON.stringify({ marker: "EXTERNAL-EVENT-MARKER" })}\n`,
    );
    if (!(await createDirectoryLinkOrSkip(t, external, join(cwd, ".agent-qa", "events")))) {
      return;
    }
    for (const args of [
      ["tasks", "list", "--json"],
      ["tasks", "show", TASK_ID, "--json"],
    ]) {
      const result = await runCli(args, cwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, ["EXTERNAL-EVENT-MARKER"], args.join(" "));
      assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED");
    }
  });

  await t.test("linked verification-runs directory", async (t) => {
    const cwd = await createProject(t, {
      setOptions: { endpoint: "http://localhost:11434" },
    });
    const approved = await runCli(["requirements", "approve", TASK_ID, "--json"], cwd);
    assert.equal(approved.status, 0, approved.stderr);
    const external = await tempDir(t, "veriqo-linked-runs-");
    await writeProjectFile(
      external,
      "run-external/run.json",
      `${JSON.stringify({ marker: "EXTERNAL-RUNS-MARKER" })}\n`,
    );
    await rm(join(cwd, ".agent-qa", "verification-runs"), { recursive: true, force: true });
    if (
      !(await createDirectoryLinkOrSkip(
        t,
        external,
        join(cwd, ".agent-qa", "verification-runs"),
      ))
    ) {
      return;
    }
    let result = await runCli(["verify", "show", "run-external", "--json"], cwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assertNoMarkers(result.stderr, ["EXTERNAL-RUNS-MARKER"], "verify show linked runs");
    assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED");

    result = await runCli(["verify", "plan", TASK_ID], cwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assertNoMarkers(result.stderr, ["EXTERNAL-RUNS-MARKER"], "verify plan linked runs");
    assert.match(result.stderr, /^Code: STORAGE_SYMLINK_BLOCKED$/m);
  });

  await t.test("linked nested run directory", async (t) => {
    const cwd = await createProject(t, {
      setOptions: { endpoint: "http://localhost:11434" },
    });
    const runId = await createApprovedPlannedRun(t, cwd);
    const external = await tempDir(t, "veriqo-linked-run-dir-");
    await writeProjectFile(
      external,
      "run.json",
      `${JSON.stringify({ marker: "EXTERNAL-RUN-DIR-MARKER" })}\n`,
    );
    await writeProjectFile(
      external,
      "proposals.json",
      `${JSON.stringify({ marker: "EXTERNAL-RUN-DIR-MARKER" })}\n`,
    );
    const runDir = join(cwd, ".agent-qa", "verification-runs", runId);
    await rm(runDir, { recursive: true, force: true });
    if (!(await createDirectoryLinkOrSkip(t, external, runDir))) return;
    for (const args of [
      ["verify", "show", runId, "--json"],
      ["verify", "proposals", runId, "--json"],
      ["verify", "coverage", runId, "--json"],
    ]) {
      const result = await runCli(args, cwd);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "", args.join(" "));
      assertNoMarkers(result.stderr, ["EXTERNAL-RUN-DIR-MARKER"], args.join(" "));
      assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED");
    }
  });
});

test("hard-linked existing write targets are rejected without replacement", async (t) => {
  const outside = await tempDir(t, "veriqo-write-hardlink-");
  const cwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const runId = await createApprovedPlannedRun(t, cwd);
  let result = await runCli(["verify", "run", runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  await writeProposalDocument(cwd, runId, "http://localhost:11434");

  const atomicTargets = [
    `.agent-qa/verification-runs/${runId}/run.json`,
    `.agent-qa/verification-runs/${runId}/plan.json`,
    `.agent-qa/verification-runs/${runId}/requirements.snapshot.json`,
    `.agent-qa/verification-runs/${runId}/verdicts.json`,
    `.agent-qa/verification-runs/${runId}/context.json`,
    `.agent-qa/verification-runs/${runId}/proposals.json`,
  ];
  for (const [index, relativePath] of atomicTargets.entries()) {
    const target = join(cwd, ...relativePath.split("/"));
    const before = await readFile(target, "utf8");
    const alias = join(outside, `hardlink-${index}-${basename(target)}`);
    if (!(await createHardLinkOrSkip(t, target, alias))) return;
    assert.equal((await lstat(target)).nlink, 2);
    await assert.rejects(
      () => writeFileAtomic(cwd, target, "REPLACED\n"),
      (error) => {
        assert.equal(error.code, "STORAGE_HARDLINK_BLOCKED", relativePath);
        assert.match(error.message, /more than one hard link/);
        assert.equal(error.message.includes(outside), false);
        return true;
      },
    );
    assert.equal(await readFile(target, "utf8"), before, relativePath);
    assert.equal(await readFile(alias, "utf8"), before, relativePath);
    assert.equal((await lstat(target)).nlink, 2, relativePath);
    await rm(alias);
    assert.equal((await lstat(target)).nlink, 1, relativePath);
  }

  await t.test("hard-linked approval write target", async (t) => {
    const approvalCwd = await createProject(t, {
      setOptions: { endpoint: "http://localhost:11434" },
    });
    const externalApproval = join(outside, "EXTERNAL-APPROVAL-WRITE-TARGET.json");
    const externalText = `${JSON.stringify({ marker: "EXTERNAL-APPROVAL-WRITE-MARKER" })}\n`;
    await writeFile(externalApproval, externalText, "utf8");
    const approvalPath = join(
      approvalCwd,
      ".agent-qa",
      "requirements",
      `${TASK_ID}.v1.approval.json`,
    );
    if (!(await createHardLinkOrSkip(t, externalApproval, approvalPath))) return;
    result = await runCli(["requirements", "approve", TASK_ID, "--json"], approvalCwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assertNoMarkers(result.stderr, ["EXTERNAL-APPROVAL-WRITE-MARKER"], "approve hardlink");
    assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_HARDLINK_BLOCKED");
    assert.equal(await readFile(approvalPath, "utf8"), externalText);
    assert.equal(await readFile(externalApproval, "utf8"), externalText);
    assert.equal((await lstat(approvalPath)).nlink, 2);
  });

  await t.test("hard-linked .gitignore exclusive write and setup", async (t) => {
    const gitCwd = await tempDir(t);
    const externalIgnore = join(outside, "EXTERNAL-GITIGNORE-WRITE-TARGET");
    const externalText = `EXTERNAL-GITIGNORE-WRITE-MARKER\n${agentQaIgnoreText}`;
    await writeFile(externalIgnore, externalText, "utf8");
    await mkdir(join(gitCwd, ".agent-qa"), { recursive: true });
    const ignorePath = join(gitCwd, ".agent-qa", ".gitignore");
    if (!(await createHardLinkOrSkip(t, externalIgnore, ignorePath))) return;
    await assert.rejects(
      () => writeFileExclusive(gitCwd, ignorePath, agentQaIgnoreText),
      (error) => {
        assert.equal(error.code, "STORAGE_HARDLINK_BLOCKED");
        assert.match(error.message, /more than one hard link/);
        return true;
      },
    );
    assert.equal(await readFile(ignorePath, "utf8"), externalText);
    await writeProjectFile(gitCwd, "README.md", "# Setup App\n");
    result = await runCli(["setup", "--agent", "Claude Code", "--json"], gitCwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assertNoMarkers(result.stderr, ["EXTERNAL-GITIGNORE-WRITE-MARKER"], "setup hardlink gitignore");
    assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_HARDLINK_BLOCKED");
    assert.equal(await readFile(ignorePath, "utf8"), externalText);
    assert.equal(await readFile(externalIgnore, "utf8"), externalText);
    assert.equal((await lstat(ignorePath)).nlink, 2);
    await assert.rejects(
      () => lstat(join(gitCwd, ".agent-qa", "config.json")),
      (error) => error.code === "ENOENT",
    );
  });
});

test("storeEvent propagates storage safety errors from unsafe event and task storage", async (t) => {
  const cwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  await mkdir(join(cwd, ".agent-qa", "events"), { recursive: true });
  const event = {
    schemaVersion: 1,
    type: "session.end",
    agent: "claude-code",
    sessionId: "session-store-event",
    cwd,
    timestamp: "2026-12-22T10:00:00.000Z",
    details: { hookEvent: "SessionEnd", eventId: "event-safe-1" },
  };
  const eventPath = await storeEvent({ cwd, event });
  const storedBefore = await readFile(eventPath, "utf8");
  const outside = await tempDir(t, "veriqo-store-event-external-");
  await writeProjectFile(
    outside,
    "EXTERNAL-TASKS-MARKER.json",
    `${JSON.stringify({ marker: "EXTERNAL-TASKS-MARKER" })}\n`,
  );
  const tasksDir = join(cwd, ".agent-qa", "tasks");
  await rm(tasksDir, { recursive: true, force: true });
  if (!(await createDirectoryLinkOrSkip(t, outside, tasksDir))) return;
  await assert.rejects(
    () => storeEvent({ cwd, event }),
    (error) => {
      assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
      assertNoMarkers(error.message, ["EXTERNAL-TASKS-MARKER"], "storeEvent tasks link");
      return true;
    },
  );
  assert.equal(await readFile(eventPath, "utf8"), storedBefore);

  const eventsCwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const externalEvents = await tempDir(t, "veriqo-store-event-events-");
  await writeProjectFile(
    externalEvents,
    "EXTERNAL-EVENTS-MARKER.json",
    `${JSON.stringify({ marker: "EXTERNAL-EVENTS-MARKER" })}\n`,
  );
  if (
    !(await createDirectoryLinkOrSkip(
      t,
      externalEvents,
      join(eventsCwd, ".agent-qa", "events"),
    ))
  ) {
    return;
  }
  await assert.rejects(
    () =>
      storeEvent({
        cwd: eventsCwd,
        event: {
          ...event,
          cwd: eventsCwd,
          sessionId: "session-linked-events",
          details: { hookEvent: "SessionEnd", eventId: "event-safe-2" },
        },
      }),
    (error) => {
      assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
      assertNoMarkers(error.message, ["EXTERNAL-EVENTS-MARKER"], "storeEvent events link");
      return true;
    },
  );
});

test("requirements task loading preserves storage safety error codes", async (t) => {
  const hardlinkCwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const outside = await tempDir(t, "veriqo-load-task-hardlink-");
  const externalTask = join(outside, "EXTERNAL-TASK-LOAD-TARGET.json");
  const externalTaskData = makeTask(hardlinkCwd);
  externalTaskData.originalPrompt.text = "EXTERNAL-TASK-LOAD-MARKER";
  await writeFile(externalTask, `${JSON.stringify(externalTaskData)}\n`, "utf8");
  const taskPath = join(hardlinkCwd, ".agent-qa", "tasks", `${TASK_ID}.json`);
  await rm(taskPath);
  if (!(await createHardLinkOrSkip(t, externalTask, taskPath))) return;
  let result = await runCli(["requirements", "show", TASK_ID, "--json"], hardlinkCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assertNoMarkers(result.stderr, ["EXTERNAL-TASK-LOAD-MARKER"], "requirements hardlinked task");
  let payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "STORAGE_HARDLINK_BLOCKED");
  assert.match(payload.error.message, /more than one hard link/);

  const linkedCwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const externalTasks = await tempDir(t, "veriqo-load-task-linked-");
  await writeProjectFile(
    externalTasks,
    `${TASK_ID}.json`,
    `${JSON.stringify(makeTask(linkedCwd))}\n`,
  );
  const tasksDir = join(linkedCwd, ".agent-qa", "tasks");
  await rm(tasksDir, { recursive: true, force: true });
  if (!(await createDirectoryLinkOrSkip(t, externalTasks, tasksDir))) return;
  result = await runCli(["requirements", "status", TASK_ID, "--json"], linkedCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "STORAGE_SYMLINK_BLOCKED");

  const malformedCwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  await writeProjectFile(malformedCwd, `.agent-qa/tasks/${TASK_ID}.json`, "{not json");
  result = await runCli(["requirements", "show", TASK_ID, "--json"], malformedCwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "TASK_READ_FAILED");
  assert.equal(payload.error.message.includes("{not json"), false);
});

test("healthy projects keep normal setup and verification writes after hard-link checks", async (t) => {
  const cwd = await createProject(t, {
    setOptions: { endpoint: "http://localhost:11434" },
  });
  const runId = await createApprovedPlannedRun(t, cwd);
  let result = await runCli(["verify", "run", runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = await runCli(["verify", "show", runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).run.status, "completed");

  const setupCwd = await tempDir(t);
  await writeProjectFile(setupCwd, "README.md", "# Setup App\n");
  result = await runCli(["setup", "--agent", "Claude Code", "--json"], setupCwd);
  assert.equal(result.status, 0, result.stderr);
  const setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.integration.state, "installed");
  assert.equal((await lstat(join(setupCwd, ".agent-qa", ".gitignore"))).nlink, 1);
});
