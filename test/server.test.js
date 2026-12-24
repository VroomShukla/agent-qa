import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http, { createServer } from "node:http";
import https from "node:https";
import os from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import { validateBrowserPlanSection } from "../src/verification/browser/recipe.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import { createPermissionPrompter, parseRunArgs } from "../src/verification/commands.js";
import {
  parseDevelopmentServerCommand,
  resolveDevelopmentServerCommand,
} from "../src/verification/server/command.js";
import {
  DevelopmentServerError,
  createDevelopmentServerRecord,
  isPortListening,
  probeHttpReadiness,
  serverDelay,
  startDevelopmentServer,
} from "../src/verification/server/lifecycle.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapBrowserRecipe,
} from "../src/verification/service.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-77777777-7777-4777-8777-777777777777";
const requirementId = "REQ-SERVER";
const secretValue = "fixture-secret-value-12345";

function envWithNodeOnPath(extra = {}) {
  const env = { ...process.env };
  const existing = env.PATH ?? env.Path ?? "";
  const value = `${dirname(process.execPath)}${delimiter}${existing}`;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") delete env[key];
  }
  env.PATH = value;
  return { ...env, ...extra };
}

function execute(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: options.env ?? envWithNodeOnPath(),
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
}

async function tempDir(t, prefix = "agent-qa-server-") {
  const dir = await mkdtemp(join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function waitFor(check, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await serverDelay(intervalMs);
  }
  return Boolean(await check());
}

function httpGet(url) {
  return new Promise((resolveGet, rejectGet) => {
    const request = (url.startsWith("https:") ? https : http).get(url, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        resolveGet({
          status: response.statusCode,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    request.on("error", rejectGet);
    request.setTimeout(2000, () => {
      request.destroy(new Error("request timeout"));
    });
  });
}

async function getFreePort() {
  const server = createServer((request, response) => {
    response.writeHead(200);
    response.end("ok");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function startExternalServer() {
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!doctype html><html><body><h1>External Server</h1></body></html>");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

async function writeProjectFile(cwd, relativePath, content) {
  const fullPath = join(cwd, ...relativePath.split("/"));
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
  return fullPath;
}

function makeTask(cwd) {
  return {
    schemaVersion: 1,
    id: taskId,
    project: { name: "Server App", directory: resolve(cwd) },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-server",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:01:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: "Build the requested page.",
      timestamp: "2026-12-21T10:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps: [],
    dedupeKeys: [],
    events: [],
  };
}

function makeSet(cwd) {
  return {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "Server App", directory: resolve(cwd) },
    extractedAt: "2026-12-21T11:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements: [
      {
        id: requirementId,
        description: "The fixture page shows its heading.",
        source: {
          type: "original-prompt",
          promptId: "prompt-original",
          followUpIndex: null,
          quote: "Build the requested page.",
        },
        classification: "explicit",
        acceptanceCriteria: ["The fixture page heading is visible."],
        verificationApproach: "Run the mapped browser recipe.",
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

async function setupProject(t, { developmentServerCommand = null, files = {} } = {}) {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  await writeFile(
    join(cwd, ".agent-qa", "tasks", `${taskId}.json`),
    `${JSON.stringify(makeTask(cwd), null, 2)}\n`,
  );
  await writeFile(
    join(cwd, ".agent-qa", "config.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        project: {
          name: "Server App",
          root: cwd,
          setup: { languages: ["JavaScript"], manifests: [], packageManager: null, scripts: {} },
        },
        codingAgent: { name: "Claude Code", source: "user" },
        developmentServer: {
          command: developmentServerCommand,
          source: developmentServerCommand ? "user" : "not provided",
        },
      },
      null,
      2,
    )}\n`,
  );
  const chosenFiles = { "README.md": "# Server App\n", ...files };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }
  const directory = requirementsDirectory(cwd);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, `${taskId}.v1.json`),
    `${JSON.stringify(makeSet(cwd), null, 2)}\n`,
  );
  const approved = execute(["requirements", "approve", taskId], cwd);
  assert.equal(approved.status, 0, approved.stderr);
  return cwd;
}

function simpleRecipe() {
  return {
    steps: [
      { action: "goto", path: "/" },
      { action: "expect-visible", locator: { role: "heading", name: "Fixture Ready" } },
    ],
  };
}

async function planBrowserRun(
  cwd,
  { baseUrl, mode = "managed", readinessTimeoutMs = 5000, recipe = simpleRecipe() },
) {
  const planned = await createVerificationPlan({ cwd, taskId });
  const planPath = join(cwd, ".agent-qa", "verification-runs", planned.runId, "plan.json");
  const plan = JSON.parse(await readFile(planPath, "utf8"));
  plan.browser.baseUrl = baseUrl;
  plan.browser.server =
    mode === "managed" ? { mode, readinessTimeoutMs } : { mode };
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  await mapBrowserRecipe({
    cwd,
    runId: planned.runId,
    requirementId,
    criterionNumber: 1,
    recipe,
  });
  return planned.runId;
}

async function readEvidencePayload(cwd, runId, result, kind) {
  const item = result.evidenceIndex.items.find((entry) => entry.kind === kind);
  assert.ok(item, `Expected evidence item with kind ${kind}.`);
  const payload = JSON.parse(
    await readFile(join(cwd, ".agent-qa", "evidence", runId, item.file), "utf8"),
  );
  return { item, payload };
}

function createFakeSession() {
  const calls = [];
  const base = "http://127.0.0.1:4173";
  return {
    calls,
    async goto(path) {
      calls.push({ method: "goto", path });
      return { url: new URL(path, base).href };
    },
    async fill() {},
    async click() {},
    async selectOption() {},
    async check() {},
    async uncheck() {},
    async expectVisible() {
      return { passed: true, observed: "visible" };
    },
    async expectHidden() {
      return { passed: true, observed: "hidden" };
    },
    async expectText(locator, options) {
      return { passed: true, observed: options.text };
    },
    async expectValue(locator, options) {
      return { passed: true, observed: options.value };
    },
    async expectUrl(options) {
      return {
        passed: true,
        observedUrl: new URL(options.path, base).href,
        observedPath: options.path,
      };
    },
    async screenshot() {
      return Buffer.from("PNG-FAKE-SERVER");
    },
    async snapshot() {
      return {
        url: `${base}/`,
        title: "Fixture Ready",
        pageText: "Fixture Ready",
        pageTextTruncated: false,
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        httpErrors: [],
        blockedRequests: [],
        policyViolations: [],
      };
    },
    async close() {
      calls.push({ method: "close" });
    },
  };
}

function createFakeBrowserFactory({ throwOnCreate = null } = {}) {
  const sessions = [];
  const calls = [];
  const factory = async () => {
    calls.push("create");
    if (throwOnCreate) throw throwOnCreate;
    const session = createFakeSession();
    sessions.push(session);
    return session;
  };
  factory.calls = calls;
  factory.sessions = sessions;
  return factory;
}

const FIXTURE_SERVER_SCRIPT = `
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const port = Number(process.argv[2]);
writeFileSync("server.pid", String(process.pid));
console.log("fixture starting");
console.log("visible fixture-secret-value-12345");
console.log("env-check: " + (process.env.FIXTURE_SECRET ?? "absent"));
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end("<!doctype html><html><body><h1>Fixture Ready</h1></body></html>");
});
server.listen(port, "127.0.0.1", () => console.log("fixture ready"));
`;

const EARLY_EXIT_SCRIPT = `
import { writeFileSync } from "node:fs";
writeFileSync("early.pid", String(process.pid));
console.error("fixture fatal: boom");
process.exit(3);
`;

const IDLE_SERVER_SCRIPT = `
import { writeFileSync } from "node:fs";
writeFileSync("idle.pid", String(process.pid));
console.log("idle server started");
setInterval(() => {}, 1000);
`;

const MARKER_SCRIPT = `
import { writeFileSync } from "node:fs";
writeFileSync("should-not-run.marker", "ran");
console.log("marker written");
`;

const TREE_SERVER_SCRIPT = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const port = Number(process.argv[2]);
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  windowsHide: true,
});
writeFileSync("tree.pids.json", JSON.stringify({ parent: process.pid, child: child.pid }));
const server = createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end("<!doctype html><html><body><h1>Tree Ready</h1></body></html>");
});
server.listen(port, "127.0.0.1", () => console.log("tree server ready"));
`;

const WRAPPER_SERVER_SCRIPT = `
import { createServer } from "node:http";
const port = Number(process.argv[2]);
const server = createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end("<!doctype html><html><body><h1>Wrapper Ready</h1></body></html>");
});
server.listen(port, "127.0.0.1", () => console.log("wrapper server ready"));
`;

test("development server command parsing and plan validation enforce safe server settings", () => {
  const parsed = parseDevelopmentServerCommand('node server.mjs --host "127.0.0.1" --port 4173');
  assert.equal(parsed.valid, true, parsed.error);
  assert.equal(parsed.executable, "node");
  assert.deepEqual(parsed.args, ["server.mjs", "--host", "127.0.0.1", "--port", "4173"]);

  const singleQuoted = parseDevelopmentServerCommand("node server.mjs --label 'my app'");
  assert.equal(singleQuoted.valid, true, singleQuoted.error);
  assert.deepEqual(singleQuoted.args, ["server.mjs", "--label", "my app"]);

  for (const command of [
    "",
    "   ",
    "npm run dev && calc",
    "npm run dev; echo bad",
    "npm run dev | more",
    "npm run dev > out.txt",
    "npm run dev $(whoami)",
    "npm run dev `whoami`",
    "npm run dev\ncalc",
    'node "server.mjs',
    "C:\\app\\server.exe --port 4173",
    "./server.sh",
    "cmd /c npm run dev",
    "powershell -Command npm run dev",
    "bash -c npm run dev",
    "node -e console.log(1)",
    "node --eval=1+1",
    "python -c print(1)",
    "--port 4173",
  ]) {
    const result = parseDevelopmentServerCommand(command);
    assert.equal(result.valid, false, `Expected invalid command: ${JSON.stringify(command)}`);
  }

  assert.deepEqual(
    validateBrowserPlanSection({
      engine: "playwright",
      browser: "chromium",
      server: { mode: "managed", readinessTimeoutMs: 5000 },
      baseUrl: "http://127.0.0.1:4173",
      timeoutMs: 30000,
    }),
    [],
  );
  assert.match(
    validateBrowserPlanSection({ server: { mode: "start" } }, { hasBrowserChecks: true }).join(" "),
    /server\.mode must be "existing" or "managed"/,
  );
  assert.match(
    validateBrowserPlanSection(
      { server: { mode: "managed", readinessTimeoutMs: 500 } },
      { hasBrowserChecks: true },
    ).join(" "),
    /browser\.server\.readinessTimeoutMs must be an integer from 1000 to 120000/,
  );
  assert.match(
    validateBrowserPlanSection(
      { server: { mode: "managed", command: "node server.js" } },
      { hasBrowserChecks: true },
    ).join(" "),
    /browser\.server property "command" is not allowed/,
  );
  assert.match(
    validateBrowserPlanSection(
      { server: { mode: "managed", readinessTimeoutMs: 1000 } },
      { hasBrowserChecks: true },
    ).join(" "),
    /browser\.baseUrl must be a local base URL/,
  );
});

test("development server command resolution finds executables and uses the Windows wrapper safely", async (t) => {
  const binDir = await tempDir(t, "agent-qa-dev-bin-");
  const executableName = process.platform === "win32" ? "fake-dev.cmd" : "fake-dev";
  const executablePath = join(binDir, executableName);
  await writeFile(executablePath, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") await chmod(executablePath, 0o755);
  const env = envWithNodeOnPath({ PATH: `${binDir}${delimiter}${envWithNodeOnPath().PATH}` });
  const parsed = parseDevelopmentServerCommand("fake-dev --port 4173");
  assert.equal(parsed.valid, true, parsed.error);
  const resolved = await resolveDevelopmentServerCommand({
    parsed,
    cwd: binDir,
    env,
    platform: process.platform,
  });
  assert.equal(resolved.valid, true, resolved.error);
  if (process.platform === "win32") {
    assert.equal(resolved.resolvedExecutable.toLowerCase(), executablePath.toLowerCase());
    assert.equal(resolved.windowsWrapper, "cmd.exe");
    assert.equal(resolved.shell, false);
    assert.equal(resolved.executable.toLowerCase().endsWith("cmd.exe"), true);
    assert.equal(resolved.args.slice(0, 3).join(" "), "/d /s /c");
  } else {
    assert.equal(resolved.resolvedExecutable, executablePath);
    assert.equal(resolved.windowsWrapper, null);
    assert.equal(resolved.shell, false);
    assert.equal(resolved.executable, executablePath);
    assert.deepEqual(resolved.args, ["--port", "4173"]);
  }

  const missing = await resolveDevelopmentServerCommand({
    parsed: parseDevelopmentServerCommand("definitely-missing-agent-qa-dev-server"),
    cwd: binDir,
    env,
    platform: process.platform,
  });
  assert.equal(missing.valid, false);
  assert.equal(missing.code, "SERVER_EXECUTABLE_NOT_FOUND");
});

test("managed development server lifecycle starts, detects readiness, redacts logs, and stops its own process tree", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "fixture-server.mjs"), FIXTURE_SERVER_SCRIPT);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  assert.equal(await isPortListening({ host: "127.0.0.1", port }), false);
  const before = await probeHttpReadiness(baseUrl, { timeoutMs: 300 });
  assert.equal(before.ready, false);

  const handle = await startDevelopmentServer({
    command: `node fixture-server.mjs ${port}`,
    cwd,
    baseUrl,
    readinessTimeoutMs: 5000,
    pollIntervalMs: 50,
    probeTimeoutMs: 500,
    env: envWithNodeOnPath({ FIXTURE_SECRET: secretValue }),
  });
  t.after(async () => {
    await handle.stop();
  });
  assert.equal(handle.record.mode, "managed");
  assert.equal(handle.record.status, "ready");
  assert.equal(handle.record.startedByAgentQa, true);
  assert.equal(typeof handle.record.process.pid, "number");
  assert.equal(handle.record.command.requestedExecutable, "node");
  assert.deepEqual(handle.record.command.requestedArgs, ["fixture-server.mjs", String(port)]);
  assert.equal(handle.record.command.shell, false);
  assert.ok(handle.record.readinessProbes >= 1);
  assert.equal(handle.record.readyAt !== null, true);
  assert.equal(await isPortListening({ host: "127.0.0.1", port }), true);
  const probe = await probeHttpReadiness(baseUrl, { timeoutMs: 1000 });
  assert.equal(probe.ready, true);
  assert.equal(probe.status, 200);

  const stopped = await handle.stop();
  assert.equal(stopped, await handle.stop());
  assert.equal(stopped.attempted, true);
  assert.equal(stopped.completed, true, stopped.error ?? "stop did not complete");
  assert.equal(stopped.method, process.platform === "win32" ? "taskkill-tree" : "process-group");
  assert.equal(stopped.stoppedAt !== null, true);
  assert.ok(stopped.durationMs >= 0);
  assert.equal(handle.record.logs.stdout.includes("fixture starting"), true);
  assert.equal(handle.record.logs.stdout.includes("env-check: absent"), true);
  assert.equal(handle.record.logs.stdout.includes(secretValue), false);
  assert.equal(handle.record.logs.stdout.includes("[REDACTED]"), true);
  assert.equal(
    await waitFor(async () => !(await isPortListening({ host: "127.0.0.1", port }))),
    true,
    "port was still open after stop",
  );
});

test("managed development server handles early exit, readiness timeout, and port conflicts without stopping other processes", async (t) => {
  await t.test("early exit is reported with logs and exit details", async (t2) => {
    const cwd = await tempDir(t2);
    await writeFile(join(cwd, "early.mjs"), EARLY_EXIT_SCRIPT);
    const port = await getFreePort();
    await assert.rejects(
      () =>
        startDevelopmentServer({
          command: `node early.mjs ${port}`,
          cwd,
          baseUrl: `http://127.0.0.1:${port}`,
          readinessTimeoutMs: 5000,
          pollIntervalMs: 50,
          env: envWithNodeOnPath(),
        }),
      (error) => {
        assert.ok(error instanceof DevelopmentServerError);
        assert.equal(error.code, "SERVER_EXITED_EARLY");
        const record = error.details.record;
        assert.equal(record.status, "exited-early");
        assert.equal(record.startedByAgentQa, true);
        assert.equal(record.process.exitCode, 3);
        assert.equal(record.stop.method, "already-exited");
        assert.equal(record.stop.completed, true);
        assert.match(record.logs.stderr, /fixture fatal: boom/);
        return true;
      },
    );
  });

  await t.test("readiness timeout stops the process tree it started", async (t2) => {
    const cwd = await tempDir(t2);
    await writeFile(join(cwd, "idle.mjs"), IDLE_SERVER_SCRIPT);
    const port = await getFreePort();
    await assert.rejects(
      () =>
        startDevelopmentServer({
          command: `node idle.mjs ${port}`,
          cwd,
          baseUrl: `http://127.0.0.1:${port}`,
          readinessTimeoutMs: 400,
          pollIntervalMs: 50,
          env: envWithNodeOnPath(),
        }),
      (error) => {
        assert.ok(error instanceof DevelopmentServerError);
        assert.equal(error.code, "SERVER_READINESS_TIMEOUT");
        const record = error.details.record;
        assert.equal(record.status, "readiness-timeout");
        assert.equal(record.stop.attempted, true);
        assert.equal(record.stop.completed, true, record.stop.error ?? "stop did not complete");
        return true;
      },
    );
    const pid = Number((await readFile(join(cwd, "idle.pid"), "utf8")).trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    const gone = await waitFor(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 4000 },
    );
    assert.equal(gone, true, "timed-out server process is still alive");
  });

  await t.test("a spawn error is reported as a start failure without cleanup", async (t2) => {
    const cwd = await tempDir(t2);
    const port = await getFreePort();
    await assert.rejects(
      () =>
        startDevelopmentServer({
          command: "node fixture-server.mjs",
          cwd,
          baseUrl: `http://127.0.0.1:${port}`,
          readinessTimeoutMs: 1000,
          env: envWithNodeOnPath(),
          spawnProcess: () => {
            const error = new Error("spawn EACCES");
            error.code = "EACCES";
            throw error;
          },
        }),
      (error) => {
        assert.ok(error instanceof DevelopmentServerError);
        assert.equal(error.code, "SERVER_START_FAILED");
        const record = error.details.record;
        assert.equal(record.status, "start-failed");
        assert.equal(record.startedByAgentQa, false);
        assert.equal(record.stop.method, "not-started");
        assert.equal(record.stop.completed, true);
        assert.match(record.error.message, /spawn EACCES/);
        return true;
      },
    );
  });

  await t.test("an already used port is never treated as ready and is not stopped", async (t2) => {
    const cwd = await tempDir(t2);
    await writeFile(join(cwd, "fixture-server.mjs"), FIXTURE_SERVER_SCRIPT);
    const external = await startExternalServer();
    t2.after(() => external.close());
    const baseUrl = external.baseUrl;
    await assert.rejects(
      () =>
        startDevelopmentServer({
          command: `node fixture-server.mjs ${external.port}`,
          cwd,
          baseUrl,
          readinessTimeoutMs: 5000,
          pollIntervalMs: 50,
          env: envWithNodeOnPath(),
        }),
      (error) => {
        assert.ok(error instanceof DevelopmentServerError);
        assert.equal(error.code, "SERVER_PORT_IN_USE");
        const record = error.details.record;
        assert.equal(record.status, "port-in-use");
        assert.equal(record.startedByAgentQa, false);
        assert.equal(record.stop.method, "not-started");
        return true;
      },
    );
    assert.equal(await exists(join(cwd, "server.pid")), false);
    const response = await httpGet(`${baseUrl}/`);
    assert.equal(response.status, 200);
    assert.match(response.body, /External Server/);
  });
});

test("managed development server run passes with server evidence, permission, report, show output, and cleanup", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: `node fixture-server.mjs ${port}`,
    files: { "fixture-server.mjs": FIXTURE_SERVER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, {
    baseUrl: `http://127.0.0.1:${port}`,
    readinessTimeoutMs: 5000,
  });

  const plannedShow = execute(["verify", "show", runId], cwd);
  assert.equal(plannedShow.status, 0, plannedShow.stderr);
  assert.match(plannedShow.stdout, /Server mode: managed/);
  assert.match(plannedShow.stdout, /Readiness timeout: 5000 ms/);
  assert.match(plannedShow.stdout, /Development server command: node fixture-server\.mjs/);

  const serverRequests = [];
  const browserRequests = [];
  const factory = createFakeBrowserFactory();
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async (request) => {
      serverRequests.push(request);
      return { granted: true, mode: "callback" };
    },
    authorizeBrowser: async (request) => {
      browserRequests.push(request);
      return { granted: true, mode: "callback" };
    },
    browserSessionFactory: factory,
    env: envWithNodeOnPath({ FIXTURE_SECRET: secretValue }),
  });
  assert.equal(serverRequests.length, 1);
  assert.match(serverRequests[0].command, /^node fixture-server\.mjs \d+$/);
  assert.equal(serverRequests[0].requestedExecutable, "node");
  assert.equal(serverRequests[0].cwd, resolve(cwd));
  assert.equal(serverRequests[0].baseUrl, `http://127.0.0.1:${port}/`);
  assert.equal(serverRequests[0].readinessTimeoutMs, 5000);
  assert.equal(serverRequests[0].shell, false);
  assert.equal(serverRequests[0].browserChecks.length, 1);
  assert.equal(serverRequests[0].browserChecks[0].requirementId, requirementId);
  assert.match(serverRequests[0].environment.policy, /minimal-allowlist/);
  assert.equal(browserRequests.length, 1);
  assert.equal(browserRequests[0].managedServer, true);
  assert.equal(result.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.PASS);
  assert.equal(result.verdicts.verdicts[0].method, VERIFICATION_METHODS.BROWSER);
  assert.equal(factory.sessions.length, 1);

  assert.equal(result.report.server.lifecycles.length, 1);
  const lifecycle = result.report.server.lifecycles[0];
  assert.equal(lifecycle.result, "ready");
  assert.equal(lifecycle.startedByAgentQa, true);
  assert.equal(lifecycle.stop.completed, true);
  assert.equal(lifecycle.stop.attempted, true);
  assert.equal(lifecycle.permission.granted, true);
  assert.equal(lifecycle.permission.mode, "callback");
  assert.equal(lifecycle.command.requested, `node fixture-server.mjs ${port}`);
  assert.equal(lifecycle.browserChecks[0].checkId, browserRequests[0].checkId);
  assert.equal(result.report.server.summary.readyServers, 1);
  assert.equal(result.report.browser.summary.totalChecks, 1);
  assert.equal(result.report.browser.summary.passedChecks, 1);
  assert.equal(result.report.browser.checks[0].data, undefined);
  assert.equal(result.report.server.lifecycles.length, 1);
  assert.equal(
    result.report.limitations.some((item) => /stops only the process tree it started/.test(item)),
    true,
  );
  assert.equal(
    result.report.limitations.some((item) => /already-running local application/.test(item)),
    false,
  );
  assert.match(result.markdown, /## Development server evidence/);
  assert.match(result.markdown, /Development server started, became ready, and was stopped by Veriqo\./);
  assert.match(result.markdown, /fixture ready/);
  assert.equal(result.markdown.includes(secretValue), false);

  const { payload: serverPayload } = await readEvidencePayload(
    cwd,
    runId,
    result,
    "development-server",
  );
  assert.equal(serverPayload.data.result, "ready");
  assert.equal(serverPayload.data.startedByAgentQa, true);
  assert.equal(serverPayload.data.permission.granted, true);
  assert.equal(serverPayload.data.logs.stdout.includes(secretValue), false);
  assert.equal(serverPayload.data.logs.stdout.includes("[REDACTED]"), true);
  assert.match(serverPayload.data.logs.stdout, /env-check: absent/);
  assert.equal(serverPayload.data.stop.completed, true);
  const { payload: browserPayload } = await readEvidencePayload(
    cwd,
    runId,
    result,
    "browser-check",
  );
  assert.equal(browserPayload.data.browser.serverMode, "managed");
  assert.equal(browserPayload.data.server.mode, "managed");
  assert.equal(browserPayload.data.server.result, "ready");
  assert.equal(browserPayload.data.server.startedByAgentQa, true);

  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Development server evidence:/);
  assert.match(shown.stdout, /Result: ready/);
  assert.match(shown.stdout, /started by Veriqo: yes/);
  assert.match(shown.stdout, /Stop: attempted yes; completed yes/);
  assert.match(shown.stdout, /Browser verification evidence:/);
  const reportOnDisk = JSON.parse(
    await readFile(join(cwd, ".agent-qa", "reports", `${runId}.json`), "utf8"),
  );
  assert.equal(reportOnDisk.server.lifecycles[0].result, "ready");
  assert.equal(reportOnDisk.server.lifecycles[0].command.requestedExecutable, "node");

  assert.equal(await exists(join(cwd, "server.pid")), true);
  const pid = Number((await readFile(join(cwd, "server.pid"), "utf8")).trim());
  const gone = await waitFor(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    { timeoutMs: 4000 },
  );
  assert.equal(gone, true, "managed server process is still alive after the run");
  assert.equal(
    await waitFor(async () => !(await isPortListening({ host: "127.0.0.1", port }))),
    true,
    "managed server port is still open after the run",
  );
});

test("managed development server permission denial blocks browser checks and starts nothing", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: `node fixture-server.mjs ${port}`,
    files: { "fixture-server.mjs": FIXTURE_SERVER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
  const serverRequests = [];
  let browserAuthorized = false;
  let browserCreated = false;
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async (request) => {
      serverRequests.push(request);
      return { granted: false, mode: "callback" };
    },
    authorizeBrowser: async () => {
      browserAuthorized = true;
      return { granted: true, mode: "callback" };
    },
    browserSessionFactory: async () => {
      browserCreated = true;
      return createFakeSession();
    },
    env: envWithNodeOnPath(),
  });
  assert.equal(serverRequests.length, 1);
  assert.equal(browserAuthorized, false);
  assert.equal(browserCreated, false);
  assert.equal(await exists(join(cwd, "server.pid")), false);
  assert.equal(result.verdicts.overallResult, VERDICTS.NOT_TESTED);
  assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.NOT_TESTED);
  assert.equal(result.report.server.lifecycles.length, 1);
  assert.equal(result.report.server.lifecycles[0].result, "permission-denied");
  assert.equal(result.report.server.lifecycles[0].permission.requested, true);
  assert.equal(result.report.server.lifecycles[0].permission.granted, false);
  assert.equal(result.report.server.lifecycles[0].startedByAgentQa, false);
  assert.equal(result.report.browser.summary.blockedChecks, 1);
  assert.equal(result.report.browser.summary.screenshots, 0);
  assert.equal(result.report.browser.checks[0].result, "server-permission-denied");
  const { payload: serverPayload } = await readEvidencePayload(
    cwd,
    runId,
    result,
    "development-server",
  );
  assert.equal(serverPayload.data.result, "permission-denied");
  assert.equal(serverPayload.data.error.code, "SERVER_PERMISSION_DENIED");
  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
});

