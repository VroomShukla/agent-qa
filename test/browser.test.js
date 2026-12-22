import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requirementsDirectory } from "../src/requirements/store.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import {
  classifyRequestUrl,
  resolveApprovedPath,
  validateLocalBaseUrl,
  validateLocalPath,
} from "../src/verification/browser/policy.js";
import {
  BROWSER_ACTIONS,
  BROWSER_ASSERTION_ACTIONS,
  validateBrowserPlanSection,
  validateBrowserRecipe,
} from "../src/verification/browser/recipe.js";
import {
  createPlaywrightSession,
  loadPlaywright,
} from "../src/verification/browser/adapter.js";
import { browserMethod } from "../src/verification/methods/browser.js";
import { verifyEvidenceIntegrity } from "../src/verification/evidence.js";
import { createPermissionPrompter, parseRunArgs } from "../src/verification/commands.js";
import {
  createVerificationPlan,
  executeVerificationRun,
  mapBrowserRecipe,
} from "../src/verification/service.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-55555555-5555-4555-8555-555555555555";

function execute(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    env: options.env ? { ...process.env, ...options.env } : process.env,
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
}

async function tempDir(t, prefix = "agent-qa-browser-") {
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
    project: { name: "Browser App", directory: "/tmp/browser-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-browser",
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
      quote: "Build the requested feature.",
    },
    classification: "explicit",
    acceptanceCriteria,
    verificationApproach: "Run the mapped checks and inspect evidence.",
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
    project: { name: "Browser App", directory: resolve(cwd) },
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

async function setupProject(t, { requirements, files = {} } = {}) {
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
          name: "Browser App",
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
  const chosenFiles = { "README.md": "# Demo\nHello from the project.\n", ...files };
  for (const [relativePath, content] of Object.entries(chosenFiles)) {
    await writeProjectFile(cwd, relativePath, content);
  }
  const directory = requirementsDirectory(cwd);
  await mkdir(directory, { recursive: true });
  const set = makeSet(cwd, requirements);
  await writeFile(join(directory, `${taskId}.v1.json`), `${JSON.stringify(set, null, 2)}\n`);
  const approved = execute(["requirements", "approve", taskId], cwd);
  assert.equal(approved.status, 0, approved.stderr);
  return { cwd, set };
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
    if (item.artifact === true) continue;
    payloads[item.id] = await readJsonFile(join(evidenceDir(cwd, runId), item.file));
  }
  return { index, payloads };
}

async function readBrowserEvidence(cwd, runId) {
  const { index, payloads } = await readEvidencePayloads(cwd, runId);
  const entries = Object.values(payloads)
    .filter((payload) => payload.method === VERIFICATION_METHODS.BROWSER)
    .map((payload) => ({ payload, item: index.items.find((item) => item.id === payload.id) }));
  return { index, payloads, entries };
}

async function setPlanBaseUrl(cwd, runId, baseUrl) {
  const planPath = join(runDir(cwd, runId), "plan.json");
  const plan = await readJsonFile(planPath);
  plan.browser.baseUrl = baseUrl;
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
}

async function planWithBrowser(cwd, mappings, { baseUrl = "http://127.0.0.1:4173" } = {}) {
  const planned = await createVerificationPlan({ cwd, taskId });
  if (baseUrl !== null) {
    await setPlanBaseUrl(cwd, planned.runId, baseUrl);
  }
  for (const mapping of mappings) {
    await mapBrowserRecipe({
      cwd,
      runId: planned.runId,
      requirementId: mapping.requirementId,
      criterionNumber: mapping.criterionNumber ?? 1,
      recipe: mapping.recipe,
      timeoutMs: mapping.timeoutMs ?? null,
    });
  }
  return planned.runId;
}

function simpleRecipe(path = "/") {
  return {
    steps: [
      { action: "goto", path },
      { action: "expect-visible", locator: { role: "heading", name: "Sign in" } },
    ],
  };
}

