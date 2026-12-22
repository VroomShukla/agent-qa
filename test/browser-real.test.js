import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapBrowserRecipe,
} from "../src/verification/service.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-66666666-6666-4666-8666-666666666666";

let playwright = null;
let skipReason = null;
try {
  playwright = await import("playwright");
  const browser = await playwright.chromium.launch({ headless: true });
  await browser.close();
} catch (error) {
  playwright = null;
  const message = String(error?.message ?? error);
  skipReason = /Cannot find package|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(message)
    ? "Playwright is not installed. Install it with npm install --save-dev playwright and npx playwright install chromium."
    : `Chromium is not available: ${message}`;
}

function execute(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

test(
  "real Playwright browser check passes against a local fixture page",
  { skip: playwright ? false : skipReason },
  async (t) => {
    const cwd = await mkdtemp(join(os.tmpdir(), "agent-qa-browser-real-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));

    const server = createServer((request, response) => {
      if (request.url === "/") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(`<!doctype html>
<html lang="en">
<head><title>Demo Login</title></head>
<body>
  <main>
    <h1>Sign in</h1>
    <form id="login-form">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email">
      <label for="password">Password</label>
      <input id="password" name="password" type="password">
      <button type="submit">Sign in</button>
      <p id="message" role="status" hidden></p>
    </form>
  </main>
  <script>
    document.getElementById("login-form").addEventListener("submit", function (event) {
      event.preventDefault();
      var message = document.getElementById("message");
      message.textContent = "Authentication is not configured in this demo.";
      message.hidden = false;
    });
  </script>
</body>
</html>`);
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("Not found");
    });
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const { port } = server.address();
    t.after(() => new Promise((resolveClose) => server.close(resolveClose)));

    await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
    const task = {
      schemaVersion: 1,
      id: taskId,
      project: { name: "Real Browser App", directory: resolve(cwd) },
      agent: "claude-code",
      agentName: "Claude Code",
      sessionId: "session-browser-real",
      status: "waiting",
      source: "manual",
      createdAt: "2026-12-21T10:00:00.000Z",
      updatedAt: "2026-12-21T10:01:00.000Z",
      originalPrompt: {
        id: "prompt-original",
        text: "Build a login page with email and password fields.",
        timestamp: "2026-12-21T10:00:00.000Z",
        promptId: null,
        turnId: null,
        dedupeKey: null,
      },
      followUps: [],
      dedupeKeys: [],
      events: [],
    };
    await writeFile(join(cwd, ".agent-qa", "tasks", `${taskId}.json`), `${JSON.stringify(task, null, 2)}\n`);
    await writeFile(
      join(cwd, ".agent-qa", "config.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          project: {
            name: "Real Browser App",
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
    await writeFile(join(cwd, "README.md"), "# Demo\n");
    const requirementsPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
    await mkdir(requirementsDirectory(cwd), { recursive: true });
    await writeFile(
      requirementsPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          taskId,
          version: 1,
          project: { name: "Real Browser App", directory: resolve(cwd) },
          extractedAt: "2026-12-21T11:00:00.000Z",
          provider: { id: "mock", name: "Mock AI", model: "mock-model" },
          status: "draft",
          approvedAt: null,
          requirements: [
            {
              id: "REQ-REAL",
              description: "The login page works in a browser.",
              source: {
                type: "original-prompt",
                promptId: "prompt-original",
                followUpIndex: null,
                quote: "Build a login page with email and password fields.",
              },
              classification: "explicit",
              acceptanceCriteria: ["The login form shows the demo status message."],
              verificationApproach: "Run the browser recipe and inspect evidence.",
              priority: "medium",
              assumptions: [],
              ambiguity: null,
              missingInformation: null,
            },
          ],
          ambiguities: [],
          unresolvedQuestions: [],
          conflicts: [],
        },
        null,
        2,
      )}\n`,
    );
    const approved = execute(["requirements", "approve", taskId], cwd);
    assert.equal(approved.status, 0, approved.stderr);

    const planned = await createVerificationPlan({ cwd, taskId });
    const planPath = join(cwd, ".agent-qa", "verification-runs", planned.runId, "plan.json");
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    plan.browser.baseUrl = `http://127.0.0.1:${port}`;
    await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
    await mapBrowserRecipe({
      cwd,
      runId: planned.runId,
      requirementId: "REQ-REAL",
      criterionNumber: 1,
      recipe: {
        steps: [
          { action: "goto", path: "/" },
          { action: "fill", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
          { action: "fill", locator: { label: "Password" }, value: "Synthetic-Pass-123!", sensitive: true },
          { action: "click", locator: { role: "button", name: "Sign in" } },
          { action: "expect-visible", locator: { role: "status" } },
          {
            action: "expect-text",
            locator: { role: "status" },
            text: "Authentication is not configured in this demo.",
          },
          {
            action: "expect-value",
            locator: { label: "Email address" },
            value: "qa+demo@example.invalid",
          },
          { action: "expect-url", path: "/" },
        ],
      },
    });

    const result = await executeVerificationRun({
      cwd,
      runId: planned.runId,
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    });
    assert.equal(result.verdicts.overallResult, VERDICTS.PASS);
    assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.PASS);
    assert.equal(result.verdicts.verdicts[0].method, VERIFICATION_METHODS.BROWSER);
    const screenshots = result.evidenceIndex.items.filter(
      (item) => item.artifact === true && item.mediaType === "image/png",
    );
    assert.ok(screenshots.length >= 1);
    const integrity = await verifyEvidenceIntegrity(cwd, planned.runId);
    assert.equal(integrity.valid, true, integrity.errors.join(" "));
    const report = JSON.parse(
      await readFile(join(cwd, ".agent-qa", "reports", `${planned.runId}.json`), "utf8"),
    );
    assert.equal(report.browser.checks.length, 1);
    assert.equal(report.browser.summary.passedChecks, 1);
    assert.equal(report.browser.summary.screenshots, screenshots.length);
    assert.equal(
      report.browser.checks[0].assertions.every((assertion) => assertion.outcome === "pass"),
      true,
    );
  },
);
