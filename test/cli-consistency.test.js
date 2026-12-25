import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { run } from "../src/cli.js";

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

async function runCli(args, cwd, { env } = {}) {
  const stdout = captureOutput();
  const stderr = captureOutput();
  const saved = new Map();
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
      if (value === undefined || value === null) delete process.env[key];
      else process.env[key] = String(value);
    }
  }
  try {
    const status = await run(args, { stdout, stderr }, cwd);
    return { status, stdout: stdout.text, stderr: stderr.text };
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function tempDir(t, prefix = "veriqo-cli-consistency-") {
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

function makeRequirement(id, description, criterion, promptId, quote) {
  return {
    id,
    description,
    source: {
      type: "original-prompt",
      promptId,
      followUpIndex: null,
      quote,
    },
    classification: "explicit",
    acceptanceCriteria: [criterion],
    verificationApproach: "Inspect the project and check the criterion.",
    priority: "medium",
    assumptions: [],
    ambiguity: null,
    missingInformation: null,
  };
}

async function createCoreProject(t, { approve = false, fileCriteria = false } = {}) {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, "README.md", "# Demo\nHello from the project.\n");
  await writeProjectFile(cwd, "docs/guide.md", "# Guide\n");
  await writeProjectFile(
    cwd,
    "package.json",
    `${JSON.stringify(
      { name: "cli-app", version: "1.0.0", scripts: { test: "node --test" } },
      null,
      2,
    )}\n`,
  );
  await writeProjectFile(
    cwd,
    "test/sample.test.js",
    'import test from "node:test";\nimport assert from "node:assert/strict";\n\ntest("sample feature works", () => {\n  assert.equal(1 + 1, 2);\n});\n',
  );

  let result = await runCli(
    ["setup", "--json", "--agent=Claude Code", "--enable-prompt-capture"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.created, true);
  assert.equal(setup.agent.id, "claude-code");
  assert.equal(setup.integration.id, "claude-code");
  assert.equal(setup.promptCaptureEnabled, true);
  assert.ok(setup.configPath.endsWith("config.json"));

  const prompt = "Build the README and guide";
  result = await runCli(
    [
      "tasks",
      "add",
      "--json",
      "--session=cli-session",
      "--agent=Claude Code",
      prompt,
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const added = JSON.parse(result.stdout);
  assert.equal(added.added, true);
  assert.equal(added.original, true);
  assert.equal(added.task.originalPrompt.text, prompt);
  const taskId = added.task.id;
  const promptId = added.task.originalPrompt.id;

  const set = {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "cli-app", directory: resolve(cwd) },
    extractedAt: "2026-12-23T10:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements: fileCriteria
      ? [
          makeRequirement(
            "REQ-001",
            "The README file exists.",
            "The file `README.md` exists.",
            promptId,
            prompt,
          ),
          makeRequirement(
            "REQ-002",
            "The README contains the greeting.",
            'The file `README.md` contains "Hello".',
            promptId,
            prompt,
          ),
          makeRequirement(
            "REQ-003",
            "The guide file exists.",
            "The file `docs/guide.md` exists.",
            promptId,
            prompt,
          ),
        ]
      : [
          makeRequirement(
            "REQ-001",
            "The README file exists.",
            "The file `README.md` exists.",
            promptId,
            prompt,
          ),
          makeRequirement(
            "REQ-002",
            "Users can see the sign-in heading.",
            "The sign-in heading is visible.",
            promptId,
            prompt,
          ),
          makeRequirement(
            "REQ-003",
            "The guide page is available.",
            "The guide page is visible.",
            promptId,
            prompt,
          ),
        ],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
  await writeProjectFile(
    cwd,
    `.agent-qa/requirements/${taskId}.v1.json`,
    `${JSON.stringify(set, null, 2)}\n`,
  );

  if (approve) {
    result = await runCli(["requirements", "approve", taskId, "--json"], cwd);
    assert.equal(result.status, 0, result.stderr);
  }
  return { cwd, taskId, promptId, set, setup, added };
}

async function startMockOllama(t, proposals) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      requests.push({ method: req.method, url: req.url, body });
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "mock-model:latest" }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "mock-model",
            message: { role: "assistant", content: JSON.stringify({ proposals }) },
            done: true,
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });
  return { endpoint, requests };
}