function fullRecipe() {
  return {
    steps: [
      { action: "goto", path: "/" },
      { action: "fill", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
      { action: "fill", locator: { label: "PIN" }, value: "Synthetic-Pin-999" },
      { action: "select-option", locator: { label: "Plan" }, values: ["pro"] },
      { action: "check", locator: { role: "checkbox", name: "Remember me" } },
      { action: "uncheck", locator: { role: "checkbox", name: "Remember me" } },
      { action: "fill", locator: { label: "Password" }, value: "Synthetic-Pass-123!", sensitive: true },
      { action: "click", locator: { role: "button", name: "Sign in" } },
      { action: "expect-visible", locator: { role: "status" } },
      { action: "expect-hidden", locator: { role: "alert" } },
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
      {
        action: "expect-value",
        locator: { label: "Password" },
        value: "Synthetic-Pass-123!",
      },
    ],
  };
}

function createFakeSession(handlers = {}) {
  const calls = [];
  const state = {
    url: handlers.url ?? "http://127.0.0.1:4173/",
    title: handlers.title ?? "Demo Login",
    pageText: handlers.pageText ?? "Sign in to your account",
    screenshotCalls: 0,
    closed: false,
  };
  const session = {
    calls,
    state,
    async goto(path) {
      calls.push({ method: "goto", path });
      if (handlers.gotoError) throw handlers.gotoError;
      state.url = new URL(path, "http://127.0.0.1:4173").href;
      return { url: state.url };
    },
    async fill(locator, value) {
      calls.push({ method: "fill", locator, value });
      if (handlers.fillError) throw handlers.fillError;
      const sensitive =
        typeof handlers.sensitive === "function"
          ? handlers.sensitive(locator, value)
          : Boolean(handlers.sensitive);
      return { sensitive };
    },
    async click(locator) {
      calls.push({ method: "click", locator });
      if (handlers.clickError) throw handlers.clickError;
    },
    async selectOption(locator, values) {
      calls.push({ method: "select-option", locator, values });
      if (handlers.selectOptionError) throw handlers.selectOptionError;
    },
    async check(locator) {
      calls.push({ method: "check", locator });
      if (handlers.checkError) throw handlers.checkError;
    },
    async uncheck(locator) {
      calls.push({ method: "uncheck", locator });
      if (handlers.uncheckError) throw handlers.uncheckError;
    },
    async expectVisible(locator) {
      calls.push({ method: "expect-visible", locator });
      if (handlers.expectVisible) return handlers.expectVisible(locator);
      return { passed: true, observed: "visible" };
    },
    async expectHidden(locator) {
      calls.push({ method: "expect-hidden", locator });
      if (handlers.expectHidden) return handlers.expectHidden(locator);
      return { passed: true, observed: "hidden" };
    },
    async expectText(locator, options) {
      calls.push({ method: "expect-text", locator, options });
      if (handlers.expectText) return handlers.expectText(locator, options);
      return { passed: true, observed: options.text };
    },
    async expectValue(locator, options) {
      calls.push({ method: "expect-value", locator, options });
      if (handlers.expectValue) return handlers.expectValue(locator, options);
      const sensitive =
        typeof handlers.sensitive === "function"
          ? handlers.sensitive(locator, options.value)
          : Boolean(handlers.sensitive);
      return { passed: true, observed: sensitive ? null : options.value, sensitive };
    },
    async expectUrl(options) {
      calls.push({ method: "expect-url", options });
      if (handlers.expectUrl) return handlers.expectUrl(options);
      return {
        passed: true,
        observedUrl: new URL(options.path, "http://127.0.0.1:4173").href,
        observedPath: options.path,
      };
    },
    async screenshot(options) {
      state.screenshotCalls += 1;
      calls.push({ method: "screenshot", options });
      if (handlers.screenshotError) {
        const shouldFail =
          typeof handlers.screenshotError === "boolean"
            ? handlers.screenshotError
            : handlers.screenshotError(state.screenshotCalls);
        if (shouldFail) {
          throw handlers.screenshotError instanceof Error
            ? handlers.screenshotError
            : new Error("screenshot failed");
        }
      }
      return handlers.screenshotBuffer ?? Buffer.from(`PNG-FAKE-${state.screenshotCalls}`);
    },
    async snapshot() {
      calls.push({ method: "snapshot" });
      if (handlers.snapshotError) throw handlers.snapshotError;
      return {
        url: state.url,
        title: state.title,
        pageText: state.pageText,
        pageTextTruncated: false,
        consoleErrors: handlers.consoleErrors ?? [],
        pageErrors: handlers.pageErrors ?? [],
        failedRequests: handlers.failedRequests ?? [],
        httpErrors: handlers.httpErrors ?? [],
        blockedRequests: handlers.blockedRequests ?? [],
        policyViolations: handlers.policyViolations ?? [],
      };
    },
    async close() {
      calls.push({ method: "close" });
      state.closed = true;
    },
  };
  return session;
}

function fakeFactory(handlers = {}) {
  const sessions = [];
  const factory = async ({ baseUrl }) => {
    const sessionHandlers =
      typeof handlers === "function" ? handlers(sessions.length, baseUrl) : handlers;
    const session = createFakeSession(sessionHandlers ?? {});
    sessions.push(session);
    return session;
  };
  factory.sessions = sessions;
  return factory;
}

function createFakeRoute({ url, method = "GET", resourceType = "document", isNavigation = false }) {
  const request = {
    url: () => url,
    method: () => method,
    resourceType: () => resourceType,
    isNavigationRequest: () => isNavigation,
  };
  const route = {
    request: () => request,
    continued: false,
    aborted: null,
    async continue() {
      route.continued = true;
    },
    async abort(reason) {
      route.aborted = reason;
    },
  };
  return route;
}

function createFakePage() {
  const page = new EventEmitter();
  page.state = { url: "", title: "Demo", pageText: "Body text" };
  page.calls = [];
  page.screenshotOptions = null;
  page.forcedType = null;
  page.url = () => page.state.url;
  page.title = async () => page.state.title;
  page.goto = async (url, options) => {
    page.calls.push({ method: "goto", url, options });
    page.state.url = url;
    return { status: 200 };
  };
  page.locator = (selector) => {
    page.calls.push({ method: "locator", selector });
    return {
      selector,
      innerText: async () => page.state.pageText,
      count: async () => 0,
      waitFor: async () => {},
      getAttribute: async () => null,
      inputValue: async () => "",
      fill: async () => {},
      click: async () => {},
      selectOption: async () => {},
      check: async () => {},
      uncheck: async () => {},
    };
  };
  page.screenshot = async (options) => {
    page.screenshotOptions = options;
    return Buffer.from("fake-png-bytes");
  };
  const semanticFactory = (kind, value, options) => {
    page.calls.push({ method: kind, value, options });
    return {
      getAttribute: async (name) => (name === "type" ? page.forcedType : null),
      fill: async (input, fillOptions) => {
        page.calls.push({ method: "fill", input, fillOptions });
      },
      waitFor: async () => {},
      count: async () => 1,
    };
  };
  page.getByRole = (role, options) => semanticFactory("getByRole", role, options);
  page.getByLabel = (label, options) => semanticFactory("getByLabel", label, options);
  page.getByPlaceholder = (text, options) => semanticFactory("getByPlaceholder", text, options);
  page.getByText = (text, options) => semanticFactory("getByText", text, options);
  page.getByAltText = (text, options) => semanticFactory("getByAltText", text, options);
  page.getByTitle = (text, options) => semanticFactory("getByTitle", text, options);
  page.getByTestId = (value) => semanticFactory("getByTestId", value);
  return page;
}

function createFakeContext() {
  const context = new EventEmitter();
  context.routeCalls = [];
  context.routeHandler = null;
  context.newPageCalls = 0;
  context.closed = false;
  context.options = null;
  context.mainPage = null;
  context.newPage = async () => {
    context.newPageCalls += 1;
    context.mainPage = createFakePage();
    return context.mainPage;
  };
  context.route = async (pattern, handler) => {
    context.routeCalls.push(pattern);
    context.routeHandler = handler;
  };
  context.close = async () => {
    context.closed = true;
  };
  return context;
}

function createFakePlaywright({ launchError = null } = {}) {
  const instances = {
    launchOptions: null,
    launchCount: 0,
    contexts: [],
    browserClosed: false,
  };
  const playwright = {
    chromium: {
      launch: async (options) => {
        instances.launchCount += 1;
        instances.launchOptions = options;
        if (launchError) throw launchError;
        return {
          newContext: async (contextOptions) => {
            const context = createFakeContext();
            context.options = contextOptions;
            instances.contexts.push(context);
            return context;
          },
          close: async () => {
            instances.browserClosed = true;
          },
        };
      },
    },
  };
  return { playwright, instances };
}

async function collectRunTexts(cwd, runId) {
  const directory = evidenceDir(cwd, runId);
  const files = await readdir(directory);
  const texts = [];
  for (const file of files) {
    texts.push(await readFile(join(directory, file), "utf8"));
  }
  texts.push(await readFile(reportJsonPath(cwd, runId), "utf8"));
  texts.push(await readFile(reportMarkdownPath(cwd, runId), "utf8"));
  return texts.join("\n");
}

test("browser recipe validation accepts safe semantic steps and rejects unsafe actions, locators, and URLs", () => {
  assert.deepEqual(BROWSER_ACTIONS, [
    "goto",
    "fill",
    "click",
    "select-option",
    "check",
    "uncheck",
    "expect-visible",
    "expect-hidden",
    "expect-text",
    "expect-value",
    "expect-url",
  ]);
  assert.deepEqual(BROWSER_ASSERTION_ACTIONS, [
    "expect-visible",
    "expect-hidden",
    "expect-text",
    "expect-value",
    "expect-url",
  ]);

  const validRecipe = {
    steps: [
      { action: "goto", path: "/login?next=%2Fhome" },
      { action: "fill", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
      { action: "select-option", locator: { label: "Plan" }, values: ["pro"] },
      { action: "check", locator: { role: "checkbox", name: "Remember me", exact: true } },
      { action: "uncheck", locator: { role: "checkbox", name: "Remember me" } },
      { action: "click", locator: { role: "button", name: "Sign in" } },
      { action: "expect-visible", locator: { role: "status" } },
      { action: "expect-hidden", locator: { placeholder: "Error" } },
      {
        action: "expect-text",
        locator: { role: "status" },
        text: "Authentication is not configured",
        exact: false,
      },
      { action: "expect-value", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
      { action: "expect-url", path: "/#password-reset" },
    ],
  };
  assert.deepEqual(validateBrowserRecipe(validRecipe), { valid: true, errors: [] });

  const expectInvalid = (recipe, pattern) => {
    const result = validateBrowserRecipe(recipe);
    assert.equal(result.valid, false, `Expected invalid recipe: ${JSON.stringify(recipe)}`);
    assert.match(result.errors.join(" "), pattern);
  };
  expectInvalid({ steps: [] }, /at least one step/);
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "click", locator: { role: "button" } }] },
    /at least one direct assertion/,
  );
  expectInvalid(
    { steps: [{ action: "expect-visible", locator: { role: "button" } }] },
    /first browser recipe step must be goto/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "evaluate", script: "alert(1)" }, { action: "expect-visible", locator: { role: "button" } }] },
    /Action must be one of/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "http://example.com/" }, { action: "expect-visible", locator: { role: "button" } }] },
    /Path must start with/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "file:///etc/passwd" }, { action: "expect-visible", locator: { role: "button" } }] },
    /Path must start with/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "//example.com/" }, { action: "expect-visible", locator: { role: "button" } }] },
    /must not start with/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "click", locator: { css: "#login-form" } }, { action: "expect-visible", locator: { role: "button" } }] },
    /semantic kind|CSS and XPath/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "click", locator: { role: "button", selector: "#login-form" } }, { action: "expect-visible", locator: { role: "button" } }] },
    /not allowed|CSS, XPath/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "click", locator: { xpath: "//button" } }, { action: "expect-visible", locator: { role: "button" } }] },
    /semantic kind/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "click", locator: { role: "button" } }, { action: "expect-visible", locator: { role: "button" } }], eval: "1+1" },
    /Recipe property "eval" is not allowed/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "expect-text", locator: { role: "status" } }] },
    /Text must be a non-empty string/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "fill", locator: { label: "Email" }, value: "x".repeat(1001) }, { action: "expect-visible", locator: { role: "button" } }] },
    /Value must be a string/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, ...Array.from({ length: 30 }, () => ({ action: "expect-visible", locator: { role: "button" } }))] },
    /30 steps or fewer/,
  );
  expectInvalid(
    { steps: [{ action: "goto", path: "/" }, { action: "upload", locator: { label: "File" } }, { action: "expect-visible", locator: { role: "button" } }] },
    /Action must be one of/,
  );

  assert.equal(validateBrowserPlanSection({ engine: "playwright", browser: "chromium", server: { mode: "existing" }, baseUrl: null, timeoutMs: 30000 }).length, 0);
  assert.match(
    validateBrowserPlanSection({ server: { mode: "start" } }, { hasBrowserChecks: true }).join(" "),
    /server\.mode must be "existing"/,
  );
  assert.match(
    validateBrowserPlanSection({ baseUrl: "http://example.com" }, { hasBrowserChecks: true }).join(" "),
    /localhost, 127\.0\.0\.1, or ::1/,
  );
  assert.match(
    validateBrowserPlanSection({ baseUrl: null }, { hasBrowserChecks: true }).join(" "),
    /browser\.baseUrl must be a local base URL/,
  );
  assert.match(
    validateBrowserPlanSection({ timeoutMs: 10 }).join(" "),
    /browser\.timeoutMs/,
  );
});