test("missing, invalid, or unresolvable development server configuration gives NOT TESTED without running anything", async (t) => {
  await t.test("missing developmentServer.command", async (t2) => {
    const port = await getFreePort();
    const cwd = await setupProject(t2, { developmentServerCommand: null });
    const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
    let serverAuthorized = false;
    let browserCreated = false;
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeServer: async () => {
        serverAuthorized = true;
        return { granted: true, mode: "callback" };
      },
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: async () => {
        browserCreated = true;
        return createFakeSession();
      },
      env: envWithNodeOnPath(),
    });
    assert.equal(serverAuthorized, false);
    assert.equal(browserCreated, false);
    assert.equal(result.verdicts.overallResult, VERDICTS.NOT_TESTED);
    assert.equal(result.report.server.lifecycles[0].result, "not-configured");
    assert.equal(result.report.browser.checks[0].result, "server-not-configured");
  });

  await t.test("unsafe shell syntax in the configured command", async (t2) => {
    const port = await getFreePort();
    const cwd = await setupProject(t2, {
      developmentServerCommand: "node fixture-server.mjs && calc",
    });
    const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
    let serverAuthorized = false;
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeServer: async () => {
        serverAuthorized = true;
        return { granted: true, mode: "callback" };
      },
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: createFakeBrowserFactory(),
      env: envWithNodeOnPath(),
    });
    assert.equal(serverAuthorized, false);
    assert.equal(result.verdicts.overallResult, VERDICTS.NOT_TESTED);
    assert.equal(result.report.server.lifecycles[0].result, "command-invalid");
    assert.equal(result.report.browser.checks[0].result, "server-command-invalid");
    assert.match(result.report.server.lifecycles[0].error.message, /shell operators/);
  });

  await t.test("executable missing from PATH", async (t2) => {
    const port = await getFreePort();
    const cwd = await setupProject(t2, {
      developmentServerCommand: "definitely-missing-agent-qa-dev-server --port 4173",
    });
    const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeServer: async () => ({ granted: true, mode: "callback" }),
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: createFakeBrowserFactory(),
      env: envWithNodeOnPath(),
    });
    assert.equal(result.verdicts.overallResult, VERDICTS.NOT_TESTED);
    assert.equal(result.report.server.lifecycles[0].result, "executable-not-found");
    assert.equal(result.report.browser.checks[0].result, "server-executable-not-found");
  });
});