test("all command and subcommand help works without initialization or file changes", async (t) => {
  const cwd = await tempDir(t);
  const cases = [
    [["--help"], /Usage: veriqo \[options\]/],
    [["init", "--help"], /Usage: veriqo init/],
    [["setup", "--help"], /Usage: veriqo setup \[options\]/],
    [["setup", "-h"], /Usage: veriqo setup \[options\]/],
    [["doctor", "--help"], /Usage: veriqo doctor/],
    [["integrations"], /Usage: veriqo integrations <command>/],
    [["integrations", "--help"], /Usage: veriqo integrations <command>/],
    [["integrations", "list", "--help"], /Usage: veriqo integrations list/],
    [["integrations", "status", "--help"], /Usage: veriqo integrations status/],
    [["integrations", "doctor", "--help"], /Usage: veriqo integrations doctor/],
    [["integrations", "install", "--help"], /Usage: veriqo integrations install/],
    [["integrations", "remove", "--help"], /Usage: veriqo integrations remove/],
    [["tasks"], /Usage: veriqo tasks <command>/],
    [["tasks", "--help"], /Usage: veriqo tasks <command>/],
    [["tasks", "enable", "--help"], /Usage: veriqo tasks enable/],
    [["tasks", "disable", "--help"], /Usage: veriqo tasks disable/],
    [["tasks", "status", "--help"], /Usage: veriqo tasks status/],
    [["tasks", "list", "--help"], /Usage: veriqo tasks list/],
    [["tasks", "show", "--help"], /Usage: veriqo tasks show/],
    [["tasks", "add", "--help"], /Usage: veriqo tasks add/],
    [["requirements"], /Usage: veriqo requirements <command>/],
    [["requirements", "--help"], /Usage: veriqo requirements <command>/],
    [["requirements", "configure", "--help"], /Usage: veriqo requirements configure/],
    [["requirements", "generate", "--help"], /Usage: veriqo requirements generate/],
    [["requirements", "list", "--help"], /Usage: veriqo requirements list/],
    [["requirements", "show", "--help"], /Usage: veriqo requirements show/],
    [["requirements", "validate", "--help"], /Usage: veriqo requirements validate/],
    [["requirements", "approve", "--help"], /Usage: veriqo requirements approve/],
    [["requirements", "status", "--help"], /Usage: veriqo requirements status/],
    [["verify"], /Usage: veriqo verify <command>/],
    [["verify", "--help"], /Usage: veriqo verify <command>/],
    [["verify", "plan", "--help"], /Usage: veriqo verify plan/],
    [["verify", "map", "--help"], /Usage: veriqo verify map/],
    [["verify", "browser", "--help"], /Usage: veriqo verify browser map/],
    [["verify", "browser", "map", "--help"], /Usage: veriqo verify browser map/],
    [["verify", "run", "--help"], /Usage: veriqo verify run/],
    [["verify", "show", "--help"], /Usage: veriqo verify show/],
    [["verify", "completion", "--help"], /Usage: veriqo verify completion/],
    [["verify", "discover", "--help"], /Usage: veriqo verify discover/],
    [["verify", "author", "--help"], /Usage: veriqo verify author <command>/],
    [["verify", "author", "configure", "--help"], /Usage: veriqo verify author configure/],
    [["verify", "propose", "--help"], /Usage: veriqo verify propose/],
    [["verify", "proposals", "--help"], /Usage: veriqo verify proposals/],
    [["verify", "proposal"], /Usage: veriqo verify proposal <show\|accept\|reject>/],
    [["verify", "proposal", "--help"], /Usage: veriqo verify proposal <show\|accept\|reject>/],
    [["verify", "proposal", "show", "--help"], /Usage: veriqo verify proposal show/],
    [["verify", "proposal", "accept", "--help"], /Usage: veriqo verify proposal accept/],
    [["verify", "proposal", "reject", "--help"], /Usage: veriqo verify proposal reject/],
    [["verify", "coverage", "--help"], /Usage: veriqo verify coverage/],
  ];

  const helpCases = [];
  for (const [args, pattern] of cases) {
    helpCases.push([args, pattern]);
    if (args.includes("--help")) {
      helpCases.push([
        args.map((arg) => (arg === "--help" ? "-h" : arg)),
        pattern,
      ]);
    } else if (args.length > 0 && !args.some((arg) => arg.startsWith("-"))) {
      helpCases.push([[...args, "-h"], pattern]);
    }
  }

  for (const [args, pattern] of helpCases) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stderr, "", args.join(" "));
    assert.match(result.stdout, pattern, args.join(" "));
    assert.deepEqual(await readdir(cwd), [], `${args.join(" ")} created files`);
  }
});