test("local URL policy blocks external hosts, credentials, file URLs, and external requests", () => {
  for (const url of [
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://[::1]:4173",
    "https://127.0.0.1:8443",
  ]) {
    const result = validateLocalBaseUrl(url);
    assert.equal(result.valid, true, `${url}: ${result.error}`);
    assert.equal(result.normalized.endsWith("/"), true);
  }
  for (const url of [
    "http://example.com",
    "http://127.0.0.1.evil.example:4173",
    "http://user:pass@127.0.0.1:4173",
    "http://@127.0.0.1:4173",
    "file:///C:/app/index.html",
    "http://127.0.0.1:4173/app/",
    "http://127.0.0.1:4173/?x=1",
    "http://0.0.0.0:4173",
    "ftp://127.0.0.1:4173",
  ]) {
    assert.equal(validateLocalBaseUrl(url).valid, false, `Expected invalid base URL: ${url}`);
  }
  assert.equal(validateLocalPath("/").valid, true);
  assert.equal(validateLocalPath("/login?x=1#reset").valid, true);
  for (const path of ["/ /", "login", "//evil.com", "http://127.0.0.1/", "/\\evil", "javascript:alert(1)", "/a\nb"]) {
    assert.equal(validateLocalPath(path).valid, false, `Expected invalid path: ${path}`);
  }
  assert.equal(resolveApprovedPath("http://127.0.0.1:4173", "/#password-reset").path, "/#password-reset");
  assert.equal(resolveApprovedPath("http://127.0.0.1:4173", "//evil.com").valid, false);

  const origin = "http://127.0.0.1:4173";
  assert.deepEqual(classifyRequestUrl("http://127.0.0.1:4173/app.js", origin), {
    allowed: true,
    reason: "approved-origin",
  });
  assert.equal(classifyRequestUrl("https://example.com/track.js", origin).allowed, false);
  assert.equal(classifyRequestUrl("https://example.com/track.js", origin).reason, "external-origin");
  assert.equal(classifyRequestUrl("http://localhost:4173/app.js", origin).allowed, false);
  assert.equal(classifyRequestUrl("file:///C:/secret.txt", origin).allowed, false);
  assert.equal(classifyRequestUrl("file:///C:/secret.txt", origin).reason, "file-url");
  assert.equal(classifyRequestUrl("http://user:pass@127.0.0.1:4173/", origin).reason, "credentials-in-url");
  assert.equal(classifyRequestUrl("javascript:alert(1)", origin).allowed, false);
  assert.equal(classifyRequestUrl("javascript:alert(1)", origin, { isNavigation: true }).allowed, false);
  assert.equal(classifyRequestUrl("data:image/svg+xml,abc", origin).allowed, true);
  assert.equal(classifyRequestUrl("data:text/html,hi", origin, { isNavigation: true }).allowed, false);
});