test("managed server port conflict gives NOT TESTED and leaves the existing server running", async (t) => {
  const external = await startExternalServer();
  t.after(() => external.close());
  const cwd = await setupProject(t, {
    developmentServerCommand: `node fixture-server.mjs ${external.port}`,
    files: { "fixture-server.mjs": FIXTURE_SERVER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, { baseUrl: external.baseUrl });
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async () => ({ granted: true, mode: "callback" }),
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: createFakeBrowserFactory(),
    env: envWithNodeOnPath(),
  });
  assert.equal(result.verdicts.overallResult, VERDICTS.NOT_TESTED);
  assert.equal(result.report.server.lifecycles[0].result, "port-in-use");
  assert.equal(result.report.server.lifecycles[0].startedByAgentQa, false);
  assert.equal(result.report.browser.checks[0].result, "server-port-in-use");
  assert.equal(await exists(join(cwd, "server.pid")), false);
  const response = await httpGet(`${external.baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.body, /External Server/);
});

test("managed server readiness timeout and early exit give NEEDS REVIEW and record logs", async (t) => {
  await t.test("readiness timeout", async (t2) => {
    const port = await getFreePort();
    const cwd = await setupProject(t2, {
      developmentServerCommand: `node idle.mjs ${port}`,
      files: { "idle.mjs": IDLE_SERVER_SCRIPT },
    });
    const runId = await planBrowserRun(cwd, {
      baseUrl: `http://127.0.0.1:${port}`,
      readinessTimeoutMs: 1000,
    });
    let browserCreated = false;
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeServer: async () => ({ granted: true, mode: "callback" }),
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: async () => {
        browserCreated = true;
        return createFakeSession();
      },
      env: envWithNodeOnPath(),
    });
    assert.equal(browserCreated, false);
    assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
    assert.equal(result.report.server.lifecycles[0].result, "timeout");
    assert.equal(result.report.server.lifecycles[0].status, "readiness-timeout");
    assert.equal(result.report.server.lifecycles[0].stop.completed, true);
    assert.equal(result.report.browser.checks[0].result, "server-timeout");
    assert.equal(result.report.server.summary.failedServers, 1);
    const pid = Number((await readFile(join(cwd, "idle.pid"), "utf8")).trim());
    const gone = await waitFor(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 4000 },
    );
    assert.equal(gone, true, "timed-out server process is still alive");
    assert.match(result.markdown, /fixture|idle server started/);
  });

  await t.test("early exit", async (t2) => {
    const port = await getFreePort();
    const cwd = await setupProject(t2, {
      developmentServerCommand: `node early.mjs ${port}`,
      files: { "early.mjs": EARLY_EXIT_SCRIPT },
    });
    const runId = await planBrowserRun(cwd, {
      baseUrl: `http://127.0.0.1:${port}`,
      readinessTimeoutMs: 5000,
    });
    const result = await executeVerificationRun({
      cwd,
      runId,
      authorizeServer: async () => ({ granted: true, mode: "callback" }),
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: createFakeBrowserFactory(),
      env: envWithNodeOnPath(),
    });
    assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
    assert.equal(result.report.server.lifecycles[0].result, "exited-early");
    assert.equal(result.report.server.lifecycles[0].process.exitCode, 3);
    assert.equal(result.report.server.lifecycles[0].stop.completed, true);
    assert.match(result.report.server.lifecycles[0].logs.stderr, /fixture fatal: boom/);
    assert.equal(result.report.browser.checks[0].result, "server-exited-early");
    assert.match(result.markdown, /fixture fatal: boom/);
  });
});

