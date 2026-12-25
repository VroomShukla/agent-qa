import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.js";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const demoSource = join(repoRoot, "examples", "demo-login-app");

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

async function createDemoProject(t) {
  const cwd = await mkdtemp(join(os.tmpdir(), "veriqo-demo-workflow-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await cp(demoSource, cwd, { recursive: true });
  return cwd;
}

async function startMockOllama(t, rawExtraction) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      requests.push({ method: request.method, url: request.url, body });
      if (request.method === "GET" && request.url === "/api/tags") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ models: [{ name: "mock-model:latest", model: "mock-model:latest" }] }),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/api/chat") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            model: body?.model ?? "mock-model",
            message: { role: "assistant", content: JSON.stringify(rawExtraction) },
            done: true,
          }),
        );
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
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

function rawRequirement({ id, description, criterion, quote, priority = "high" }) {
  return {
    id,
    description,
    source: {
      type: "original-prompt",
      followUpIndex: 0,
      quote,
    },
    classification: "explicit",
    acceptanceCriteria: [criterion],
    verificationApproach: "Inspect the project and check the criterion.",
    priority,
    assumptions: [],
    ambiguity: "",
    missingInformation: "",
    ambiguityImpact: "",
    missingInformationImpact: "",
  };
}

test("demo login app reaches COMPLETE through the documented offline workflow", async (t) => {
  const cwd = await createDemoProject(t);
  const prompt =
    'Build a demo login page with an email address field and a password field. Show the message "Authentication is not configured in this demo." when the form is submitted. Add a forgot-password link. Keep the project name veriqo-demo-login-app.';
  const rawExtraction = {
    requirements: [
      rawRequirement({
        id: "REQ-001",
        description: "The demo package is named veriqo-demo-login-app.",
        criterion: 'The file `package.json` contains "veriqo-demo-login-app".',
        quote: "Keep the project name veriqo-demo-login-app.",
      }),
      rawRequirement({
        id: "REQ-002",
        description: "The login page tests pass.",
        criterion: "The login page tests pass.",
        quote: "Build a demo login page with an email address field and a password field.",
        priority: "medium",
      }),
    ],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
  const mock = await startMockOllama(t, rawExtraction);

  let result = await runCli(
    [
      "setup",
      "--agent",
      "Claude Code",
      "--server-command",
      "npm start",
      "--enable-prompt-capture",
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.created, true);
  assert.equal(setup.agent.id, "claude-code");
  assert.equal(setup.integration.installed, true);
  assert.equal(setup.integration.working, true);
  assert.equal(setup.integration.current, true);
  assert.equal(setup.promptCaptureEnabled, true);

  result = await runCli(
    ["tasks", "add", "--agent", "Claude Code", "--session", "demo-session", "--json", prompt],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const taskId = JSON.parse(result.stdout).task.id;
  assert.match(taskId, /^task-/);

  result = await runCli(
    [
      "requirements",
      "configure",
      "--provider",
      "ollama",
      "--model",
      "mock-model",
      "--endpoint",
      mock.endpoint,
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const configured = JSON.parse(result.stdout);
  assert.equal(configured.ok, true);
  assert.equal(configured.provider.id, "ollama");
  assert.equal(configured.warning, null);

  result = await runCli(["requirements", "generate", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(result.stdout);
  assert.equal(generated.version, 1);
  assert.equal(generated.status, "draft");
  assert.equal(generated.counts.requirements, 2);
  assert.equal(generated.path.endsWith(join(".agent-qa", "requirements", `${taskId}.v1.json`)), true);

  result = await runCli(["requirements", "validate", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).valid, true);

  result = await runCli(["requirements", "approve", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const approved = JSON.parse(result.stdout);
  assert.equal(approved.approved, true);
  assert.equal(approved.set.status, "approved");

  result = await runCli(["verify", "discover", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const discovery = JSON.parse(result.stdout);
  assert.ok(
    discovery.candidates.some(
      (candidate) => candidate.kind === "node-test-file" && candidate.testFile === "test/login.test.js",
    ),
  );

  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  assert.match(planned.runId, /^run-/);
  assert.equal(planned.plan.requirements.length, 2);
  assert.equal(planned.plan.browser.baseUrl, null);
  const testCandidate = planned.plan.testCatalog.find(
    (entry) => entry.kind === "node-test-file" && entry.testFile === "test/login.test.js",
  );
  assert.ok(testCandidate, "the Node login test candidate must be in the plan catalog");

  result = await runCli(
    ["verify", "map", planned.runId, "REQ-002", "1", testCandidate.id, "--timeout", "60000", "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const mapped = JSON.parse(result.stdout);
  assert.match(mapped.checkId, /^CHK-\d+$/);
  assert.equal(mapped.check.testId, testCandidate.id);

  result = await runCli(["verify", "show", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const shown = JSON.parse(result.stdout);
  const mappedRequirement = shown.plan.requirements.find((entry) => entry.requirementId === "REQ-002");
  assert.equal(mappedRequirement.criteria[0].method, "project-tests");
  assert.equal(mappedRequirement.criteria[0].checks[0].id, mapped.checkId);

  result = await runCli(["verify", "run", planned.runId, "--allow-test", mapped.checkId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const executed = JSON.parse(result.stdout);
  assert.equal(executed.status, "completed");
  assert.equal(executed.overallResult, "PASS");
  assert.equal(executed.verdicts.every((verdict) => verdict.verdict === "PASS"), true);
  assert.equal(executed.reportPaths.json.endsWith(join(".agent-qa", "reports", `${planned.runId}.json`)), true);

  result = await runCli(["verify", "completion", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const completion = JSON.parse(result.stdout);
  assert.equal(completion.result, "COMPLETE");

  const report = await readFile(executed.reportPaths.markdown, "utf8");
  assert.match(report, /REQ-001/);
  assert.match(report, /REQ-002/);
  assert.match(report, /PASS/);

  assert.ok(mock.requests.some((entry) => entry.url === "/api/tags"));
  assert.equal(mock.requests.filter((entry) => entry.url === "/api/chat").length, 1);
  assert.match(await readFile(join(cwd, ".agent-qa", ".gitignore"), "utf8"), /!\.gitignore/);
});

test("demo browser recipes map to a local plan and validate through the CLI", async (t) => {
  const cwd = await createDemoProject(t);
  const prompt = "Build the demo login page and show a demo status message after submit.";
  const rawExtraction = {
    requirements: [
      rawRequirement({
        id: "REQ-001",
        description: "The demo package is named veriqo-demo-login-app.",
        criterion: 'The file `package.json` contains "veriqo-demo-login-app".',
        quote: prompt,
      }),
      rawRequirement({
        id: "REQ-002",
        description: "The login page displays the heading, fields, and forgot-password link.",
        criterion: "The login page displays the heading, email field, password field, and reset link.",
        quote: prompt,
      }),
      rawRequirement({
        id: "REQ-003",
        description: "Submitting the login form shows the demo status message.",
        criterion: "Submitting synthetic credentials shows the demo status message.",
        quote: prompt,
      }),
    ],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
  const mock = await startMockOllama(t, rawExtraction);

  let result = await runCli(
    [
      "setup",
      "--agent",
      "My Custom Agent",
      "--server-command",
      "npm start",
      "--enable-prompt-capture",
      "--json",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);

  result = await runCli(
    ["tasks", "add", "--agent", "My Custom Agent", "--session", "browser-demo", "--json", prompt],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const taskId = JSON.parse(result.stdout).task.id;

  for (const args of [
    [
      "requirements",
      "configure",
      "--provider",
      "ollama",
      "--model",
      "mock-model",
      "--endpoint",
      mock.endpoint,
      "--json",
    ],
    ["requirements", "generate", taskId, "--json"],
    ["requirements", "approve", taskId, "--json"],
  ]) {
    result = await runCli(args, cwd);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  }

  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  const planFile = JSON.parse(await readFile(planned.planPath, "utf8"));
  planFile.browser = { ...planFile.browser, baseUrl: "http://127.0.0.1:4173/" };
  await writeFile(planned.planPath, `${JSON.stringify(planFile, null, 2)}\n`);

  const mappings = [
    ["REQ-002", "recipes/login-page.json"],
    ["REQ-002", "recipes/email-field.json"],
    ["REQ-002", "recipes/password-field.json"],
    ["REQ-002", "recipes/forgot-password-link.json"],
    ["REQ-003", "recipes/login-submit.json"],
  ];
  for (const [requirementId, recipe] of mappings) {
    result = await runCli(
      ["verify", "browser", "map", planned.runId, requirementId, "1", recipe, "--json"],
      cwd,
    );
    assert.equal(result.status, 0, `${recipe}: ${result.stderr}`);
    const mapped = JSON.parse(result.stdout);
    assert.equal(mapped.check.method, "browser");
    assert.equal(mapped.baseUrl, "http://127.0.0.1:4173/");
  }

  result = await runCli(["verify", "show", planned.runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const shown = JSON.parse(result.stdout);
  const display = shown.plan.requirements.find((entry) => entry.requirementId === "REQ-002");
  const submit = shown.plan.requirements.find((entry) => entry.requirementId === "REQ-003");
  assert.equal(display.criteria[0].method, "browser");
  assert.equal(display.criteria[0].checks.length, 4);
  assert.equal(submit.criteria[0].checks.length, 1);
});

test("documented manual agent commands create a task without integrations", async (t) => {
  const cwd = await createDemoProject(t);
  let result = await runCli(["setup", "--agent", "My Custom Agent", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const setup = JSON.parse(result.stdout);
  assert.equal(setup.ok, true);
  assert.equal(setup.integration, null);
  assert.equal(setup.agent.custom, true);

  result = await runCli(
    [
      "tasks",
      "add",
      "--agent",
      "My Custom Agent",
      "--session",
      "manual-demo",
      "--json",
      "Build a login page with an email field and a password field.",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const added = JSON.parse(result.stdout);
  assert.equal(added.added, true);
  assert.equal(added.original, true);
  assert.equal(added.task.source, "manual");

  result = await runCli(
    [
      "tasks",
      "add",
      "--agent",
      "My Custom Agent",
      "--session",
      "manual-demo",
      "--json",
      "Add a forgot-password link.",
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const followUp = JSON.parse(result.stdout);
  assert.equal(followUp.added, true);
  assert.equal(followUp.original, false);
  assert.equal(followUp.task.id, added.task.id);
  assert.equal(followUp.task.followUps.length, 1);
});