test("verify browser map validates recipes, requires a base URL, and show prints browser recipes", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-BROWSER", "The login page has a sign-in form.", [
        "The sign-in form is visible.",
      ]),
    ],
  });
  const planned = execute(["verify", "plan", taskId], cwd);
  assert.equal(planned.status, 0, planned.stderr);
  const runId = planned.stdout.match(/Verification run planned: (run-[0-9a-f-]+)/)[1];
  const planPath = join(runDir(cwd, runId), "plan.json");
  const initialPlan = await readJsonFile(planPath);
  assert.deepEqual(initialPlan.browser, {
    engine: "playwright",
    browser: "chromium",
    server: { mode: "existing" },
    baseUrl: null,
    timeoutMs: 30000,
  });
  assert.match(planned.stdout, /browser: 0/);

  const recipePath = join(cwd, "recipe.json");
  const validRecipe = simpleRecipe("/");
  await writeFile(
    recipePath,
    `${JSON.stringify({
      steps: [
        { action: "goto", path: "/" },
        { action: "fill", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
        { action: "fill", locator: { label: "Password" }, value: "Synthetic-Pass-123!", sensitive: true },
        { action: "click", locator: { role: "button", name: "Sign in" } },
        { action: "expect-visible", locator: { role: "status" } },
        { action: "expect-text", locator: { role: "status" }, text: "Authentication is not configured" },
        { action: "expect-url", path: "/" },
      ],
    }, null, 2)}\n`,
  );

  const missingBaseUrl = execute(
    ["verify", "browser", "map", runId, "REQ-BROWSER", "1", recipePath],
    cwd,
  );
  assert.equal(missingBaseUrl.status, 1);
  assert.match(missingBaseUrl.stderr, /browser\.baseUrl/);

  await setPlanBaseUrl(cwd, runId, "http://127.0.0.1:4173");

  const invalidRecipePath = join(cwd, "invalid-recipe.json");
  await writeFile(
    invalidRecipePath,
    `${JSON.stringify({
      steps: [
        { action: "goto", path: "/" },
        { action: "click", locator: { role: "button", name: "Sign in" } },
      ],
    }, null, 2)}\n`,
  );
  const invalidMap = execute(
    ["verify", "browser", "map", runId, "REQ-BROWSER", "1", invalidRecipePath],
    cwd,
  );
  assert.equal(invalidMap.status, 1);
  assert.match(invalidMap.stderr, /browser recipe is not valid/i);
  assert.match(invalidMap.stderr, /at least one direct assertion/);
  assert.deepEqual(await readJsonFile(planPath), {
    ...initialPlan,
    browser: { ...initialPlan.browser, baseUrl: "http://127.0.0.1:4173" },
  });

  const mapped = execute(
    ["verify", "browser", "map", runId, "REQ-BROWSER", "1", recipePath, "--timeout", "5000"],
    cwd,
  );
  assert.equal(mapped.status, 0, mapped.stderr);
  assert.match(mapped.stdout, /Mapped browser recipe to REQ-BROWSER criterion 1 \(CHK-\d+\)/);
  assert.match(mapped.stdout, /URL: http:\/\/127\.0\.0\.1:4173\//);
  assert.match(mapped.stdout, /Ordered browser actions and assertions:/);
  assert.match(mapped.stdout, /1\. goto \//);
  assert.match(mapped.stdout, /4\. click role=button name="Sign in"/);
  assert.match(mapped.stdout, /Synthetic test data:/);
  assert.match(mapped.stdout, /Timeout: 5000 ms/);

  const mappedPlan = await readJsonFile(planPath);
  const requirement = mappedPlan.requirements.find((entry) => entry.requirementId === "REQ-BROWSER");
  assert.equal(requirement.method, VERIFICATION_METHODS.BROWSER);
  assert.equal(requirement.criteria[0].method, VERIFICATION_METHODS.BROWSER);
  assert.equal(requirement.criteria[0].checks.length, 1);
  const check = requirement.criteria[0].checks[0];
  assert.equal(check.method, VERIFICATION_METHODS.BROWSER);
  assert.equal(check.type, "browser");
  assert.equal(check.timeoutMs, 5000);

  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Browser configuration:/);
  assert.match(shown.stdout, /Server mode: existing/);
  assert.match(shown.stdout, /Base URL: http:\/\/127\.0\.0\.1:4173/);
  assert.match(shown.stdout, /Criterion 1 \(browser\): The sign-in form is visible\./);
  assert.match(shown.stdout, /Check CHK-\d+: browser recipe/);
  assert.match(shown.stdout, /URL: http:\/\/127\.0\.0\.1:4173\//);
  assert.match(shown.stdout, /Ordered browser actions and assertions:/);
  assert.match(shown.stdout, /1\. goto \//);
  assert.match(shown.stdout, /Synthetic test data:/);
  assert.match(shown.stdout, /Timeout: 5000 ms/);
  assert.match(shown.stdout, /verify browser map/);

  const badUsage = execute(["verify", "browser"], cwd);
  assert.equal(badUsage.status, 1);
  assert.match(badUsage.stderr, /Usage: agent-qa verify browser map/);
  const missingRecipe = execute(
    ["verify", "browser", "map", runId, "REQ-BROWSER", "1", "missing-recipe.json"],
    cwd,
  );
  assert.equal(missingRecipe.status, 1);
  assert.match(missingRecipe.stderr, /Browser recipe file not found/);
  assert.ok(validRecipe.steps.length > 0);
});

test("browser permission is required for each run and denial gives NOT TESTED", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-BROWSER", "The login page has a sign-in form.", [
        "The sign-in form is visible.",
      ]),
    ],
  });
  const runId = await planWithBrowser(cwd, [
    {
      requirementId: "REQ-BROWSER",
      recipe: {
        steps: [
          { action: "goto", path: "/" },
          { action: "fill", locator: { label: "Email address" }, value: "qa+demo@example.invalid" },
          { action: "fill", locator: { label: "Password" }, value: "Synthetic-Pass-123!", sensitive: true },
          { action: "click", locator: { role: "button", name: "Sign in" } },
          { action: "expect-visible", locator: { role: "status" } },
        ],
      },
      timeoutMs: 5000,
    },
  ]);

  const denied = execute(["verify", "run", runId], cwd, { input: "n\n" });
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stdout, /Permission required for browser check CHK-001 \(REQ-BROWSER, criterion 1\):/);
  assert.match(denied.stdout, /Requirement: REQ-BROWSER - The login page has a sign-in form\./);
  assert.match(denied.stdout, /Criterion: The sign-in form is visible\./);
  assert.match(denied.stdout, /URL: http:\/\/127\.0\.0\.1:4173\//);
  assert.match(denied.stdout, /Timeout: 5000 ms/);
  assert.match(denied.stdout, /Ordered browser actions and assertions:/);
  assert.match(denied.stdout, /1\. goto \//);
  assert.match(denied.stdout, /2\. fill label="Email address" = "qa\+demo@example\.invalid"/);
  assert.match(denied.stdout, /3\. fill label="Password" = "Synthetic-Pass-123!" \(sensitive\)/);
  assert.match(denied.stdout, /5\. expect-visible role=status/);
  assert.match(denied.stdout, /Synthetic test data:/);
  assert.match(denied.stdout, /Run this browser check\? \[y\/N\]/);
  assert.match(denied.stdout, /Overall result: NOT TESTED/);
  assert.match(denied.stdout, /\[REQ-BROWSER\] NOT TESTED/);

  const evidence = await readBrowserEvidence(cwd, runId);
  assert.equal(evidence.entries.length, 1);
  const payload = evidence.entries[0].payload;
  assert.equal(payload.kind, "browser-check-blocked");
  assert.equal(payload.data.result, "permission-denied");
  assert.equal(payload.data.permission.requested, true);
  assert.equal(payload.data.permission.granted, false);
  assert.equal(payload.data.permission.mode, "prompt");
  assert.equal(payload.data.execution.executed, false);
  assert.equal(payload.data.steps.every((step) => step.status === "skipped"), true);
  assert.match(payload.data.policy.message, /Permission was denied/);

  const verdicts = await readJsonFile(join(runDir(cwd, runId), "verdicts.json"));
  assert.equal(verdicts.overallResult, VERDICTS.NOT_TESTED);
  assert.equal(verdicts.verdicts[0].verdict, VERDICTS.NOT_TESTED);
  const report = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(report.browser.checks.length, 1);
  assert.equal(report.browser.summary.permissionDeniedChecks, 1);
  assert.equal(report.browser.summary.blockedChecks, 1);
  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /## Browser verification evidence/);
  assert.match(markdown, /Permission denied checks: 1/);
  assert.match(markdown, /Permission was denied/);

  const completedRerun = execute(["verify", "run", runId], cwd, { input: "y\n" });
  assert.equal(completedRerun.status, 1);
  assert.match(completedRerun.stderr, /already completed/);
});