test("managed server start failure gives NEEDS REVIEW and records the failure", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: "node fixture-server.mjs",
  });
  const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
  const record = createDevelopmentServerRecord({
    command: "node fixture-server.mjs",
    cwd,
    baseUrl: `http://127.0.0.1:${port}/`,
    readinessTimeoutMs: 5000,
  });
  record.status = "start-failed";
  record.stop.completed = true;
  record.stop.method = "not-started";
  record.error = { code: "SERVER_START_FAILED", message: "simulated spawn failure" };
  const failure = new DevelopmentServerError(
    "SERVER_START_FAILED",
    "The development server could not start: simulated spawn failure",
    { record },
  );
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async () => ({ granted: true, mode: "callback" }),
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: createFakeBrowserFactory(),
    startDevelopmentServer: async () => {
      throw failure;
    },
    env: envWithNodeOnPath(),
  });
  assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.report.server.lifecycles[0].result, "start-failed");
  assert.equal(result.report.server.lifecycles[0].startedByAgentQa, false);
  assert.equal(result.report.browser.checks[0].result, "server-start-failed");
  assert.equal(result.report.server.summary.failedServers, 1);
  assert.match(result.markdown, /simulated spawn failure/);
  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
});

test("managed server cleanup failure downgrades a passing browser check to NEEDS REVIEW", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: "node fixture-server.mjs",
  });
  const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
  const baseUrl = `http://127.0.0.1:${port}/`;
  const record = createDevelopmentServerRecord({
    command: "node fixture-server.mjs",
    cwd,
    baseUrl,
    readinessTimeoutMs: 5000,
  });
  record.status = "ready";
  record.startedByAgentQa = true;
  record.startedAt = "2026-12-21T12:00:00.000Z";
  record.readyAt = "2026-12-21T12:00:01.000Z";
  record.readinessDurationMs = 1000;
  record.readinessProbes = 2;
  record.process = { pid: 999999, exitCode: null, signal: null, exitedAt: null };
  let stopCalled = 0;
  const handle = {
    record,
    async stop() {
      stopCalled += 1;
      record.stop = {
        ...record.stop,
        attempted: true,
        completed: false,
        method: process.platform === "win32" ? "taskkill-tree" : "process-group",
        forced: true,
        stoppedAt: "2026-12-21T12:00:02.000Z",
        durationMs: 1000,
        error: "process tree did not exit",
      };
      return record.stop;
    },
  };
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async () => ({ granted: true, mode: "callback" }),
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: createFakeBrowserFactory(),
    startDevelopmentServer: async () => handle,
    env: envWithNodeOnPath(),
  });
  assert.equal(stopCalled, 1);
  assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.verdicts.verdicts[0].criteria[0].outcome, "inconclusive");
  assert.match(result.verdicts.verdicts[0].criteria[0].summary, /could not be confirmed stopped/);
  assert.equal(result.report.server.lifecycles[0].result, "cleanup-failed");
  assert.equal(result.report.server.lifecycles[0].stop.completed, false);
  assert.equal(result.report.server.summary.cleanupFailed, 1);
  assert.match(result.markdown, /Cleanup error:\*\* process tree did not exit/);
  const { payload: browserPayload } = await readEvidencePayload(
    cwd,
    runId,
    result,
    "browser-check",
  );
  assert.equal(browserPayload.data.result, "all-assertions-passed");
  assert.equal(result.report.browser.checks[0].result, "all-assertions-passed");
  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
});