test("command errors use stderr, stable codes, JSON errors, and safe usage validation", async (t) => {
  const cwd = await tempDir(t);

  let result = await runCli(["bogus"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Error: Unknown command or option: bogus/m);
  assert.match(result.stderr, /^Code: UNKNOWN_COMMAND$/m);
  assert.match(result.stderr, /^Hint: Run 'veriqo --help'/m);
  assert.match(result.stderr, /^Usage: veriqo --help$/m);

  result = await runCli(["bogus", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  let payload = JSON.parse(result.stderr);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "UNKNOWN_COMMAND");
  assert.match(payload.error.message, /Unknown command or option: bogus/);
  assert.match(payload.error.hint, /veriqo --help/);
  assert.equal(payload.error.usage, "veriqo --help");

  result = await runCli(["requirements", "generate"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Code: INVALID_ARGUMENTS$/m);
  assert.match(result.stderr, /^Usage: veriqo requirements generate <task-id> \[--json\]$/m);

  result = await runCli(["requirements", "generate", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.usage, /^veriqo requirements generate /);

  result = await runCli(["tasks", "show", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.usage, /^veriqo tasks show <id>/);

  result = await runCli(["verify", "map", "run-1", "REQ-001", "0", "TEST-001", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.message, /positive integer/);

  result = await runCli(["verify", "run", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.usage, /^veriqo verify run /);

  result = await runCli(
    ["verify", "run", "--allow-server=true", "--json"],
    cwd,
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.message, /Option --allow-server does not take a value\./);
  assert.doesNotMatch(payload.error.message, /^Usage: /);
  assert.match(payload.error.usage, /^veriqo verify run /);

  for (const [args, pattern] of [
    [["verify", "run", "run-1", "--allow-browser", "--json"], /Missing value for --allow-browser\./],
    [["verify", "run", "run-1", "--bogus", "--json"], /Unknown option: --bogus/],
    [["verify", "run", "run-1", "extra", "--json"], /Too many arguments\./],
  ]) {
    result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    payload = JSON.parse(result.stderr);
    assert.equal(payload.error.code, "INVALID_ARGUMENTS", args.join(" "));
    assert.match(payload.error.message, pattern, args.join(" "));
    assert.doesNotMatch(payload.error.message, /^Usage: /, args.join(" "));
    assert.match(payload.error.usage, /^veriqo verify run /, args.join(" "));
  }

  result = await runCli(
    ["requirements", "configure", "--api-key=super-secret-key", "--json"],
    cwd,
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("super-secret-key"), false);
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.hint, /Credentials are not stored/);

  result = await runCli(["init", "--bogus", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.equal(payload.error.usage, "veriqo init");

  result = await runCli(["setup", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "NOT_INITIALIZED");
  assert.match(payload.error.message, /not initialized/i);

  result = await runCli(["setup"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Error: /m);
  assert.match(result.stderr, /^Code: NOT_INITIALIZED$/m);
  assert.match(result.stderr, /^Hint: /m);

  result = await runCli(["integrations", "bogus", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "UNKNOWN_COMMAND");

  result = await runCli(["verify", "browser", "map", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.usage, /verify browser map/);

  assert.deepEqual(await readdir(cwd), []);
});

test("non-interactive commands return command-specific JSON and preserve existing shapes", async (t) => {
  const { cwd, taskId, set } = await createCoreProject(t);

  let result = await runCli(["integrations", "list", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const list = JSON.parse(result.stdout);
  const claude = list.integrations.find((entry) => entry.id === "claude-code");
  assert.ok(claude);
  assert.equal(claude.name, "Claude Code");
  assert.equal(claude.implemented, true);
  assert.ok(Array.isArray(claude.aliases));

  result = await runCli(["integrations", "status", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.id, "claude-code");
  assert.equal(status.installed, true);
  assert.equal(status.working, true);
  assert.equal(status.current, true);
  assert.equal(status.promptCaptureEnabled, true);
  assert.equal(status.configuredAgent, "Claude Code");

  result = await runCli(["integrations", "doctor", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const integrationDoctor = JSON.parse(result.stdout);
  assert.equal(integrationDoctor.ok, true);
  assert.equal(integrationDoctor.integration.id, "claude-code");
  assert.equal(integrationDoctor.configuredAgent, "Claude Code");
  assert.equal(integrationDoctor.promptCaptureEnabled, true);
  assert.ok(integrationDoctor.checks.some((check) => check.id === "hooks-registered"));
  assert.ok(integrationDoctor.checks.some((check) => check.id === "hook-runtime-current"));
  assert.ok(integrationDoctor.checks.some((check) => check.id === "self-test"));
  assert.ok(integrationDoctor.checks.some((check) => check.id === "prompt-capture"));
  assert.equal(typeof integrationDoctor.status, "object");

  result = await runCli(["tasks", "status", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    promptCaptureEnabled: true,
    tasksCount: 1,
    tasksFolder: join(cwd, ".agent-qa", "tasks"),
  });

  result = await runCli(["tasks", "list", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const taskList = JSON.parse(result.stdout);
  assert.equal(taskList.promptCaptureEnabled, true);
  assert.equal(taskList.tasks.length, 1);
  assert.equal(taskList.tasks[0].id, taskId);

  result = await runCli(["tasks", "show", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).task.id, taskId);

  result = await runCli(["tasks", "disable", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const disabled = JSON.parse(result.stdout);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.promptCaptureEnabled, false);
  assert.equal(disabled.tasksKept, true);
  result = await runCli(["tasks", "enable", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptCaptureEnabled, true);
  result = await runCli(["tasks", "status", "--json"], cwd);
  assert.equal(JSON.parse(result.stdout).promptCaptureEnabled, true);

  result = await runCli(
    [
      "requirements",
      "configure",
      "--json",
      "--provider=ollama",
      "--model=qwen-test",
      "--endpoint=http://127.0.0.1:11434",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const configured = JSON.parse(result.stdout);
  assert.deepEqual(configured, {
    ok: true,
    configured: true,
    provider: { id: "ollama", name: "Ollama" },
    model: "qwen-test",
    endpoint: "http://127.0.0.1:11434",
    apiKey: null,
    warning: null,
  });
  result = await runCli(["requirements", "configure", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const configStatus = JSON.parse(result.stdout);
  assert.equal(configStatus.configured, true);
  assert.equal(configStatus.provider.id, "ollama");
  assert.equal(configStatus.model, "qwen-test");
  assert.equal(configStatus.endpoint, "http://127.0.0.1:11434");

  result = await runCli(["requirements", "list", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).requirementSets.length, 1);

  result = await runCli(["requirements", "show", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { set });

  result = await runCli(["requirements", "status", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const reqStatus = JSON.parse(result.stdout);
  assert.equal(reqStatus.taskId, taskId);
  assert.equal(reqStatus.status, "draft");
  assert.equal(reqStatus.latestApprovedVersion, null);
  assert.equal(reqStatus.counts.requirements, 3);
  assert.equal(reqStatus.requirementSetsFolder, join(cwd, ".agent-qa", "requirements"));

  result = await runCli(["requirements", "validate", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const valid = JSON.parse(result.stdout);
  assert.equal(valid.valid, true);
  assert.equal(valid.status, "draft");
  assert.deepEqual(valid.errors, []);

  result = await runCli(["requirements", "approve", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const approved = JSON.parse(result.stdout);
  assert.equal(approved.approved, true);
  assert.equal(approved.alreadyApproved, false);
  assert.equal(approved.taskId, taskId);
  assert.equal(approved.version, 1);
  assert.equal(approved.set.status, "approved");
  assert.match(approved.approvedAt, /^\d{4}-\d{2}-\d{2}T/);

  result = await runCli(["requirements", "show", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).set.status, "approved");

  result = await runCli(["verify", "discover", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const discovery = JSON.parse(result.stdout);
  assert.equal(discovery.packageManager.name, "npm");
  assert.ok(discovery.scripts.some((script) => script.name === "test"));
  assert.ok(discovery.testFiles.some((file) => file.path === "test/sample.test.js"));
  assert.ok(discovery.candidates.length > 0);

  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  assert.match(planned.runId, /^run-/);
  assert.equal(planned.taskId, taskId);
  assert.equal(planned.requirementSet.version, 1);
  assert.equal(planned.requirements, 3);
  assert.equal(planned.plan.requirements.length, 3);
  assert.equal(planned.planPath, join(cwd, ".agent-qa", "verification-runs", planned.runId, "plan.json"));
  assert.ok(planned.snapshotPath.endsWith("requirements.snapshot.json"));
  assert.ok(planned.plan.testCatalog.length > 0);

  result = await runCli(["verify", "show", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  let shown = JSON.parse(result.stdout);
  assert.equal(shown.runId, planned.runId);
  assert.equal(shown.run.status, "planned");
  assert.equal(shown.plan.requirements.length, 3);
  assert.equal(typeof shown.coverage, "object");
  assert.equal(shown.paths.plan, planned.planPath);

  const planFile = JSON.parse(await readFile(planned.planPath, "utf8"));
  planFile.browser = {
    ...(planFile.browser && typeof planFile.browser === "object" ? planFile.browser : {}),
    engine: "playwright",
    browser: "chromium",
    baseUrl: "http://127.0.0.1:4173",
  };
  await writeFile(planned.planPath, `${JSON.stringify(planFile, null, 2)}\n`);
  await writeProjectFile(
    cwd,
    "browser-recipe.json",
    `${JSON.stringify({
      steps: [
        { action: "goto", path: "/" },
        { action: "expect-visible", locator: { role: "heading", name: "Sign in" } },
      ],
    }, null, 2)}\n`,
  );

  result = await runCli(
    [
      "verify",
      "browser",
      "map",
      planned.runId,
      "REQ-002",
      "1",
      "browser-recipe.json",
      "--timeout=5000",
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const mappedBrowser = JSON.parse(result.stdout);
  assert.equal(mappedBrowser.runId, planned.runId);
  assert.equal(mappedBrowser.requirementId, "REQ-002");
  assert.equal(mappedBrowser.criterionNumber, 1);
  assert.equal(mappedBrowser.check.method, "browser");
  assert.equal(mappedBrowser.checkId, mappedBrowser.check.id);
  assert.match(mappedBrowser.baseUrl, /^http:\/\/127\.0\.0\.1:4173\/?$/);
  assert.equal(mappedBrowser.planPath, planned.planPath);

  result = await runCli(["verify", "run", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const runJson = JSON.parse(result.stdout);
  assert.equal(runJson.runId, planned.runId);
  assert.equal(runJson.status, "completed");
  assert.equal(runJson.overallResult, "NEEDS REVIEW");
  assert.equal(runJson.run.status, "completed");
  assert.ok(Array.isArray(runJson.verdicts));
  assert.equal(runJson.verdicts.length, 3);
  assert.equal(typeof runJson.summary, "object");
  assert.ok(runJson.reportPaths.json.endsWith(".json"));
  assert.ok(runJson.reportPaths.markdown.endsWith(".md"));
  assert.ok(runJson.evidenceIndexPath.includes(planned.runId));
  assert.equal(typeof runJson.report, "object");
  assert.match(result.stderr, /Permission required for browser check/);
  assert.doesNotMatch(result.stdout, /Permission required/);
  assert.doesNotThrow(() => JSON.parse(result.stdout));

  result = await runCli(["verify", "show", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  shown = JSON.parse(result.stdout);
  assert.equal(shown.run.status, "completed");
  assert.equal(shown.verdicts.overallResult, "NEEDS REVIEW");
  assert.equal(shown.verdicts.verdicts.length, 3);
  assert.equal(typeof shown.evidenceIntegrity.valid, "boolean");
  assert.equal(shown.context.runId, planned.runId);
  assert.equal(typeof shown.coverage, "object");
  assert.equal(shown.paths.jsonReport, join(cwd, ".agent-qa", "reports", `${planned.runId}.json`));

  result = await runCli(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const completion = JSON.parse(result.stdout);
  assert.equal(completion.taskId, taskId);
  assert.notEqual(completion.result, "COMPLETE");
  assert.ok(Array.isArray(completion.reasons));

  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned2 = JSON.parse(result.stdout);
  assert.notEqual(planned2.runId, planned.runId);
  const candidateId = planned2.plan.testCatalog[0].id;

  result = await runCli(
    [
      "verify",
      "author",
      "configure",
      "--json",
      "--provider=ollama",
      "--model=mock-model",
      "--endpoint=http://127.0.0.1:11434",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const authorConfigured = JSON.parse(result.stdout);
  assert.equal(authorConfigured.ok, true);
  assert.equal(authorConfigured.configured, true);
  assert.equal(authorConfigured.provider.id, "ollama");
  assert.equal(authorConfigured.provider.name, "Ollama");
  assert.equal(authorConfigured.model, "mock-model");
  assert.equal(authorConfigured.endpoint, "http://127.0.0.1:11434");
  assert.equal(authorConfigured.apiKey, null);
  assert.equal(authorConfigured.warning, null);
  result = await runCli(["verify", "author", "configure", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const authorStatus = JSON.parse(result.stdout);
  assert.equal(authorStatus.configured, true);
  assert.equal(authorStatus.provider.id, "ollama");
  assert.equal(authorStatus.model, "mock-model");

  result = await runCli(
    ["verify", "propose", planned2.runId, "--json", "--preview", "--include=README.md"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.runId, planned2.runId);
  assert.equal(preview.preview, true);
  assert.equal(preview.provider.id, "ollama");
  assert.equal(preview.provider.model, "mock-model");
  assert.match(preview.context.hash, /^[a-f0-9]{64}$/);
  assert.ok(preview.context.includedFiles.some((file) => file.path === "README.md"));
  assert.equal(preview.requirements, 3);
  assert.equal(preview.cloud, false);
  assert.match(result.stderr, /Verification authoring context/);
  assert.match(result.stderr, /End of context preview/);
  assert.doesNotMatch(result.stdout, /Verification authoring context/);

  result = await runCli(
    [
      "verify",
      "map",
      planned2.runId,
      "REQ-002",
      "1",
      candidateId,
      "--timeout=5000",
      "--env=CLI_TEST_VAR",
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const mapped = JSON.parse(result.stdout);
  assert.equal(mapped.runId, planned2.runId);
  assert.equal(mapped.requirementId, "REQ-002");
  assert.equal(mapped.criterionNumber, 1);
  assert.equal(mapped.check.testId, candidateId);
  assert.deepEqual(mapped.check.additionalEnv, ["CLI_TEST_VAR"]);
  assert.equal(mapped.test.id, candidateId);
  assert.equal(mapped.checkId, mapped.check.id);
  assert.equal(mapped.planPath, planned2.planPath);

  result = await runCli(["verify", "show", planned2.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  shown = JSON.parse(result.stdout);
  assert.equal(shown.run.status, "planned");
  const req2 = shown.plan.requirements.find((entry) => entry.requirementId === "REQ-002");
  assert.equal(req2.criteria[0].method, "project-tests");
  assert.equal(req2.criteria[0].checks[0].id, mapped.checkId);

  result = await runCli(
    ["verify", "run", planned2.runId, "--json", `--allow-test=${mapped.checkId}`],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const run2 = JSON.parse(result.stdout);
  assert.equal(run2.runId, planned2.runId);
  assert.equal(run2.status, "completed");
  assert.equal(run2.verdicts.length, 3);
  assert.equal(typeof run2.overallResult, "string");
  assert.doesNotMatch(result.stderr, /Permission required/);
});

test("proposal commands return JSON, handle cloud consent as a valid negative result, and keep errors on stderr", async (t) => {
  const { cwd, taskId } = await createCoreProject(t, { approve: true, fileCriteria: true });
  let result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  const planData = JSON.parse(await readFile(planned.planPath, "utf8"));
  for (const requirementId of ["REQ-002", "REQ-003"]) {
    const requirement = planData.requirements.find((entry) => entry.requirementId === requirementId);
    assert.ok(requirement, requirementId);
    const criterion = requirement.criteria[0];
    criterion.method = "manual-review";
    criterion.reason = "Needs an authored verification check.";
    criterion.checks = [];
    requirement.method = "manual-review";
    requirement.reason = "One or more acceptance criteria need manual review.";
  }
  await writeFile(planned.planPath, `${JSON.stringify(planData, null, 2)}\n`);
  const proposals = [
    {
      requirementId: "REQ-002",
      criterionNumber: 1,
      method: "file-inspection",
      fileCheck: { type: "file-exists", path: "README.md" },
      rationale: "README confirms the greeting.",
    },
    {
      requirementId: "REQ-003",
      criterionNumber: 1,
      method: "file-inspection",
      fileCheck: { type: "file-exists", path: "docs/guide.md" },
      rationale: "The guide file confirms the guide page content.",
    },
  ];
  const ollama = await startMockOllama(t, proposals);
  result = await runCli(
    [
      "verify",
      "author",
      "configure",
      "--json",
      "--provider=ollama",
      "--model=mock-model",
      `--endpoint=${ollama.endpoint}`,
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).provider.id, "ollama");

  result = await runCli(["verify", "propose", planned.runId, "--json", "--include=README.md"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(result.stdout);
  assert.equal(generated.runId, planned.runId);
  assert.equal(generated.total, 2, result.stdout);
  assert.equal(generated.pending, 2, result.stdout);
  assert.equal(generated.rejected, 0, result.stdout);
  assert.equal(generated.provider.id, "ollama");
  assert.match(generated.context.hash, /^[a-f0-9]{64}$/);
  assert.ok(generated.proposalsPath.endsWith("proposals.json"));
  assert.equal(generated.pendingProposalIds.length, 2);
  assert.equal(generated.document.proposals.length, 2);
  assert.equal(ollama.requests.filter((entry) => entry.url === "/api/chat").length, 1);
  assert.match(result.stderr, /Verification authoring context/);
  assert.doesNotMatch(result.stdout, /Verification authoring context/);
  assert.doesNotThrow(() => JSON.parse(result.stdout));

  const [firstProposal, secondProposal] = generated.document.proposals;
  result = await runCli(["verify", "proposals", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const listed = JSON.parse(result.stdout);
  assert.equal(listed.proposals.length, 2);
  assert.equal(listed.context.hash, generated.context.hash);

  result = await runCli(
    ["verify", "proposal", "show", planned.runId, firstProposal.id, "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const inspected = JSON.parse(result.stdout);
  assert.equal(inspected.runId, planned.runId);
  assert.equal(inspected.proposal.id, firstProposal.id);
  assert.ok(Array.isArray(inspected.history));
  assert.equal(typeof inspected.context, "object");

  result = await runCli(
    [
      "verify",
      "proposal",
      "reject",
      planned.runId,
      firstProposal.id,
      "--reason=Needs a clearer manual check.",
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const rejected = JSON.parse(result.stdout);
  assert.equal(rejected.runId, planned.runId);
  assert.equal(rejected.proposalId, firstProposal.id);
  assert.equal(rejected.proposal.status, "rejected");
  assert.equal(rejected.reason, "Needs a clearer manual check.");

  result = await runCli(
    ["verify", "proposal", "accept", planned.runId, secondProposal.id, "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const accepted = JSON.parse(result.stdout);
  assert.equal(accepted.runId, planned.runId);
  assert.equal(accepted.proposalId, secondProposal.id);
  assert.equal(accepted.proposal.status, "accepted");
  assert.match(accepted.checkId, /^CHK-\d+$/);
  assert.equal(accepted.planPath, planned.planPath);
  const acceptedPlan = JSON.parse(await readFile(accepted.planPath, "utf8"));
  const acceptedReq = acceptedPlan.requirements.find(
    (entry) => entry.requirementId === accepted.proposal.requirementId,
  );
  assert.ok(acceptedReq.criteria[0].checks.some((check) => check.id === accepted.checkId));

  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const cloudRun = JSON.parse(result.stdout);
  result = await runCli(
    [
      "verify",
      "author",
      "configure",
      "--json",
      "--provider=gemini",
      "--model=gemini-3.5-flash-lite",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).provider.id, "gemini");

  result = await runCli(["verify", "propose", cloudRun.runId, "--json"], cwd);
  assert.equal(result.status, 1);
  const consent = JSON.parse(result.stdout);
  assert.equal(consent.runId, cloudRun.runId);
  assert.equal(consent.preview, false);
  assert.equal(consent.consentRequired, true);
  assert.equal(consent.provider.id, "gemini");
  assert.match(consent.cloudWarning, /^Warning: project context will be sent/);
  assert.match(consent.message, /--allow-cloud/);
  assert.match(result.stderr, /Verification authoring context/);
  assert.match(result.stderr, /Warning: project context will be sent/);
  assert.doesNotMatch(result.stdout, /Verification authoring context/);
  await assert.rejects(
    () => readFile(join(cwd, ".agent-qa", "verification-runs", cloudRun.runId, "proposals.json")),
    (error) => error.code === "ENOENT",
  );
});

test("valid negative validation and approval results stay on stdout with JSON and exit 1", async (t) => {
  const cwd = await tempDir(t);
  let result = await runCli(["setup", "--json", "--agent=My Custom Agent"], cwd);
  assert.equal(result.status, 0, result.stderr);
  result = await runCli(["tasks", "add", "--json", "Make a request"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const added = JSON.parse(result.stdout);
  const taskId = added.task.id;
  const promptId = added.task.originalPrompt.id;
  const invalidSet = {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "Custom", directory: resolve(cwd) },
    extractedAt: "2026-12-23T10:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements: [
      {
        id: "REQ-001",
        description: "Invalid classification.",
        source: {
          type: "original-prompt",
          promptId,
          followUpIndex: null,
          quote: "Make a request",
        },
        classification: "invalid-classification",
        acceptanceCriteria: ["The file `README.md` exists."],
        verificationApproach: "Inspect the project.",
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
  await writeProjectFile(
    cwd,
    `.agent-qa/requirements/${taskId}.v1.json`,
    `${JSON.stringify(invalidSet, null, 2)}\n`,
  );

  result = await runCli(["requirements", "validate", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const validation = JSON.parse(result.stdout);
  assert.equal(validation.taskId, taskId);
  assert.equal(validation.valid, false);
  assert.equal(validation.status, "draft");
  assert.ok(validation.errors.some((message) => /classification/.test(message)));

  result = await runCli(["requirements", "approve", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const approval = JSON.parse(result.stdout);
  assert.equal(approval.approved, false);
  assert.equal(approval.taskId, taskId);
  assert.ok(approval.errors.some((message) => /classification/.test(message)));
});

test("help flags reject extra arguments and browser options use argument errors", async (t) => {
  const cwd = await tempDir(t);
  const cases = [
    ["verify", "--help", "extra"],
    ["verify", "author", "--help", "extra"],
    ["verify", "proposal", "--help", "extra"],
    ["verify", "browser", "--help", "extra"],
    ["tasks", "--help", "extra"],
    ["requirements", "--help", "extra"],
    ["integrations", "--help", "extra"],
    ["setup", "--help", "extra"],
    ["doctor", "--help", "extra"],
  ];
  for (const args of cases) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.match(result.stderr, /^Error: Unexpected argument: extra$/m, args.join(" "));
    assert.match(result.stderr, /^Code: INVALID_ARGUMENTS$/m, args.join(" "));
  }

  let result = await runCli(["verify", "--help", "extra", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  let payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.message, /Unexpected argument: extra/);

  result = await runCli(["verify", "browser", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.match(payload.error.message, /Missing required arguments/);
  assert.match(payload.error.usage, /^veriqo verify browser map /);
  assert.deepEqual(await readdir(cwd), []);
});

test("configure and status redact endpoint credentials in text and JSON output", async (t) => {
  const cwd = await tempDir(t);
  let result = await runCli(["setup", "--json", "--agent=My Custom Agent"], cwd);
  assert.equal(result.status, 0, result.stderr);

  const invalidEndpoint = "https://user:TOPSECRET@[";
  for (const args of [
    [
      "requirements",
      "configure",
      "--json",
      "--provider=gemini",
      "--model=gemini-3.5-flash-lite",
      `--endpoint=${invalidEndpoint}`,
    ],
    [
      "requirements",
      "configure",
      "--provider=gemini",
      "--model=gemini-3.5-flash-lite",
      `--endpoint=${invalidEndpoint}`,
    ],
    [
      "verify",
      "author",
      "configure",
      "--json",
      "--provider=gemini",
      "--model=gemini-3.5-flash-lite",
      `--endpoint=${invalidEndpoint}`,
    ],
    [
      "verify",
      "author",
      "configure",
      "--provider=gemini",
      "--model=gemini-3.5-flash-lite",
      `--endpoint=${invalidEndpoint}`,
    ],
  ]) {
    result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout.includes("TOPSECRET"), false, args.join(" "));
    assert.equal(result.stderr.includes("TOPSECRET"), false, args.join(" "));
    assert.match(result.stderr, /Invalid endpoint URL/, args.join(" "));
    if (args.includes("--json")) {
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.error.code, "INVALID_ENDPOINT");
      assert.equal(payload.error.message.includes("TOPSECRET"), false);
    }
  }

  const configPath = join(cwd, ".agent-qa", "config.json");
  const baseConfig = JSON.parse(await readFile(configPath, "utf8"));
  const unsafeEndpoint =
    "https://alice:password@example.test:8443/v1?token=ENDPOINT-SECRET#fragment";
  let config = {
    ...baseConfig,
    requirementsExtraction: {
      provider: "ollama",
      model: "qwen-test",
      providers: { ollama: { endpoint: unsafeEndpoint } },
    },
    verificationAuthoring: {
      provider: "ollama",
      model: "qwen-test",
      providers: { ollama: { endpoint: unsafeEndpoint } },
    },
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const statusCommands = [
    ["requirements", "configure", "--json"],
    ["requirements", "configure"],
    ["verify", "author", "configure", "--json"],
    ["verify", "author", "configure"],
  ];
  for (const args of statusCommands) {
    result = await runCli(args, cwd);
    assert.equal(result.status, 0, args.join(" "));
    assert.equal(result.stderr, "", args.join(" "));
    for (const secret of ["alice", "password", "ENDPOINT-SECRET", "fragment"]) {
      assert.equal(result.stdout.includes(secret), false, `${args.join(" ")}: ${secret}`);
    }
    assert.ok(result.stdout.includes("https://example.test:8443/v1"), args.join(" "));
    if (args.includes("--json")) {
      assert.equal(JSON.parse(result.stdout).endpoint, "https://example.test:8443/v1");
    } else {
      assert.match(result.stdout, /^Endpoint: https:\/\/example\.test:8443\/v1$/m);
    }
  }

  const malformedEndpoint = "https://user:TOPSECRET@[";
  config = {
    ...config,
    requirementsExtraction: {
      ...config.requirementsExtraction,
      providers: { ollama: { endpoint: malformedEndpoint } },
    },
    verificationAuthoring: {
      ...config.verificationAuthoring,
      providers: { ollama: { endpoint: malformedEndpoint } },
    },
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  for (const args of statusCommands) {
    result = await runCli(args, cwd);
    assert.equal(result.status, 0, args.join(" "));
    assert.equal(result.stderr, "", args.join(" "));
    assert.equal(result.stdout.includes("TOPSECRET"), false, args.join(" "));
    assert.ok(result.stdout.includes("invalid endpoint"), args.join(" "));
    if (args.includes("--json")) {
      assert.equal(JSON.parse(result.stdout).endpoint, "invalid endpoint");
    } else {
      assert.match(result.stdout, /^Endpoint: invalid endpoint$/m);
    }
  }
});

test("malformed configuration uses CONFIG_READ_FAILED across commands without echoing content", async (t) => {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, ".agent-qa/config.json", '{"apiKey":"CONFIG-SECRET"');
  const jsonCommands = [
    ["integrations", "status", "--json"],
    ["integrations", "status", "Claude Code", "--json"],
    ["integrations", "install", "--json"],
    ["integrations", "remove", "--json"],
    ["tasks", "status", "--json"],
    ["requirements", "configure", "--json"],
    ["verify", "discover", "--json"],
    ["verify", "propose", "run-malformed", "--json"],
    ["verify", "author", "configure", "--json"],
    ["setup", "--json", "--agent=Claude Code"],
  ];
  for (const args of jsonCommands) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
    assert.equal(result.stderr.includes("CONFIG-SECRET"), false, args.join(" "));
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.error.code, "CONFIG_READ_FAILED", args.join(" "));
    assert.match(payload.error.message, /not valid JSON/, args.join(" "));
  }

  let result = await runCli(["integrations", "status"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("CONFIG-SECRET"), false);
  assert.match(result.stderr, /^Code: CONFIG_READ_FAILED$/m);

  result = await runCli(["init"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("CONFIG-SECRET"), false);
  assert.match(result.stderr, /^Code: CONFIG_READ_FAILED$/m);

  result = await runCli(["verify", "propose", "run-malformed"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("CONFIG-SECRET"), false);
  assert.match(result.stderr, /^Code: CONFIG_READ_FAILED$/m);
  assert.match(result.stderr, /not valid JSON/);
});

test("integrations install and remove support JSON success output", async (t) => {
  const cwd = await tempDir(t);
  let result = await runCli(["setup", "--json", "--agent=Claude Code"], cwd);
  assert.equal(result.status, 0, result.stderr);

  result = await runCli(["integrations", "remove", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  let payload = JSON.parse(result.stdout);
  assert.deepEqual(payload, {
    ok: true,
    removed: true,
    agentName: "Claude Code",
    integration: { id: "claude-code", name: "Claude Code" },
  });

  result = await runCli(["integrations", "install", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.agentName, "Claude Code");
  assert.deepEqual(payload.integration, { id: "claude-code", name: "Claude Code" });
  assert.equal(payload.installed, true);
  assert.ok(payload.settingsPath.endsWith(join(".claude", "settings.json")));
  assert.ok(payload.scriptPath.length > 0);
  assert.ok(Array.isArray(payload.events));
});