test("browser check success stores screenshots with hashes, masks secrets, and gives PASS", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-BROWSER", "The login page works in a browser.", [
        "The sign-in form shows the demo status message.",
      ]),
    ],
  });
  const runId = await planWithBrowser(cwd, [
    { requirementId: "REQ-BROWSER", recipe: fullRecipe() },
  ]);
  const factory = fakeFactory({
    title: "Sign in · Lumen Demo",
    pageText: "Sign in to your account\nEmail address\nPassword",
    sensitive: (locator) => locator?.label === "PIN",
  });
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: factory,
  });
  assert.equal(result.verdicts.overallResult, VERDICTS.PASS);
  assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.PASS);
  assert.match(
    result.verdicts.verdicts[0].explanation,
    /Direct browser evidence satisfies every acceptance criterion/,
  );

  assert.equal(factory.sessions.length, 1);
  const session = factory.sessions[0];
  assert.equal(session.state.closed, true);
  const calledMethods = session.calls.map((call) => call.method);
  for (const method of [
    "goto",
    "fill",
    "select-option",
    "check",
    "uncheck",
    "click",
    "expect-visible",
    "expect-hidden",
    "expect-text",
    "expect-value",
    "expect-url",
    "screenshot",
    "snapshot",
    "close",
  ]) {
    assert.ok(calledMethods.includes(method), `Expected browser session call: ${method}`);
  }
  const screenshotOptions = session.calls.find((call) => call.method === "screenshot").options;
  assert.equal(screenshotOptions.maskPasswords, true);

  const evidence = await readBrowserEvidence(cwd, runId);
  assert.equal(evidence.entries.length, 1);
  const payload = evidence.entries[0].payload;
  const data = payload.data;
  assert.equal(payload.kind, "browser-check");
  assert.equal(data.result, "all-assertions-passed");
  assert.equal(data.browser.engine, "playwright");
  assert.equal(data.browser.name, "chromium");
  assert.equal(data.browser.serverMode, "existing");
  assert.equal(data.baseUrl, "http://127.0.0.1:4173/");
  assert.equal(data.page.url, "http://127.0.0.1:4173/");
  assert.equal(data.page.title, "Sign in · Lumen Demo");
  assert.equal(data.permission.requested, true);
  assert.equal(data.permission.granted, true);
  assert.equal(data.permission.mode, "callback");
  assert.match(data.execution.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(data.execution.completedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(data.execution.executed, true);
  assert.equal(data.steps.length, 14);
  assert.equal(data.assertions.length, 6);
  assert.equal(data.assertions.every((assertion) => assertion.outcome === "pass"), true);
  assert.equal(data.consoleErrors.length, 0);
  assert.equal(data.pageErrors.length, 0);
  assert.equal(data.failedRequests.length, 0);
  assert.equal(data.httpErrors.length, 0);
  assert.equal(data.blockedRequests.length, 0);
  assert.equal(data.policyViolations.length, 0);

  const pinStep = data.steps.find((step) => step.order === 3);
  assert.equal(pinStep.sensitive, true);
  assert.equal(pinStep.value, "[REDACTED]");
  const passwordStep = data.steps.find((step) => step.order === 7);
  assert.equal(passwordStep.sensitive, true);
  assert.equal(passwordStep.value, "[REDACTED]");
  const passwordRecipeStep = data.recipe.steps.find((step) => step.action === "fill" && step.locator?.label === "Password");
  assert.equal(passwordRecipeStep.value, "[REDACTED]");
  const pinRecipeStep = data.recipe.steps.find((step) => step.action === "fill" && step.locator?.label === "PIN");
  assert.equal(pinRecipeStep.value, "[REDACTED]");
  const passwordExpectation = data.assertions.find(
    (assertion) => assertion.action === "expect-value" && assertion.locator === 'label="Password"',
  );
  assert.equal(passwordExpectation.redacted, true);
  assert.equal(passwordExpectation.expected, "[REDACTED]");
  assert.equal(passwordExpectation.observed, "[REDACTED]");

  assert.equal(evidence.index.items.length, 2);
  const artifactItem = evidence.index.items.find((item) => item.artifact === true);
  assert.ok(artifactItem);
  assert.equal(artifactItem.kind, "browser-screenshot");
  assert.equal(artifactItem.mediaType, "image/png");
  assert.equal(artifactItem.file, "artifact-0001.png");
  const artifactBytes = await readFile(join(evidenceDir(cwd, runId), artifactItem.file));
  assert.equal(artifactBytes.toString("utf8"), "PNG-FAKE-1");
  assert.equal(artifactItem.contentHash, createHash("sha256").update(artifactBytes).digest("hex"));
  assert.equal(artifactItem.size, artifactBytes.length);
  const screenshots = data.artifacts.screenshots;
  assert.equal(screenshots.length, 1);
  assert.equal(screenshots[0].evidenceId, artifactItem.id);
  assert.equal(screenshots[0].label, "after-check");
  assert.equal(screenshots[0].file, artifactItem.file);
  assert.equal(screenshots[0].contentHash, artifactItem.contentHash);

  const integrity = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(integrity.valid, true, integrity.errors.join(" "));
  assert.equal(integrity.artifacts[artifactItem.id].file, artifactItem.file);

  const report = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(report.overallResult, VERDICTS.PASS);
  assert.equal(report.browser.summary.totalChecks, 1);
  assert.equal(report.browser.summary.passedChecks, 1);
  assert.equal(report.browser.summary.screenshots, 1);
  assert.equal(report.browser.checks[0].screenshots[0].contentHash, artifactItem.contentHash);
  assert.ok(report.limitations.some((item) => /not a security sandbox/.test(item)));
  assert.ok(report.limitations.some((item) => /already-running local application/.test(item)));
  assert.equal(
    report.limitations.some((item) => /No project tests, servers, commands, or browsers/.test(item)),
    false,
  );
  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /## Browser verification evidence/);
  assert.match(markdown, /Passed checks: 1/);
  assert.match(markdown, /Assertions passed: 6/);
  assert.match(markdown, /Screenshots: 1/);
  assert.match(markdown, new RegExp(`artifact-0001\\.png`));
  assert.match(markdown, new RegExp(artifactItem.contentHash));
  assert.match(markdown, /expect-visible \[pass\]/);
  assert.match(markdown, /Sign in · Lumen Demo/);

  const shown = execute(["verify", "show", runId], cwd);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Browser verification evidence:/);
  assert.match(shown.stdout, /Page title: Sign in · Lumen Demo/);
  assert.match(shown.stdout, /URL: http:\/\/127\.0\.0\.1:4173\//);
  assert.match(shown.stdout, /Screenshots: 1/);
  assert.match(shown.stdout, new RegExp(`SHA-256 ${artifactItem.contentHash}`));

  const allText = await collectRunTexts(cwd, runId);
  assert.equal(allText.includes("Synthetic-Pin-999"), false);
  assert.equal(allText.includes("Synthetic-Pass-123!"), false);
  assert.equal(allText.includes('"cookies"'), false);
  assert.equal(allText.includes('"localStorage"'), false);
  assert.equal(allText.includes('"sessionStorage"'), false);

  const trackedFiles = [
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
  const before = Object.fromEntries(
    await Promise.all(trackedFiles.map(async (path) => [path, await readFile(path)])),
  );
  await assert.rejects(
    () =>
      executeVerificationRun({
        cwd,
        runId,
        authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
        browserSessionFactory: fakeFactory({}),
      }),
    (error) => error?.code === "RUN_ALREADY_COMPLETED",
  );
  for (const path of trackedFiles) {
    assert.deepEqual(await readFile(path), before[path], path);
  }

  await writeFile(join(evidenceDir(cwd, runId), artifactItem.file), Buffer.concat([artifactBytes, Buffer.from("x")]));
  const tampered = await verifyEvidenceIntegrity(cwd, runId);
  assert.equal(tampered.valid, false);
  assert.match(tampered.errors.join(" "), /hash does not match/);
});

test("failed assertions, ambiguous selectors, timeouts, and scope questions map through the verdict engine", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-PASS", "Passing browser check.", ["The sign-in button is visible."]),
      makeRequirement("REQ-FAIL", "Failing browser check.", ["The status message says Welcome back."]),
      makeRequirement("REQ-REVIEW", "Ambiguous browser check.", ["The sign-in button is visible without ambiguity."]),
      makeRequirement("REQ-TIMEOUT", "Timed out browser check.", ["The sign-in button can be clicked."]),
      makeRequirement("REQ-NOT-TESTED", "Denied browser check.", ["The heading is visible."]),
    ],
  });
  const recipes = {
    "REQ-PASS": simpleRecipe("/pass"),
    "REQ-FAIL": {
      steps: [
        { action: "goto", path: "/fail" },
        { action: "expect-text", locator: { role: "status" }, text: "Welcome back." },
      ],
    },
    "REQ-REVIEW": {
      steps: [
        { action: "goto", path: "/review" },
        { action: "expect-visible", locator: { role: "button", name: "Sign in" } },
      ],
    },
    "REQ-TIMEOUT": {
      steps: [
        { action: "goto", path: "/timeout" },
        { action: "click", locator: { role: "button", name: "Sign in" } },
        { action: "expect-visible", locator: { role: "status" } },
      ],
    },
    "REQ-NOT-TESTED": simpleRecipe("/denied"),
  };
  const runId = await planWithBrowser(
    cwd,
    Object.entries(recipes).map(([requirementId, recipe]) => ({ requirementId, recipe })),
  );
  const timeoutError = new Error("locator.click: Timeout 30000ms exceeded.");
  timeoutError.name = "TimeoutError";
  const factory = fakeFactory((index) => {
    if (index === 0) return {};
    if (index === 1) {
      return { expectText: () => ({ passed: false, observed: "Wrong message" }) };
    }
    if (index === 2) {
      return {
        expectVisible: () => {
          throw new Error("strict mode violation: getByRole resolved to 2 elements");
        },
      };
    }
    if (index === 3) return { clickError: timeoutError };
    return {};
  });
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeBrowser: async (request) =>
      request.requirementId === "REQ-NOT-TESTED"
        ? { granted: false, mode: "callback" }
        : { granted: true, mode: "callback" },
    browserSessionFactory: factory,
  });
  assert.equal(factory.sessions.length, 4);
  assert.equal(result.verdicts.overallResult, VERDICTS.FAIL);
  assert.deepEqual(result.verdicts.summary, {
    total: 5,
    pass: 1,
    fail: 1,
    needsReview: 2,
    notTested: 1,
  });
  const verdictById = Object.fromEntries(
    result.verdicts.verdicts.map((entry) => [entry.requirementId, entry]),
  );
  assert.equal(verdictById["REQ-PASS"].verdict, VERDICTS.PASS);
  assert.equal(verdictById["REQ-FAIL"].verdict, VERDICTS.FAIL);
  assert.equal(verdictById["REQ-REVIEW"].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdictById["REQ-TIMEOUT"].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdictById["REQ-NOT-TESTED"].verdict, VERDICTS.NOT_TESTED);
  assert.match(verdictById["REQ-FAIL"].explanation, /Direct evidence contradicts/);
  assert.match(verdictById["REQ-FAIL"].criteria[0].summary, /Browser assertion failed/);
  assert.match(verdictById["REQ-REVIEW"].criteria[0].summary, /ambiguous/i);
  assert.match(verdictById["REQ-TIMEOUT"].criteria[0].summary, /timed out/i);
  assert.match(verdictById["REQ-NOT-TESTED"].criteria[0].summary, /permission was denied/);

  const evidence = await readBrowserEvidence(cwd, runId);
  const byRequirement = Object.fromEntries(
    evidence.entries.map(({ payload }) => [payload.data.requirementId, payload]),
  );
  assert.equal(byRequirement["REQ-PASS"].data.result, "all-assertions-passed");
  assert.equal(byRequirement["REQ-FAIL"].data.result, "assertion-failed");
  assert.equal(byRequirement["REQ-FAIL"].data.assertions[0].outcome, "fail");
  assert.equal(byRequirement["REQ-FAIL"].data.assertions[0].expected, "Welcome back.");
  assert.equal(byRequirement["REQ-FAIL"].data.assertions[0].observed, "Wrong message");
  assert.equal(byRequirement["REQ-FAIL"].data.artifacts.screenshots.length, 2);
  assert.equal(
    byRequirement["REQ-FAIL"].data.artifacts.screenshots.some(
      (screenshot) => screenshot.label === "after-failed-assertion",
    ),
    true,
  );
  assert.equal(byRequirement["REQ-REVIEW"].data.result, "ambiguous-selector");
  assert.equal(byRequirement["REQ-REVIEW"].data.assertions[0].outcome, "error");
  assert.match(byRequirement["REQ-REVIEW"].data.error.message, /ambiguous/i);
  assert.equal(byRequirement["REQ-TIMEOUT"].data.result, "timeout");
  assert.equal(byRequirement["REQ-TIMEOUT"].data.assertions.length, 0);
  assert.equal(byRequirement["REQ-NOT-TESTED"].data.result, "permission-denied");
  assert.equal(byRequirement["REQ-NOT-TESTED"].data.permission.granted, false);
  assert.equal(byRequirement["REQ-NOT-TESTED"].data.execution.executed, false);

  const report = await readJsonFile(reportJsonPath(cwd, runId));
  assert.equal(report.browser.checks.length, 5);
  assert.equal(report.browser.summary.passedChecks, 1);
  assert.equal(report.browser.summary.failedChecks, 1);
  assert.equal(report.browser.summary.blockedChecks, 1);
  assert.equal(report.browser.summary.permissionDeniedChecks, 1);
  assert.equal(report.browser.summary.failedAssertions, 1);
  assert.equal(report.browser.summary.errorAssertions, 1);
  assert.equal(report.browser.summary.screenshots, 7);
  assert.equal((await verifyEvidenceIntegrity(cwd, runId)).valid, true);

  await t.test("material scope questions still prevent PASS while non-blocking ones do not", async (st) => {
    const scopeProject = await setupProject(st, {
      requirements: [
        makeRequirement(
          "REQ-SCOPE",
          "The login page offers password reset.",
          ["The password reset link is visible."],
          { ambiguity: "The password reset destination and behavior are not specified." },
        ),
        makeRequirement(
          "REQ-STYLE",
          "The login page shows a welcome heading.",
          ["The welcome heading is visible."],
          { missingInformation: "Exact styling details are not specified." },
        ),
      ],
    });
    const scopeRunId = await planWithBrowser(scopeProject.cwd, [
      {
        requirementId: "REQ-SCOPE",
        recipe: {
          steps: [
            { action: "goto", path: "/" },
            { action: "expect-visible", locator: { role: "link", name: "Forgot password?" } },
          ],
        },
      },
      {
        requirementId: "REQ-STYLE",
        recipe: {
          steps: [
            { action: "goto", path: "/" },
            { action: "expect-visible", locator: { role: "heading", name: "Welcome back." } },
          ],
        },
      },
    ]);
    const scopeResult = await executeVerificationRun({
      cwd: scopeProject.cwd,
      runId: scopeRunId,
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: fakeFactory({}),
    });
    assert.equal(scopeResult.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
    const scopeById = Object.fromEntries(
      scopeResult.verdicts.verdicts.map((entry) => [entry.requirementId, entry]),
    );
    assert.equal(scopeById["REQ-SCOPE"].verdict, VERDICTS.NEEDS_REVIEW);
    assert.equal(scopeById["REQ-SCOPE"].criteria[0].outcome, "pass");
    assert.equal(scopeById["REQ-SCOPE"].scope.allCriteriaVerified, true);
    assert.equal(scopeById["REQ-SCOPE"].scope.unresolvedScopeQuestions.length, 1);
    assert.match(scopeById["REQ-SCOPE"].explanation, /All acceptance criteria have direct passing evidence/);
    assert.match(scopeById["REQ-SCOPE"].explanation, /material scope questions are unresolved/);
    assert.equal(scopeById["REQ-STYLE"].verdict, VERDICTS.PASS);
    assert.equal(scopeById["REQ-STYLE"].scope.nonBlockingInformation.length, 1);
    assert.match(scopeById["REQ-STYLE"].explanation, /Direct browser evidence satisfies/);
    assert.match(scopeById["REQ-STYLE"].explanation, /Non-blocking missing information/);
  });
});