test("managed server is stopped even when the browser session fails", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: `node fixture-server.mjs ${port}`,
    files: { "fixture-server.mjs": FIXTURE_SERVER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, { baseUrl: `http://127.0.0.1:${port}` });
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async () => ({ granted: true, mode: "callback" }),
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: async () => {
      const error = new Error("browser session crashed");
      error.code = "BROWSER_ERROR";
      throw error;
    },
    env: envWithNodeOnPath(),
  });
  assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.report.server.lifecycles[0].result, "ready");
  assert.equal(result.report.server.lifecycles[0].stop.completed, true);
  assert.equal(result.report.browser.checks[0].result, "browser-error");
  assert.equal(await exists(join(cwd, "server.pid")), true);
  assert.equal(
    await waitFor(async () => !(await isPortListening({ host: "127.0.0.1", port }))),
    true,
    "managed server port is still open after a browser failure",
  );
});

test("existing server mode does not run the configured command or stop a manually started server", async (t) => {
  const external = await startExternalServer();
  t.after(() => external.close());
  const cwd = await setupProject(t, {
    developmentServerCommand: "node should-not-run.mjs",
    files: { "should-not-run.mjs": MARKER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, {
    baseUrl: external.baseUrl,
    mode: "existing",
  });
  let serverAuthorized = false;
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeServer: async () => {
      serverAuthorized = true;
      return { granted: true, mode: "callback" };
    },
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: createFakeBrowserFactory(),
    env: envWithNodeOnPath(),
  });
  assert.equal(serverAuthorized, false);
  assert.equal(await exists(join(cwd, "should-not-run.marker")), false);
  assert.equal(result.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(result.report.server.lifecycles.length, 0);
  assert.equal(result.report.browser.checks[0].browser.serverMode, "existing");
  assert.equal(
    result.report.limitations.some((item) => /already-running local application/.test(item)),
    true,
  );
  const response = await httpGet(`${external.baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.body, /External Server/);
});

test("CLI parser and permission prompter handle --allow-server and server prompts", async () => {
  const parsed = parseRunArgs([
    "run-test",
    "--allow-server",
    "--allow-browser",
    "CHK-001",
  ]);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.allowedServer, true);
  assert.deepEqual([...parsed.allowedBrowserCheckIds], ["CHK-001"]);
  assert.equal(parseRunArgs(["run-test"]).allowedServer, false);
  assert.match(parseRunArgs(["run-test", "--allow-server", "extra"]).error, /Usage: veriqo verify run/);

  let flagOutput = "";
  const flagPrompter = createPermissionPrompter({
    input: undefined,
    output: {
      write(chunk) {
        flagOutput += chunk;
      },
    },
    cwd: process.cwd(),
    allowedTestCheckIds: new Set(),
    allowedBrowserCheckIds: new Set(),
    allowedServer: true,
  });
  const flagDecision = await flagPrompter.authorizeServer({
    command: "node fixture.mjs 4173",
  });
  assert.deepEqual(flagDecision, { granted: true, mode: "flag" });
  assert.equal(flagOutput, "");
  flagPrompter.close();

  let promptOutput = "";
  const request = {
    serverId: "development-server",
    command: "npm run dev",
    requestedExecutable: "npm",
    resolvedExecutable: "/usr/bin/npm",
    args: ["run", "dev"],
    cwd: "/tmp/project",
    windowsWrapper: null,
    environment: { policy: "minimal-allowlist", passedNames: ["PATH", "HOME"] },
    baseUrl: "http://127.0.0.1:4173/",
    readinessTimeoutMs: 5000,
    browserChecks: [
      { checkId: "CHK-001", requirementId: "REQ-1", criterionIndex: 0 },
    ],
  };
  const promptPrompter = createPermissionPrompter({
    input: Readable.from(["y\n"]),
    output: {
      write(chunk) {
        promptOutput += chunk;
      },
    },
    cwd: process.cwd(),
    allowedTestCheckIds: new Set(),
    allowedBrowserCheckIds: new Set(),
  });
  const promptDecision = await promptPrompter.authorizeServer(request);
  assert.deepEqual(promptDecision, { granted: true, mode: "prompt" });
  assert.match(promptOutput, /Permission required to start the development server:/);
  assert.match(promptOutput, /Command: npm run dev/);
  assert.match(promptOutput, /Executable: npm \(resolved: \/usr\/bin\/npm\)/);
  assert.match(promptOutput, /Arguments: \["run","dev"\]/);
  assert.match(promptOutput, /Working directory: \. \(\/tmp\/project\)/);
  assert.match(promptOutput, /Base URL: http:\/\/127\.0\.0\.1:4173\//);
  assert.match(promptOutput, /Readiness timeout: 5000 ms/);
  assert.match(promptOutput, /stop only the process tree it started/);
  assert.match(promptOutput, /Start this development server command\? \[y\/N\]/);
  promptPrompter.close();

  let denyOutput = "";
  const denyPrompter = createPermissionPrompter({
    input: Readable.from(["n\n"]),
    output: {
      write(chunk) {
        denyOutput += chunk;
      },
    },
    cwd: process.cwd(),
    allowedTestCheckIds: new Set(),
    allowedBrowserCheckIds: new Set(),
  });
  const denyDecision = await denyPrompter.authorizeServer(request);
  assert.deepEqual(denyDecision, { granted: false, mode: "prompt" });
  assert.match(denyOutput, /Permission required to start the development server:/);
  denyPrompter.close();
});

test("CLI verify run prompts for server permission and denial completes with NOT TESTED", async (t) => {
  const port = await getFreePort();
  const cwd = await setupProject(t, {
    developmentServerCommand: `node fixture-server.mjs ${port}`,
    files: { "fixture-server.mjs": FIXTURE_SERVER_SCRIPT },
  });
  const runId = await planBrowserRun(cwd, {
    baseUrl: `http://127.0.0.1:${port}`,
    readinessTimeoutMs: 5000,
  });
  const run = execute(["verify", "run", runId], cwd, { input: "n\n" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Permission required to start the development server:/);
  assert.match(run.stdout, /Command: node fixture-server\.mjs/);
  assert.match(run.stdout, /Start this development server command\? \[y\/N\]/);
  assert.match(run.stdout, /Overall result: NOT TESTED/);
  assert.match(run.stdout, /Development server: 0 ready, 1 blocked, 0 failed, cleanup failed 0/);
  assert.equal(await exists(join(cwd, "server.pid")), false);
  const report = JSON.parse(
    await readFile(join(cwd, ".agent-qa", "reports", `${runId}.json`), "utf8"),
  );
  assert.equal(report.server.lifecycles[0].result, "permission-denied");
  assert.equal(report.server.lifecycles[0].permission.mode, "prompt");
  assert.equal(report.browser.checks[0].result, "server-permission-denied");
});

test("managed development server stops child processes spawned by the server", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "tree-server.mjs"), TREE_SERVER_SCRIPT);
  const port = await getFreePort();
  const handle = await startDevelopmentServer({
    command: `node tree-server.mjs ${port}`,
    cwd,
    baseUrl: `http://127.0.0.1:${port}`,
    readinessTimeoutMs: 5000,
    pollIntervalMs: 50,
    probeTimeoutMs: 500,
    env: envWithNodeOnPath(),
  });
  t.after(async () => {
    await handle.stop();
  });

  const pids = JSON.parse(await readFile(join(cwd, "tree.pids.json"), "utf8"));
  assert.ok(Number.isInteger(pids.parent) && pids.parent > 0);
  assert.ok(Number.isInteger(pids.child) && pids.child > 0);
  t.after(() => {
    for (const pid of [pids.parent, pids.child]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process already exited.
      }
    }
  });

  const stopped = await handle.stop();
  assert.equal(stopped.completed, true, stopped.error ?? "stop did not complete");
  assert.equal(stopped.method, process.platform === "win32" ? "taskkill-tree" : "process-group");
  const gone = await waitFor(
    () =>
      [pids.parent, pids.child].every((pid) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }),
    { timeoutMs: 5000, intervalMs: 100 },
  );
  assert.equal(gone, true, `child processes are still alive: ${JSON.stringify(pids)}`);
});