test("browser errors, failed requests, blocked actions, and screenshot failures give NEEDS REVIEW", async (t) => {
  const passwords = ["Synthetic-Pass-123!", "Synthetic-Pin-999"];
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-EVENTS", "The login page handles events.", [
        "The status region is visible.",
      ]),
    ],
  });
  const recipe = {
    steps: [
      { action: "goto", path: "/" },
      { action: "fill", locator: { label: "PIN" }, value: passwords[1] },
      { action: "fill", locator: { label: "Password" }, value: passwords[0], sensitive: true },
      { action: "expect-visible", locator: { role: "status" } },
      {
        action: "expect-value",
        locator: { label: "Password" },
        value: passwords[0],
      },
    ],
  };
  const runId = await planWithBrowser(cwd, [{ requirementId: "REQ-EVENTS", recipe }]);
  const result = await executeVerificationRun({
    cwd,
    runId,
    authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
    browserSessionFactory: fakeFactory({
      pageText: `Welcome ${passwords[0]} and ${passwords[1]}`,
      sensitive: (locator) => locator?.label === "PIN",
      consoleErrors: [{ text: `Console failure ${passwords[0]}` }],
      pageErrors: [{ name: "TypeError", message: `Crashed with ${passwords[0]}` }],
      failedRequests: [
        {
          url: `http://127.0.0.1:4173/api?token=${passwords[0]}`,
          method: "POST",
          resourceType: "fetch",
          failure: "net::ERR_FAILED",
        },
      ],
      httpErrors: [{ url: "http://127.0.0.1:4173/api", status: 500, method: "GET" }],
      blockedRequests: [
        {
          url: `https://example.com/track?token=${passwords[0]}`,
          method: "GET",
          resourceType: "image",
          isNavigation: false,
          reason: "external-origin",
        },
      ],
      policyViolations: [{ type: "popup-or-new-tab", url: "http://127.0.0.1:4173/popup" }],
    }),
  });
  assert.equal(result.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.verdicts.verdicts[0].verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(result.verdicts.verdicts[0].criteria[0].outcome, "inconclusive");
  const evidence = await readBrowserEvidence(cwd, runId);
  const data = evidence.entries[0].payload.data;
  assert.equal(data.result, "unexpected-browser-events");
  assert.equal(data.assertions.every((assertion) => assertion.outcome === "pass"), true);
  assert.equal(data.consoleErrors.length, 1);
  assert.match(data.consoleErrors[0].text, /\[REDACTED\]/);
  assert.equal(data.consoleErrors[0].text.includes(passwords[0]), false);
  assert.match(data.pageErrors[0].message, /\[REDACTED\]/);
  assert.equal(data.failedRequests[0].url.includes(passwords[0]), false);
  assert.match(data.failedRequests[0].url, /\[REDACTED\]/);
  assert.equal(data.blockedRequests[0].url.includes(passwords[0]), false);
  assert.equal(data.pageText.snippet.includes(passwords[0]), false);
  assert.equal(data.pageText.snippet.includes(passwords[1]), false);
  assert.match(data.pageText.snippet, /\[REDACTED\]/);
  assert.equal(data.httpErrors[0].status, 500);
  assert.equal(data.policyViolations[0].type, "popup-or-new-tab");
  assert.equal(data.recipe.steps[1].value, "[REDACTED]");
  assert.equal(data.recipe.steps[2].value, "[REDACTED]");
  assert.equal(data.recipe.steps[4].value, "[REDACTED]");

  const markdown = await readFile(reportMarkdownPath(cwd, runId), "utf8");
  assert.match(markdown, /Console errors: 1/);
  assert.match(markdown, /Failed network requests: 1/);
  assert.match(markdown, /HTTP error responses: 1/);
  assert.match(markdown, /Blocked requests: 1/);
  assert.match(markdown, /Blocked browser actions: 1/);
  assert.match(markdown, /\[REDACTED\]/);
  const allText = await collectRunTexts(cwd, runId);
  for (const password of passwords) {
    assert.equal(allText.includes(password), false, `Secret leaked: ${password}`);
  }

  await t.test("screenshot failure gives NEEDS REVIEW and never PASS", async (st) => {
    const screenshotProject = await setupProject(st, {
      requirements: [
        makeRequirement("REQ-SHOT", "The sign-in page loads.", ["The heading is visible."]),
      ],
    });
    const screenshotRunId = await planWithBrowser(screenshotProject.cwd, [
      { requirementId: "REQ-SHOT", recipe: simpleRecipe("/") },
    ]);
    const screenshotResult = await executeVerificationRun({
      cwd: screenshotProject.cwd,
      runId: screenshotRunId,
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: fakeFactory({ screenshotError: true }),
    });
    assert.equal(screenshotResult.verdicts.overallResult, VERDICTS.NEEDS_REVIEW);
    const screenshotEvidence = await readBrowserEvidence(screenshotProject.cwd, screenshotRunId);
    const screenshotData = screenshotEvidence.entries[0].payload.data;
    assert.equal(screenshotData.result, "incomplete-evidence");
    assert.equal(screenshotData.screenshotErrors.length, 1);
    assert.equal(screenshotData.artifacts.screenshots.length, 0);
    assert.match(screenshotResult.verdicts.verdicts[0].explanation, /needs human review/);
  });
});

test("missing Playwright, missing Chromium, and total execution limit are handled safely", async (t) => {
  const { cwd } = await setupProject(t, {
    requirements: [
      makeRequirement("REQ-BROWSER", "The login page loads.", ["The heading is visible."]),
    ],
  });
  const firstRunId = await planWithBrowser(cwd, [
    { requirementId: "REQ-BROWSER", recipe: simpleRecipe("/") },
  ]);
  const missingPlaywright = await executeVerificationRun({
    cwd,
    runId: firstRunId,
    authorizeBrowser: async () => ({ granted: true, mode: "flag" }),
    loadPlaywright: async () => {
      const error = new Error("Cannot find package 'playwright'");
      error.code = "ERR_MODULE_NOT_FOUND";
      throw error;
    },
    browserSessionFactory: null,
  });
  assert.equal(missingPlaywright.verdicts.overallResult, VERDICTS.NOT_TESTED);
  const firstEvidence = await readBrowserEvidence(cwd, firstRunId);
  const firstData = firstEvidence.entries[0].payload.data;
  assert.equal(firstData.result, "playwright-unavailable");
  assert.equal(firstData.permission.granted, true);
  assert.equal(firstData.permission.mode, "flag");
  assert.equal(firstData.execution.executed, false);
  assert.equal(firstData.setupInstructions.some((line) => /npm install --save-dev playwright/.test(line)), true);
  assert.equal(firstData.setupInstructions.some((line) => /npx playwright install chromium/.test(line)), true);
  const firstReport = await readJsonFile(reportJsonPath(cwd, firstRunId));
  assert.match(firstReport.browser.checks[0].summary, /Playwright is not available/);
  const firstMarkdown = await readFile(reportMarkdownPath(cwd, firstRunId), "utf8");
  assert.match(firstMarkdown, /npm install --save-dev playwright/);
  assert.match(firstMarkdown, /npx playwright install chromium/);

  const secondRunId = await planWithBrowser(cwd, [
    { requirementId: "REQ-BROWSER", recipe: simpleRecipe("/") },
  ]);
  const missingChromium = await executeVerificationRun({
    cwd,
    runId: secondRunId,
    authorizeBrowser: async () => ({ granted: true, mode: "flag" }),
    loadPlaywright: async () => ({
      chromium: {
        launch: async () => {
          throw new Error("browserType.launch: Executable doesn't exist at chromium-123");
        },
      },
    }),
  });
  assert.equal(missingChromium.verdicts.overallResult, VERDICTS.NOT_TESTED);
  const secondEvidence = await readBrowserEvidence(cwd, secondRunId);
  const secondData = secondEvidence.entries[0].payload.data;
  assert.equal(secondData.result, "browser-unavailable");
  assert.equal(secondData.setupInstructions.some((line) => /npx playwright install chromium/.test(line)), true);

  await t.test("the total execution limit stops a check as NEEDS REVIEW", async () => {
    const delayedSession = createFakeSession({});
    delayedSession.goto = async () => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
      return { url: "http://127.0.0.1:4173/" };
    };
    const result = await browserMethod.execute({
      requirement: { id: "REQ-DIRECT", description: "Direct browser test." },
      criterionIndex: 0,
      criterionText: "The heading is visible.",
      planCriterion: { index: 0 },
      check: { id: "CHK-001", method: VERIFICATION_METHODS.BROWSER, type: "browser", recipe: simpleRecipe("/") },
      plan: {
        browser: {
          engine: "playwright",
          browser: "chromium",
          server: { mode: "existing" },
          baseUrl: "http://127.0.0.1:4173",
          timeoutMs: 1000,
        },
      },
      authorizeBrowser: async () => ({ granted: true, mode: "callback" }),
      browserSessionFactory: async () => delayedSession,
      maxTotalMs: 10,
    });
    assert.equal(result.outcome, "inconclusive");
    assert.equal(result.data.result, "total-timeout");
    assert.equal(result.data.execution.totalTimeoutExceeded, true);
    assert.equal(result.data.steps[1].status, "skipped");
  });
});