test(
  "managed development server runs Windows .cmd and .bat wrappers",
  {
    skip:
      process.platform !== "win32"
        ? "Windows .cmd and .bat wrapper execution is Windows-specific."
        : false,
  },
  async (t) => {
    for (const extension of ["cmd", "bat"]) {
      await t.test(`.${extension}`, async (t2) => {
        const base = await tempDir(t2);
        const cwd = join(base, "cmd wrapper caf\u00e9");
        await mkdir(cwd, { recursive: true });
        await writeFile(join(cwd, "wrapper-server.mjs"), WRAPPER_SERVER_SCRIPT);
        const wrapperBase = `wrapper-${extension}-server`;
        const wrapperPath = join(cwd, `${wrapperBase}.${extension}`);
        await writeFile(
          wrapperPath,
          `@echo off\r\nnode "%~dp0wrapper-server.mjs" %*\r\n`,
          "utf8",
        );
        const port = await getFreePort();
        const env = envWithNodeOnPath({ PATH: `${cwd}${delimiter}${envWithNodeOnPath().PATH}` });
        const parsed = parseDevelopmentServerCommand(`${wrapperBase} ${port}`);
        assert.equal(parsed.valid, true, parsed.error);
        const resolved = await resolveDevelopmentServerCommand({
          parsed,
          cwd,
          env,
          platform: process.platform,
        });
        assert.equal(resolved.valid, true, resolved.error);
        assert.equal(resolved.windowsWrapper, "cmd.exe");

        const handle = await startDevelopmentServer({
          command: `${wrapperBase} ${port}`,
          cwd,
          baseUrl: `http://127.0.0.1:${port}`,
          readinessTimeoutMs: 5000,
          pollIntervalMs: 50,
          probeTimeoutMs: 500,
          env,
        });
        t2.after(async () => {
          await handle.stop();
        });
        const probe = await probeHttpReadiness(`http://127.0.0.1:${port}`, { timeoutMs: 1000 });
        assert.equal(probe.ready, true);
        assert.equal(handle.record.status, "ready");
        assert.equal(handle.record.command.windowsWrapper, "cmd.exe");
        const stopped = await handle.stop();
        assert.equal(stopped.completed, true, stopped.error ?? "stop did not complete");
      });
    }
  },
);