test("Playwright adapter blocks external requests and unsafe browser actions, disables service workers, and masks password fields", async () => {
  const { playwright, instances } = createFakePlaywright();
  const session = await createPlaywrightSession({
    playwright,
    baseUrl: "http://127.0.0.1:4173",
    timeoutMs: 1000,
  });
  assert.equal(instances.launchOptions.headless, true);
  assert.equal(instances.contexts.length, 1);
  const context = instances.contexts[0];
  assert.deepEqual(context.options, { serviceWorkers: "block", acceptDownloads: false });
  assert.equal(context.routeCalls[0], "**/*");
  const handler = context.routeHandler;
  assert.equal(typeof handler, "function");

  const localRoute = createFakeRoute({ url: "http://127.0.0.1:4173/styles.css", resourceType: "stylesheet" });
  await handler(localRoute);
  assert.equal(localRoute.continued, true);
  assert.equal(localRoute.aborted, null);

  const externalRoute = createFakeRoute({ url: "https://example.com/track.js", resourceType: "script" });
  await handler(externalRoute);
  assert.equal(externalRoute.aborted, "blockedbyclient");
  assert.equal(externalRoute.continued, false);

  const fileRoute = createFakeRoute({ url: "file:///C:/secret.txt" });
  await handler(fileRoute);
  assert.equal(fileRoute.aborted, "blockedbyclient");

  const credentialsRoute = createFakeRoute({ url: "http://user:pass@127.0.0.1:4173/" });
  await handler(credentialsRoute);
  assert.equal(credentialsRoute.aborted, "blockedbyclient");

  const dataResource = createFakeRoute({ url: "data:image/svg+xml,abc", resourceType: "image" });
  await handler(dataResource);
  assert.equal(dataResource.continued, true);

  const dataNavigation = createFakeRoute({ url: "data:text/html,hi", resourceType: "document", isNavigation: true });
  await handler(dataNavigation);
  assert.equal(dataNavigation.aborted, "blockedbyclient");

  const page = context.mainPage;
  page.emit("console", { type: () => "error", text: () => "console boom" });
  page.emit("pageerror", new Error("page boom"));
  const blockedRequest = createFakeRoute({ url: "https://example.com/track.js" });
  await handler(blockedRequest);
  page.emit("requestfailed", blockedRequest.request());
  page.emit("requestfailed", {
    url: () => "http://127.0.0.1:4173/api",
    method: () => "POST",
    resourceType: () => "fetch",
    failure: () => ({ errorText: "net::ERR_FAILED" }),
  });
  page.emit("response", {
    status: () => 500,
    url: () => "http://127.0.0.1:4173/api",
    request: () => ({ method: () => "GET" }),
  });
  let downloadCancelled = false;
  page.emit("download", {
    url: () => "http://127.0.0.1:4173/file.csv",
    suggestedFilename: () => "file.csv",
    cancel: async () => {
      downloadCancelled = true;
    },
  });
  let chooserHandled = false;
  page.emit("filechooser", {
    setFiles: async () => {
      chooserHandled = true;
    },
  });
  const popup = new EventEmitter();
  popup.url = () => "http://127.0.0.1:4173/popup";
  let popupClosed = false;
  popup.close = async () => {
    popupClosed = true;
  };
  context.emit("page", popup);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 0));

  assert.equal(page.state.title, await page.title());
  const snapshot = await session.snapshot();
  assert.equal(snapshot.title, "Demo");
  assert.equal(snapshot.pageText, "Body text");
  assert.equal(snapshot.consoleErrors[0].text, "console boom");
  assert.equal(snapshot.pageErrors[0].message, "page boom");
  assert.equal(snapshot.failedRequests.length, 1);
  assert.equal(snapshot.failedRequests[0].url, "http://127.0.0.1:4173/api");
  assert.equal(snapshot.httpErrors[0].status, 500);
  assert.ok(
    snapshot.blockedRequests.some(
      (entry) => entry.url === "https://example.com/track.js" && entry.reason === "external-origin",
    ),
  );
  assert.ok(snapshot.blockedRequests.some((entry) => entry.reason === "file-url"));
  assert.ok(snapshot.blockedRequests.some((entry) => entry.reason === "credentials-in-url"));
  assert.ok(snapshot.blockedRequests.some((entry) => entry.reason === "disallowed-navigation-scheme"));
  assert.ok(snapshot.policyViolations.some((entry) => entry.type === "download"));
  assert.ok(snapshot.policyViolations.some((entry) => entry.type === "upload-file-chooser"));
  assert.ok(snapshot.policyViolations.some((entry) => entry.type === "popup-or-new-tab"));
  assert.equal(downloadCancelled, true);
  assert.equal(chooserHandled, true);
  assert.equal(popupClosed, true);

  const screenshot = await session.screenshot();
  assert.equal(screenshot.toString("utf8"), "fake-png-bytes");
  assert.equal(page.screenshotOptions.type, "png");
  assert.equal(page.screenshotOptions.fullPage, false);
  assert.equal(page.screenshotOptions.mask.length, 1);
  assert.equal(
    page.calls.some(
      (call) => call.method === "locator" && call.selector === 'input[type="password"]',
    ),
    true,
  );

  page.forcedType = "password";
  const fillResult = await session.fill({ label: "PIN" }, "Synthetic-Pin-999");
  assert.equal(fillResult.sensitive, true);
  const gotoResult = await session.goto("/");
  assert.equal(gotoResult.url, "http://127.0.0.1:4173/");
  assert.equal(page.state.url, "http://127.0.0.1:4173/");

  await session.close();
  assert.equal(context.closed, true);
  assert.equal(instances.browserClosed, true);

  const { playwright: freshPlaywright, instances: freshInstances } = createFakePlaywright();
  const firstSession = await createPlaywrightSession({
    playwright: freshPlaywright,
    baseUrl: "http://127.0.0.1:4173",
  });
  const secondSession = await createPlaywrightSession({
    playwright: freshPlaywright,
    baseUrl: "http://127.0.0.1:4173",
  });
  assert.equal(freshInstances.contexts.length, 2);
  assert.notEqual(freshInstances.contexts[0], freshInstances.contexts[1]);
  await firstSession.close();
  await secondSession.close();

  await assert.rejects(
    () => createPlaywrightSession({ playwright: {}, baseUrl: "http://127.0.0.1:4173" }),
    (error) => error.code === "PLAYWRIGHT_UNAVAILABLE",
  );
  const { playwright: launchFailPlaywright } = createFakePlaywright({
    launchError: new Error("Executable doesn't exist"),
  });
  await assert.rejects(
    () => createPlaywrightSession({ playwright: launchFailPlaywright, baseUrl: "http://127.0.0.1:4173" }),
    (error) => error.code === "BROWSER_UNAVAILABLE",
  );
  await assert.rejects(
    () => createPlaywrightSession({ playwright, baseUrl: "http://example.com" }),
    (error) => error.code === "INVALID_BASE_URL",
  );
});

test("CLI parser and permission prompter support --allow-browser for individual checks", async () => {
  const parsed = parseRunArgs([
    "run-test",
    "--allow-test",
    "CHK-001",
    "--allow-browser",
    "CHK-002",
    "--allow-browser",
    "CHK-003",
  ]);
  assert.equal(parsed.error, undefined);
  assert.deepEqual([...parsed.allowedTestCheckIds], ["CHK-001"]);
  assert.deepEqual([...parsed.allowedBrowserCheckIds].sort(), ["CHK-002", "CHK-003"]);
  assert.match(parseRunArgs(["run-test", "--allow-browser"]).error, /Usage: agent-qa verify run/);
  assert.match(parseRunArgs(["run-test", "--bogus"]).error, /Usage: agent-qa verify run/);

  let outputText = "";
  const prompter = createPermissionPrompter({
    input: undefined,
    output: {
      write(chunk) {
        outputText += chunk;
      },
    },
    cwd: process.cwd(),
    allowedTestCheckIds: new Set(),
    allowedBrowserCheckIds: new Set(["CHK-002"]),
  });
  const decision = await prompter.authorizeBrowser({
    checkId: "CHK-002",
    requirementId: "REQ-1",
    criterionIndex: 0,
  });
  assert.deepEqual(decision, { granted: true, mode: "flag" });
  assert.equal(outputText, "");
  prompter.close();
});

test("Playwright is loaded from the target project folder when it is installed there", async (t) => {
  const cwd = await tempDir(t, "agent-qa-browser-project-");
  await writeProjectFile(
    cwd,
    "package.json",
    JSON.stringify({ name: "fixture-project", version: "1.0.0", main: "index.js" }),
  );
  await writeProjectFile(
    cwd,
    "node_modules/playwright/package.json",
    JSON.stringify({ name: "playwright", version: "0.0.0", main: "index.js" }),
  );
  await writeProjectFile(
    cwd,
    "node_modules/playwright/index.js",
    "module.exports = { chromium: { fixture: true } };\n",
  );
  const loaded = await loadPlaywright({ cwd });
  assert.equal(loaded.chromium.fixture, true);
});
