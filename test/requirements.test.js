import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RequirementsError } from "../src/requirements/errors.js";
import { generateRequirementSet } from "../src/requirements/extract.js";
import { getProvider, listProviders, registerProvider } from "../src/requirements/providers/index.js";
import {
  getLatestApprovedRequirementSet,
  readRequirementSet,
  requirementsDirectory,
} from "../src/requirements/store.js";
import { validateRawExtraction, validateRequirementSet } from "../src/requirements/validate.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const taskId = "task-11111111-1111-4111-8111-111111111111";
const TEST_GEMINI_KEY = "test-gemini-key-not-real-12345";

function envWithoutGeminiKey(extra = {}) {
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  return { ...env, ...extra };
}

function executeSync(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", ...options });
}

function executeAsync(args, cwd, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, ...options });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

async function tempProject(t) {
  const dir = await mkdtemp(join(os.tmpdir(), "agent-qa-requirements-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeProjectConfig(cwd, { requirementsExtraction, extra = {} } = {}) {
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  const config = {
    schemaVersion: 1,
    project: { name: "Sample App", root: cwd, setup: { scripts: { dev: "vite" } } },
    codingAgent: { name: "Claude Code", source: "user" },
    developmentServer: { command: "npm run dev", source: "detected" },
    ...extra,
  };
  if (requirementsExtraction !== undefined) config.requirementsExtraction = requirementsExtraction;
  await writeFile(join(cwd, ".agent-qa", "config.json"), `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

function makeTask({
  id = taskId,
  originalText = "Build a login page with email and password. Make the website fast. Use a blue button.",
  followUps = [
    {
      id: "prompt-green",
      text: "Use a green button instead of a blue button.",
      timestamp: "2026-12-21T10:03:00.000Z",
      promptId: "agent-prompt-2",
    },
    {
      id: "prompt-csv",
      text: "Add CSV export.",
      timestamp: "2026-12-21T10:02:00.000Z",
      promptId: "agent-prompt-1",
    },
  ],
} = {}) {
  return {
    schemaVersion: 1,
    id,
    project: { name: "Sample App", directory: "/tmp/sample-app" },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "session-123",
    status: "waiting",
    source: "automatic",
    createdAt: "2026-12-21T10:00:00.000Z",
    updatedAt: "2026-12-21T10:03:00.000Z",
    originalPrompt: {
      id: "prompt-original",
      text: originalText,
      timestamp: "2026-12-21T10:00:00.000Z",
      promptId: "agent-prompt-original",
      turnId: null,
      dedupeKey: null,
    },
    followUps: followUps.map((item) => ({
      id: item.id,
      text: item.text,
      timestamp: item.timestamp,
      promptId: item.promptId ?? null,
      turnId: null,
      dedupeKey: null,
    })),
    dedupeKeys: [],
    events: [],
  };
}

async function writeTask(cwd, task = makeTask()) {
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  const stored = {
    ...task,
    project: { ...task.project, directory: resolve(cwd) },
  };
  const path = join(cwd, ".agent-qa", "tasks", `${task.id}.json`);
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`);
  return { task: stored, path, text: await readFile(path, "utf8") };
}

function makeRawExtraction() {
  return {
    requirements: [
      {
        id: "REQ-001",
        description: "The login page accepts an email address and a password.",
        source: {
          type: "original-prompt",
          followUpIndex: 0,
          quote: "login page with email and password",
        },
        classification: "explicit",
        acceptanceCriteria: [
          "An email field is visible on the login page.",
          "A password field is visible on the login page.",
        ],
        verificationApproach: "Open the login page and check both fields.",
        priority: "high",
        assumptions: [],
        ambiguity: "",
        missingInformation: "",
      },
      {
        id: "REQ-002",
        description: "The login page rejects an empty password.",
        source: {
          type: "original-prompt",
          followUpIndex: 0,
          quote: "login page with email and password",
        },
        classification: "inferred",
        acceptanceCriteria: ["Submitting an empty password shows a validation message."],
        verificationApproach: "Submit the form with an empty password and check the message.",
        priority: "medium",
        assumptions: ["A login form with a password must not accept an empty password."],
        ambiguity: "",
        missingInformation: "",
      },
      {
        id: "REQ-003",
        description: "The application exports login data as a CSV file.",
        source: { type: "follow-up", followUpIndex: 1, quote: "Add CSV export" },
        classification: "explicit",
        acceptanceCriteria: ["The export action downloads a valid CSV file."],
        verificationApproach: "Use the export action and inspect the downloaded file.",
        priority: "high",
        assumptions: [],
        ambiguity: "",
        missingInformation: "The prompt does not list the CSV columns.",
      },
      {
        id: "REQ-004",
        description: "The primary button is green.",
        source: { type: "follow-up", followUpIndex: 2, quote: "Use a green button" },
        classification: "explicit",
        acceptanceCriteria: ["The primary button uses a green color."],
        verificationApproach: "Open the page and inspect the button color.",
        priority: "medium",
        assumptions: [],
        ambiguity: "",
        missingInformation: "",
      },
    ],
    ambiguities: [
      {
        id: "AMB-001",
        description: "The prompt asks for the website to be fast but gives no loading target.",
        source: { type: "original-prompt", followUpIndex: 0, quote: "Make the website fast" },
        relatedRequirementIds: ["REQ-001"],
        question: "What loading time counts as fast?",
      },
    ],
    unresolvedQuestions: [
      {
        id: "Q-001",
        question: "Which columns should the CSV export include?",
        source: { type: "follow-up", followUpIndex: 1, quote: "Add CSV export" },
        relatedRequirementIds: ["REQ-003"],
      },
    ],
    conflicts: [
      {
        id: "CONFLICT-001",
        description: "The original prompt asks for a blue button. Follow-up 2 asks for a green button.",
        originalSource: { type: "original-prompt", followUpIndex: 0, quote: "Use a blue button" },
        followUpSource: { type: "follow-up", followUpIndex: 2, quote: "Use a green button" },
        relatedRequirementIds: ["REQ-004"],
        question: "Should the primary button be blue or green?",
      },
    ],
  };
}

function createMockProvider(response, { calls = [], checkCalls = [] } = {}) {
  return {
    id: "mock",
    name: "Mock AI",
    requiresApiKey: false,
    async check(options) {
      checkCalls.push(options);
      return { available: true, models: ["mock-model"] };
    },
    async generate(options) {
      calls.push(options);
      if (typeof response === "function") return response(options);
      return {
        text: typeof response === "string" ? response : JSON.stringify(response),
        model: options.model,
      };
    },
  };
}

async function listRequirementFiles(cwd) {
  let files;
  try {
    files = await readdir(requirementsDirectory(cwd));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return files.filter((file) => file.endsWith(".json")).sort();
}

async function readSavedSet(cwd, id = taskId, version = 1) {
  const text = await readFile(
    join(requirementsDirectory(cwd), `${id}.v${version}.json`),
    "utf8",
  );
  return { text, set: JSON.parse(text) };
}

async function startMockOllama(t, { models = ["mock-model:latest"], chatHandler } = {}) {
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
        res.end(
          JSON.stringify({ models: models.map((name) => ({ name, model: name })) }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat") {
        const result = chatHandler
          ? chatHandler(body)
          : {
              status: 200,
              body: {
                model: body.model,
                message: { role: "assistant", content: JSON.stringify(makeRawExtraction()) },
                done: true,
              },
            };
        res.writeHead(result.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const endpoint = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });
  return { endpoint, requests };
}

function makeInteractionResponse(
  text = JSON.stringify(makeRawExtraction()),
  model = "gemini-3.5-flash-lite",
) {
  return {
    id: "interaction-test-1",
    object: "interaction",
    model,
    status: "completed",
    steps: [
      {
        type: "thought",
        signature: "test-thought-signature",
        summary: [{ type: "text", text: "Internal thought that must not be used." }],
      },
      {
        type: "model_output",
        content: [{ type: "text", text }],
      },
    ],
  };
}

async function startMockGemini(
  t,
  { model = "gemini-3.5-flash-lite", modelHandler, interactionHandler } = {},
) {
  const requests = [];
  let currentModelHandler = modelHandler;
  let currentInteractionHandler = interactionHandler;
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
      requests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body,
      });

      let result;
      if (req.method === "GET" && req.url === `/v1beta/models/${model}`) {
        result = currentModelHandler
          ? currentModelHandler(req)
          : {
              status: 200,
              body: { name: `models/${model}`, displayName: "Gemini Test Model" },
            };
      } else if (req.method === "POST" && req.url === "/v1beta/interactions") {
        result = currentInteractionHandler
          ? currentInteractionHandler(body, req)
          : { status: 200, body: makeInteractionResponse() };
      } else {
        result = {
          status: 404,
          body: { error: { code: "not_found", message: "not found" } },
        };
      }
      res.writeHead(result.status ?? 200, { "Content-Type": "application/json" });
      res.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const endpoint = `http://127.0.0.1:${address.port}/v1beta`;
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });
  return {
    endpoint,
    requests,
    setModelHandler(handler) {
      currentModelHandler = handler;
    },
    setInteractionHandler(handler) {
      currentInteractionHandler = handler;
    },
  };
}

test("mock provider extraction uses original prompt and chronological follow-ups, then saves a draft", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "mock", model: "mock-model" },
    extra: { customSetting: { keep: true } },
  });
  const { task, path: taskPath, text: originalTaskText } = await writeTask(cwd);

  const calls = [];
  const checkCalls = [];
  const provider = createMockProvider(makeRawExtraction(), { calls, checkCalls });
  const result = await generateRequirementSet({
    cwd,
    taskId,
    provider,
    now: () => new Date("2026-12-21T11:00:00.000Z"),
  });

  assert.equal(checkCalls.length, 1);
  assert.equal(checkCalls[0].model, "mock-model");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.model, "mock-model");
  assert.equal(call.schema.type, "object");
  assert.equal(call.messages.length, 2);
  assert.equal(call.messages[0].role, "system");
  assert.equal(call.messages[1].role, "user");

  const systemPrompt = call.messages[0].content;
  assert.match(systemPrompt, /Never invent requirements/);
  assert.match(systemPrompt, /explicit/);
  assert.match(systemPrompt, /inferred/);
  assert.match(systemPrompt, /assumptions/);
  assert.match(systemPrompt, /make the website fast/);
  assert.match(systemPrompt, /Do not invent a loading-time number/);
  assert.match(systemPrompt, /conflicting instructions/);
  assert.match(systemPrompt, /implementation suggestions/);
  assert.match(systemPrompt, /atomic/);

  const userPrompt = call.messages[1].content;
  assert.match(userPrompt, /Task ID: task-11111111/);
  assert.match(userPrompt, /Project: Sample App/);
  assert.match(userPrompt, /Build a login page with email and password\./);
  assert.ok(userPrompt.indexOf("Add CSV export.") < userPrompt.indexOf("Use a green button"));
  assert.match(userPrompt, /FOLLOW-UP 1 \([^)]*promptId: prompt-csv[^)]*\):\nAdd CSV export\./);
  assert.match(
    userPrompt,
    /FOLLOW-UP 2 \([^)]*promptId: prompt-green[^)]*\):\nUse a green button instead of a blue button\./,
  );

  assert.equal(result.set.version, 1);
  assert.equal(result.path, join(requirementsDirectory(cwd), `${taskId}.v1.json`));
  const { set } = await readSavedSet(cwd, taskId, 1);
  assert.equal(set.schemaVersion, 1);
  assert.equal(set.taskId, taskId);
  assert.equal(set.project.name, "Sample App");
  assert.equal(set.project.directory, resolve(cwd));
  assert.equal(set.extractedAt, "2026-12-21T11:00:00.000Z");
  assert.deepEqual(set.provider, { id: "mock", name: "Mock AI", model: "mock-model" });
  assert.equal(set.status, "draft");
  assert.equal(set.approvedAt, null);
  assert.equal(set.requirements.length, 4);

  const [firstName, second, csv, green] = set.requirements;
  assert.deepEqual(firstName.source, {
    type: "original-prompt",
    promptId: "prompt-original",
    followUpIndex: null,
    quote: "login page with email and password",
  });
  assert.equal(firstName.classification, "explicit");
  assert.equal(firstName.ambiguity, null);
  assert.equal(firstName.missingInformation, null);
  assert.deepEqual(firstName.assumptions, []);
  assert.equal(firstName.priority, "high");
  assert.ok(firstName.acceptanceCriteria.length >= 1);
  assert.ok(firstName.verificationApproach.length > 0);

  assert.equal(second.classification, "inferred");
  assert.ok(second.assumptions.length >= 1);
  assert.deepEqual(csv.source, {
    type: "follow-up",
    promptId: "prompt-csv",
    followUpIndex: 1,
    quote: "Add CSV export",
  });
  assert.equal(csv.missingInformation, "The prompt does not list the CSV columns.");
  assert.deepEqual(green.source, {
    type: "follow-up",
    promptId: "prompt-green",
    followUpIndex: 2,
    quote: "Use a green button",
  });

  assert.deepEqual(set.ambiguities[0].source, {
    type: "original-prompt",
    promptId: "prompt-original",
    followUpIndex: null,
    quote: "Make the website fast",
  });
  assert.deepEqual(set.ambiguities[0].relatedRequirementIds, ["REQ-001"]);
  assert.equal(set.ambiguities[0].question, "What loading time counts as fast?");
  assert.equal(set.unresolvedQuestions[0].source.promptId, "prompt-csv");
  assert.equal(set.unresolvedQuestions[0].source.followUpIndex, 1);
  assert.equal(set.conflicts[0].originalSource.promptId, "prompt-original");
  assert.equal(set.conflicts[0].originalSource.followUpIndex, null);
  assert.equal(set.conflicts[0].followUpSource.promptId, "prompt-green");
  assert.equal(set.conflicts[0].followUpSource.followUpIndex, 2);
  assert.equal(validateRequirementSet(set, { task }).valid, true);
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);
});

test("Ollama configure, generate, show, list, status, edit, validate, approve, and regenerate", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, { extra: { customSetting: { keep: true } } });
  const { task, path: taskPath, text: originalTaskText } = await writeTask(cwd);

  let generationCount = 0;
  const { endpoint, requests } = await startMockOllama(t, {
    models: ["mock-model:latest"],
    chatHandler: (body) => {
      generationCount += 1;
      const raw = makeRawExtraction();
      if (generationCount === 2) {
        raw.requirements[0].description =
          "The login page asks for an email address and a password.";
      }
      return {
        status: 200,
        body: {
          model: body.model,
          message: { role: "assistant", content: JSON.stringify(raw) },
          done: true,
        },
      };
    },
  });

  const configure = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "ollama",
      "--model",
      "mock-model",
      "--endpoint",
      endpoint,
    ],
    cwd,
  );
  assert.equal(configure.status, 0, configure.stderr);
  assert.match(configure.stdout, /Requirement extraction configured/);
  const configAfterConfigure = JSON.parse(
    await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"),
  );
  assert.deepEqual(configAfterConfigure.requirementsExtraction, {
    provider: "ollama",
    model: "mock-model",
    providers: { ollama: { endpoint } },
  });
  assert.deepEqual(configAfterConfigure.customSetting, { keep: true });
  assert.equal(/apiKey|api_key|secret|password/i.test(JSON.stringify(configAfterConfigure)), false);

  const generate = await executeAsync(["requirements", "generate", taskId], cwd);
  assert.equal(generate.status, 0, generate.stderr);
  assert.match(generate.stdout, new RegExp(`Generated requirement set v1 for task ${taskId}`));
  assert.match(generate.stdout, /Status: draft/);
  assert.match(generate.stdout, /Requirements: 4/);
  assert.match(generate.stdout, /Conflicts: 1/);
  assert.match(generate.stdout, /Provider: Ollama \(ollama\), model: mock-model/);
  assert.match(generate.stdout, /Saved: .*\.agent-qa/);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, "/api/tags");
  assert.equal(requests[1].method, "POST");
  assert.equal(requests[1].url, "/api/chat");
  const chatBody = requests[1].body;
  assert.equal(chatBody.model, "mock-model");
  assert.equal(chatBody.stream, false);
  assert.equal(chatBody.options.temperature, 0);
  assert.equal(chatBody.format.type, "object");
  assert.ok(chatBody.format.properties.requirements);
  assert.deepEqual(
    chatBody.messages.map((message) => message.role),
    ["system", "user"],
  );
  assert.match(chatBody.messages[1].content, /Add CSV export\./);
  assert.match(chatBody.messages[1].content, /Build a login page with email and password\./);

  const { set: v1Set, text: v1Text } = await readSavedSet(cwd, taskId, 1);
  assert.equal(v1Set.status, "draft");
  assert.equal(v1Set.provider.endpoint, endpoint);
  assert.equal(v1Set.provider.model, "mock-model");
  assert.equal(v1Set.provider.name, "Ollama");
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);

  const list = executeSync(["requirements", "list"], cwd);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /Requirement sets \(1\):/);
  assert.match(list.stdout, new RegExp(`${taskId} \\(version 1\\)`));
  assert.match(list.stdout, /Status: draft/);
  assert.match(list.stdout, /Requirements: 4/);

  const status = executeSync(["requirements", "status", taskId], cwd);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Requirement set: version 1/);
  assert.match(status.stdout, /Status: draft/);
  assert.match(status.stdout, /Latest approved version: none/);
  assert.match(status.stdout, /Ambiguities: 1/);
  assert.match(status.stdout, /Unresolved questions: 1/);
  assert.match(status.stdout, /Conflicts: 1/);

  const show = executeSync(["requirements", "show", taskId], cwd);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, new RegExp(`Requirement set: ${taskId} v1`));
  assert.match(show.stdout, /\[REQ-001\] The login page accepts an email address and a password\./);
  assert.match(show.stdout, /Priority: high/);
  assert.match(show.stdout, /Classification: explicit/);
  assert.match(show.stdout, /Verification approach: Open the login page and check both fields\./);
  assert.match(show.stdout, /Ambiguities \(1\):/);
  assert.match(show.stdout, /What loading time counts as fast\?/);
  assert.match(show.stdout, /Unresolved questions \(1\):/);
  assert.match(show.stdout, /Conflicts \(1\):/);
  assert.match(show.stdout, /Should the primary button be blue or green\?/);

  const validate = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(validate.status, 0, validate.stderr);
  assert.match(validate.stdout, new RegExp(`Requirement set for task ${taskId} \\(version 1\\) is valid`));

  const edited = {
    ...v1Set,
    requirements: v1Set.requirements.map((requirement, index) =>
      index === 0
        ? {
            ...requirement,
            description: "The login page accepts an email and a password field.",
            acceptanceCriteria: [
              ...requirement.acceptanceCriteria,
              "The login form can be submitted.",
            ],
          }
        : requirement,
    ),
  };
  const setPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
  await writeFile(setPath, `${JSON.stringify(edited, null, 2)}\n`);
  const validateEdited = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(validateEdited.status, 0, validateEdited.stderr);

  const approve = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /Approved requirement set v1/);
  assert.match(approve.stdout, /Approved at: \d{4}-\d{2}-\d{2}T/);
  const { set: approvedV1, text: approvedV1Text } = await readSavedSet(cwd, taskId, 1);
  assert.equal(approvedV1.status, "approved");
  assert.match(approvedV1.approvedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    approvedV1.requirements[0].description,
    "The login page accepts an email and a password field.",
  );
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);

  const approveAgain = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approveAgain.status, 0, approveAgain.stderr);
  assert.match(approveAgain.stdout, /already approved/);
  assert.equal((await readSavedSet(cwd, taskId, 1)).set.approvedAt, approvedV1.approvedAt);

  const regenerate = await executeAsync(["requirements", "generate", taskId], cwd);
  assert.equal(regenerate.status, 0, regenerate.stderr);
  assert.match(regenerate.stdout, new RegExp(`Generated requirement set v2 for task ${taskId}`));
  assert.equal(await readFile(setPath, "utf8"), approvedV1Text);
  const { set: v2Set } = await readSavedSet(cwd, taskId, 2);
  assert.equal(v2Set.version, 2);
  assert.equal(v2Set.status, "draft");
  assert.equal(v2Set.approvedAt, null);
  assert.equal(v2Set.requirements[0].description, "The login page asks for an email address and a password.");

  const listAfterRegenerate = executeSync(["requirements", "list"], cwd);
  assert.equal(listAfterRegenerate.status, 0, listAfterRegenerate.stderr);
  assert.match(listAfterRegenerate.stdout, /Requirement sets \(2\):/);
  assert.match(listAfterRegenerate.stdout, new RegExp(`${taskId} \\(version 1\\)`));
  assert.match(listAfterRegenerate.stdout, /Status: approved/);
  assert.match(listAfterRegenerate.stdout, new RegExp(`${taskId} \\(version 2\\)`));
  assert.match(listAfterRegenerate.stdout, /Status: draft/);

  const statusAfterRegenerate = executeSync(["requirements", "status", taskId], cwd);
  assert.equal(statusAfterRegenerate.status, 0, statusAfterRegenerate.stderr);
  assert.match(statusAfterRegenerate.stdout, /Requirement set: version 2/);
  assert.match(statusAfterRegenerate.stdout, /Status: draft/);
  assert.match(statusAfterRegenerate.stdout, /Latest approved version: 1/);
  assert.match(statusAfterRegenerate.stdout, /version 1 is approved/);

  const showV2 = executeSync(["requirements", "show", taskId], cwd);
  assert.equal(showV2.status, 0, showV2.stderr);
  assert.match(showV2.stdout, new RegExp(`Requirement set: ${taskId} v2`));
  assert.match(showV2.stdout, /The login page asks for an email address and a password\./);
  assert.match(showV2.stdout, /Status: draft/);

  const approveV2 = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approveV2.status, 0, approveV2.stderr);
  assert.match(approveV2.stdout, /Approved requirement set v2/);
  assert.equal(await readFile(setPath, "utf8"), approvedV1Text);
  assert.equal((await readSavedSet(cwd, taskId, 2)).set.status, "approved");
  const latestApproved = await getLatestApprovedRequirementSet(cwd, taskId);
  assert.equal(latestApproved.version, 2);
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);
});

test("invalid edits fail validation, invalid JSON is reported, and approval is refused until fixed", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "mock", model: "mock-model" },
  });
  await writeTask(cwd);
  const provider = createMockProvider(makeRawExtraction());
  await generateRequirementSet({ cwd, taskId, provider });

  const setPath = join(requirementsDirectory(cwd), `${taskId}.v1.json`);
  const original = JSON.parse(await readFile(setPath, "utf8"));

  const broken = JSON.parse(JSON.stringify(original));
  broken.requirements[0].classification = "maybe";
  broken.requirements[0].acceptanceCriteria = [];
  broken.requirements[1].assumptions = [];
  broken.requirements[2].source.promptId = "prompt-wrong";
  await writeFile(setPath, `${JSON.stringify(broken, null, 2)}\n`);

  const validate = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(validate.status, 1);
  assert.match(validate.stdout, /Requirement set validation failed/);
  assert.match(validate.stdout, /classification must be "explicit" or "inferred"/);
  assert.match(validate.stdout, /acceptanceCriteria must contain at least one/);
  assert.match(validate.stdout, /assumptions must explain an inferred requirement/);
  assert.match(validate.stdout, /promptId does not match the referenced follow-up/);

  const approveBroken = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approveBroken.status, 1);
  assert.match(approveBroken.stdout, /Approval was not granted/);
  assert.equal(JSON.parse(await readFile(setPath, "utf8")).status, "draft");

  await writeFile(setPath, "not json\n");
  for (const command of ["show", "validate", "approve", "status"]) {
    const result = executeSync(["requirements", command, taskId], cwd);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /not valid JSON/);
  }
  const listWithBroken = executeSync(["requirements", "list"], cwd);
  assert.equal(listWithBroken.status, 0, listWithBroken.stderr);

  const fixed = JSON.parse(JSON.stringify(original));
  fixed.requirements[0].description = "The login page accepts an email address and a password.";
  await writeFile(setPath, `${JSON.stringify(fixed, null, 2)}\n`);
  const validateFixed = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(validateFixed.status, 0, validateFixed.stderr);
  const approveFixed = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approveFixed.status, 0, approveFixed.stderr);
  assert.equal(JSON.parse(await readFile(setPath, "utf8")).status, "approved");
});

test("invalid AI responses are rejected without saving requirement sets", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "mock", model: "mock-model" },
  });
  const { task } = await writeTask(cwd);

  const invalidResponses = [
    "this is not JSON",
    "",
    JSON.stringify({ requirements: [] }),
    JSON.stringify({
      ...makeRawExtraction(),
      requirements: [
        { ...makeRawExtraction().requirements[0] },
        { ...makeRawExtraction().requirements[1], classification: "unknown" },
      ],
    }),
    JSON.stringify({
      ...makeRawExtraction(),
      requirements: [
        {
          ...makeRawExtraction().requirements[0],
          summary: "missing fields",
          classification: "explicit",
          assumptions: [],
        },
      ],
    }),
    JSON.stringify({
      ...makeRawExtraction(),
      requirements: [
        {
          ...makeRawExtraction().requirements[2],
          source: { type: "follow-up", followUpIndex: 9, quote: "Add CSV export" },
        },
      ],
    }),
    JSON.stringify({
      ...makeRawExtraction(),
      requirements: [
        makeRawExtraction().requirements[0],
        makeRawExtraction().requirements[0],
      ],
    }),
    JSON.stringify({
      ...makeRawExtraction(),
      conflicts: [
        {
          ...makeRawExtraction().conflicts[0],
          originalSource: { type: "follow-up", followUpIndex: 1, quote: "wrong" },
        },
      ],
    }),
  ];

  for (const response of invalidResponses) {
    const provider = createMockProvider(response);
    await assert.rejects(
      () => generateRequirementSet({ cwd, taskId, provider }),
      (error) => {
        assert.ok(error instanceof RequirementsError);
        assert.equal(error.code, "INVALID_AI_RESPONSE");
        assert.match(error.message, /No requirement set was saved/);
        return true;
      },
    );
  }

  assert.deepEqual(await listRequirementFiles(cwd), []);
  const rawValidation = validateRawExtraction({ requirements: [] });
  assert.equal(rawValidation.valid, false);
  assert.match(rawValidation.errors.join(" "), /requirements must be a non-empty array/);
  assert.equal(validateRawExtraction("not an object").valid, false);
  assert.equal((await validateRequirementSet(makeRawExtraction())).valid, false);
  assert.equal(task.id, taskId);
});

test("missing, unknown, unavailable, and model-less AI providers fail with helpful messages", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd);
  await writeTask(cwd);

  const missingConfig = executeSync(["requirements", "generate", taskId], cwd);
  assert.equal(missingConfig.status, 1);
  assert.match(missingConfig.stderr, /Requirement extraction is not configured/);
  assert.match(missingConfig.stderr, /veriqo requirements configure/);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  const unknownProvider = executeSync(
    ["requirements", "generate", taskId],
    cwd,
  );
  assert.equal(unknownProvider.status, 1);

  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "cloud", model: "some-model" },
  });
  const unknown = executeSync(["requirements", "generate", taskId], cwd);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown AI provider: cloud/);
  assert.match(unknown.stderr, /Available providers: ollama, gemini/);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "mock-model",
      providers: { ollama: { endpoint: "http://127.0.0.1:9" } },
    },
  });
  const failingFetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    () => generateRequirementSet({ cwd, taskId, fetchImpl: failingFetch }),
    (error) => {
      assert.ok(error instanceof RequirementsError);
      assert.equal(error.code, "PROVIDER_UNAVAILABLE");
      assert.match(error.message, /Ollama is not reachable at http:\/\/127\.0\.0\.1:9/);
      assert.match(error.message, /Start Ollama/);
      return true;
    },
  );
  assert.deepEqual(await listRequirementFiles(cwd), []);

  const { endpoint, requests } = await startMockOllama(t, { models: ["other:latest"] });
  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "wanted-model",
      providers: { ollama: { endpoint } },
    },
  });
  const missingModel = await executeAsync(["requirements", "generate", taskId], cwd);
  assert.equal(missingModel.status, 1);
  assert.match(missingModel.stderr, /Model "wanted-model" is not installed in Ollama/);
  assert.match(missingModel.stderr, /Installed models: other:latest/);
  assert.match(missingModel.stderr, /ollama pull wanted-model/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.deepEqual(await listRequirementFiles(cwd), []);

  const badResponseServer = await startMockOllama(t, {
    models: ["mock-model:latest"],
    chatHandler: () => ({
      status: 200,
      body: { model: "mock-model", message: { role: "assistant", content: "not json at all" } },
    }),
  });
  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "mock-model",
      providers: { ollama: { endpoint: badResponseServer.endpoint } },
    },
  });
  const invalidFromServer = await executeAsync(["requirements", "generate", taskId], cwd);
  assert.equal(invalidFromServer.status, 1);
  assert.match(invalidFromServer.stderr, /did not return valid JSON/);
  assert.match(invalidFromServer.stderr, /No requirement set was saved/);
  assert.deepEqual(await listRequirementFiles(cwd), []);
});

test("configure validates provider, model, endpoint, and does not store credentials", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, { extra: { customSetting: { keep: true } } });

  const uninitialized = await tempProject(t);
  const notInitialized = executeSync(["requirements", "configure", "--model", "x"], uninitialized);
  assert.equal(notInitialized.status, 1);
  assert.match(notInitialized.stderr, /not initialized/);

  const showEmpty = executeSync(["requirements", "configure"], cwd);
  assert.equal(showEmpty.status, 0, showEmpty.stderr);
  assert.match(showEmpty.stdout, /Provider: not configured/);
  assert.match(showEmpty.stdout, /Model: not configured/);

  const defaultConfigure = executeSync(["requirements", "configure", "--model", "qwen-test"], cwd);
  assert.equal(defaultConfigure.status, 0, defaultConfigure.stderr);
  assert.match(defaultConfigure.stdout, /Provider: Ollama \(ollama\)/);
  assert.match(defaultConfigure.stdout, /Endpoint: http:\/\/localhost:11434/);
  const configPath = join(cwd, ".agent-qa", "config.json");
  let config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.requirementsExtraction, {
    provider: "ollama",
    model: "qwen-test",
    providers: { ollama: { endpoint: "http://localhost:11434" } },
  });
  assert.deepEqual(config.customSetting, { keep: true });

  const missingModel = executeSync(["requirements", "configure", "--endpoint", "http://localhost:11434"], cwd);
  assert.equal(missingModel.status, 0, missingModel.stderr);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.requirementsExtraction.model, "qwen-test");

  const unknownProvider = executeSync(
    ["requirements", "configure", "--provider", "other-ai", "--model", "x"],
    cwd,
  );
  assert.equal(unknownProvider.status, 1);
  assert.match(unknownProvider.stderr, /Unknown AI provider: other-ai/);
  assert.match(unknownProvider.stderr, /Available providers: ollama, gemini/);

  const missingValue = executeSync(["requirements", "configure", "--model"], cwd);
  assert.equal(missingValue.status, 1);
  assert.match(missingValue.stderr, /Missing value for --model/);

  const badProtocol = executeSync(
    ["requirements", "configure", "--model", "qwen-test", "--endpoint", "ftp://localhost:11434"],
    cwd,
  );
  assert.equal(badProtocol.status, 1);
  assert.match(badProtocol.stderr, /must start with http:\/\/ or https:\/\//);

  const badUrl = executeSync(
    ["requirements", "configure", "--model", "qwen-test", "--endpoint", "not a url"],
    cwd,
  );
  assert.equal(badUrl.status, 1);
  assert.match(badUrl.stderr, /Invalid endpoint URL/);

  const credentialsInUrl = executeSync(
    [
      "requirements",
      "configure",
      "--model",
      "qwen-test",
      "--endpoint",
      "http://user:pass@localhost:11434",
    ],
    cwd,
  );
  assert.equal(credentialsInUrl.status, 1);
  assert.match(credentialsInUrl.stderr, /Do not put credentials in the endpoint URL/);
  assert.doesNotMatch(await readFile(configPath, "utf8"), /user:pass/);

  const apiKeyOption = executeSync(
    ["requirements", "configure", "--model", "qwen-test", "--api-key", "super-secret"],
    cwd,
  );
  assert.equal(apiKeyOption.status, 1);
  assert.match(apiKeyOption.stderr, /Unknown configure option: --api-key/);
  assert.match(apiKeyOption.stderr, /Credentials are not stored/);
  assert.doesNotMatch(await readFile(configPath, "utf8"), /super-secret|apiKey/);

  const remote = executeSync(
    [
      "requirements",
      "configure",
      "--provider=ollama",
      "--model=qwen-test",
      "--endpoint=http://192.0.2.10:11434/",
    ],
    cwd,
  );
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stdout, /Warning: this endpoint is not a local address/);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.requirementsExtraction.providers.ollama.endpoint, "http://192.0.2.10:11434");
  assert.deepEqual(config.customSetting, { keep: true });

  const configured = executeSync(["requirements", "configure"], cwd);
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /Provider: ollama/);
  assert.match(configured.stdout, /Model: qwen-test/);
  assert.match(configured.stdout, /Endpoint: http:\/\/192\.0\.2\.10:11434/);

  const help = executeSync(["requirements", "configure", "--help"], cwd);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /veriqo requirements configure/);
});

test("requirements CLI reports missing tasks, missing sets, help, and unknown commands", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "mock", model: "mock-model" },
  });
  await writeTask(cwd, makeTask());

  const emptyList = executeSync(["requirements", "list"], cwd);
  assert.equal(emptyList.status, 0, emptyList.stderr);
  assert.match(emptyList.stdout, /No requirement sets/);

  const missingTask = executeSync(["requirements", "generate", "task-missing"], cwd);
  assert.equal(missingTask.status, 1);
  assert.match(missingTask.stderr, /Task not found: task-missing/);

  for (const command of ["show", "validate", "approve", "status"]) {
    const result = executeSync(["requirements", command, "task-missing"], cwd);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /Task not found: task-missing/);
  }

  const noSetShow = executeSync(["requirements", "show", taskId], cwd);
  assert.equal(noSetShow.status, 1);
  assert.match(noSetShow.stderr, /No requirement set found/);
  assert.match(noSetShow.stderr, /requirements generate/);

  const noSetValidate = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(noSetValidate.status, 1);
  assert.match(noSetValidate.stderr, /No requirement set found/);

  const noSetApprove = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(noSetApprove.status, 1);
  assert.match(noSetApprove.stderr, /No requirement set found/);

  const noSetStatus = executeSync(["requirements", "status", taskId], cwd);
  assert.equal(noSetStatus.status, 0, noSetStatus.stderr);
  assert.match(noSetStatus.stdout, /Status: not-generated/);

  const help = executeSync(["requirements", "--help"], cwd);
  assert.equal(help.status, 0, help.stderr);
  for (const command of ["configure", "generate", "list", "show", "validate", "approve", "status"]) {
    assert.match(help.stdout, new RegExp(`requirements ${command}`.replace("requirements ", "")));
  }
  const topHelp = executeSync(["--help"], process.cwd());
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /requirements configure/);
  assert.match(topHelp.stdout, /requirements approve <task-id>/);

  const unknown = executeSync(["requirements", "bogus"], cwd);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown requirements command or option/);

  const wrongArgs = executeSync(["requirements", "generate"], cwd);
  assert.equal(wrongArgs.status, 1);
  assert.match(wrongArgs.stderr, /Usage: veriqo requirements generate <task-id>/);

  const uninitialized = await tempProject(t);
  const notInitialized = executeSync(["requirements", "list"], uninitialized);
  assert.equal(notInitialized.status, 1);
  assert.match(notInitialized.stderr, /not initialized/);
});

test("provider registry is expandable and saved requirement structure is validated", async (t) => {
  const providers = listProviders();
  assert.ok(providers.some((provider) => provider.id === "ollama" && provider.name === "Ollama"));
  assert.ok(
    providers.some((provider) => provider.id === "gemini" && provider.name === "Google Gemini"),
  );
  assert.equal(getProvider("OLLAMA").id, "ollama");
  const gemini = getProvider("GEMINI");
  assert.equal(gemini.id, "gemini");
  assert.equal(gemini.requiresApiKey, true);
  assert.equal(gemini.apiKeyEnvVar, "GEMINI_API_KEY");
  assert.equal(gemini.defaultEndpoint, "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(gemini.defaultModel, "gemini-3.5-flash-lite");
  assert.equal(getProvider("missing"), null);
  assert.throws(() => registerProvider({ id: "bad", name: "Bad" }), RequirementsError);
  assert.throws(
    () => registerProvider({ id: "no-name", check() {}, generate() {} }),
    RequirementsError,
  );
  assert.throws(
    () => registerProvider({ id: "mock", name: "No generate", check() {} }),
    RequirementsError,
  );
  assert.throws(
    () => registerProvider({ id: "ollama", name: "Duplicate", check() {}, generate() {} }),
    RequirementsError,
  );

  const custom = registerProvider({
    id: "test-provider",
    name: "Test Provider",
    async check() {
      return { available: true, models: ["test-model"] };
    },
    async generate(options) {
      return { text: JSON.stringify(makeRawExtraction()), model: options.model };
    },
  });
  assert.equal(getProvider("test-provider"), custom);

  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "test-provider", model: "test-model" },
  });
  await writeTask(cwd);
  const { set } = await generateRequirementSet({ cwd, taskId });
  assert.equal(set.provider.id, "test-provider");
  assert.equal(set.provider.name, "Test Provider");
  assert.equal(set.provider.model, "test-model");
  assert.equal(set.status, "draft");

  const invalidSet = JSON.parse(JSON.stringify(set));
  invalidSet.schemaVersion = 2;
  invalidSet.version = 0;
  invalidSet.status = "complete";
  invalidSet.approvedAt = "2026-12-21T11:00:00.000Z";
  invalidSet.provider = "not-an-object";
  invalidSet.requirements = [];
  delete invalidSet.project;
  const validation = validateRequirementSet(invalidSet);
  assert.equal(validation.valid, false);
  const message = validation.errors.join(" ");
  assert.match(message, /schemaVersion must be 1/);
  assert.match(message, /version must be a positive integer/);
  assert.match(message, /status must be "draft" or "approved"/);
  assert.match(message, /provider must be an object/);
  assert.match(message, /project must include name and directory/);

  const approvedSet = { ...set, status: "approved", approvedAt: null };
  assert.match(
    validateRequirementSet(approvedSet).errors.join(" "),
    /approvedAt must be an ISO timestamp/,
  );

  const gitignore = await readFile(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");
  assert.match(gitignore, /^\.agent-qa\/requirements\/$/m);
  assert.match(gitignore, /^\.agent-qa\/tasks\/$/m);
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\.env\.\*$/m);
});

test("saved requirement retrieval handles versions and preserves the original task record", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: { provider: "mock", model: "mock-model" },
  });
  const { path: taskPath, text: originalTaskText } = await writeTask(cwd);

  const firstProvider = createMockProvider(makeRawExtraction());
  await generateRequirementSet({ cwd, taskId, provider: firstProvider });
  const latestBefore = await readRequirementSet(cwd, taskId);
  assert.equal(latestBefore.version, 1);
  assert.equal(await readRequirementSet(cwd, taskId, 7), null);
  assert.equal(await readRequirementSet(cwd, "task-missing"), null);

  const secondRaw = makeRawExtraction();
  secondRaw.requirements[0].description = "A second extraction description.";
  const secondProvider = createMockProvider(secondRaw);
  await generateRequirementSet({ cwd, taskId, provider: secondProvider });
  const latestAfter = await readRequirementSet(cwd, taskId);
  assert.equal(latestAfter.version, 2);
  assert.equal(latestAfter.requirements[0].description, "A second extraction description.");

  const versionOne = await readRequirementSet(cwd, taskId, 1);
  assert.equal(versionOne.requirements[0].description, "The login page accepts an email address and a password.");
  assert.deepEqual(await listRequirementFiles(cwd), [`${taskId}.v1.json`, `${taskId}.v2.json`]);
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);
});

test("Gemini provider configures, extracts structured requirements, and keeps approval manual", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, { extra: { customSetting: { keep: true } } });
  const { path: taskPath, text: originalTaskText } = await writeTask(cwd);
  const env = envWithoutGeminiKey({ GEMINI_API_KEY: TEST_GEMINI_KEY });

  let generationCount = 0;
  const mock = await startMockGemini(t, {
    interactionHandler: () => {
      generationCount += 1;
      const raw = makeRawExtraction();
      if (generationCount === 2) {
        raw.requirements[0].description =
          "The login page captures an email address and a password.";
      }
      return { status: 200, body: makeInteractionResponse(JSON.stringify(raw)) };
    },
  });

  const configure = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "gemini",
      "--model",
      "gemini-3.5-flash-lite",
      "--endpoint",
      mock.endpoint,
    ],
    cwd,
    { env },
  );
  assert.equal(configure.status, 0, configure.stderr);
  assert.match(configure.stdout, /Requirement extraction configured/);
  assert.match(configure.stdout, /Provider: Google Gemini \(gemini\)/);
  assert.match(configure.stdout, /Model: gemini-3\.5-flash-lite/);
  assert.match(configure.stdout, /API key: GEMINI_API_KEY is set/);
  assert.match(configure.stdout, /sent to the Google Gemini API/);
  assert.match(configure.stdout, /Warning: this endpoint is not the Google Gemini address/);
  assert.equal(configure.stdout.includes(TEST_GEMINI_KEY), false);
  assert.equal(configure.stderr.includes(TEST_GEMINI_KEY), false);

  const configPath = join(cwd, ".agent-qa", "config.json");
  const configText = await readFile(configPath, "utf8");
  const config = JSON.parse(configText);
  assert.deepEqual(config.requirementsExtraction, {
    provider: "gemini",
    model: "gemini-3.5-flash-lite",
    providers: { gemini: { endpoint: mock.endpoint } },
  });
  assert.deepEqual(config.customSetting, { keep: true });
  assert.equal(configText.includes(TEST_GEMINI_KEY), false);
  assert.equal(/apiKey|api_key|secret|password/i.test(configText), false);

  const generate = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(generate.status, 0, generate.stderr);
  assert.match(generate.stdout, new RegExp(`Generated requirement set v1 for task ${taskId}`));
  assert.match(generate.stdout, /Status: draft/);
  assert.match(generate.stdout, /Requirements: 4/);
  assert.match(generate.stdout, /Ambiguities: 1/);
  assert.match(generate.stdout, /Unresolved questions: 1/);
  assert.match(generate.stdout, /Conflicts: 1/);
  assert.match(
    generate.stdout,
    /Provider: Google Gemini \(gemini\), model: gemini-3\.5-flash-lite/,
  );
  assert.equal(generate.stdout.includes(TEST_GEMINI_KEY), false);
  assert.equal(generate.stderr.includes(TEST_GEMINI_KEY), false);

  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0].method, "GET");
  assert.equal(mock.requests[0].url, "/v1beta/models/gemini-3.5-flash-lite");
  assert.equal(mock.requests[0].headers["x-goog-api-key"], TEST_GEMINI_KEY);
  assert.equal(mock.requests[0].url.includes(TEST_GEMINI_KEY), false);
  assert.equal(mock.requests[1].method, "POST");
  assert.equal(mock.requests[1].url, "/v1beta/interactions");
  assert.equal(mock.requests[1].headers["x-goog-api-key"], TEST_GEMINI_KEY);
  assert.equal(mock.requests[1].url.includes(TEST_GEMINI_KEY), false);

  const requestBody = mock.requests[1].body;
  assert.equal(requestBody.model, "gemini-3.5-flash-lite");
  assert.equal(requestBody.store, false);
  assert.equal(JSON.stringify(requestBody).includes(TEST_GEMINI_KEY), false);
  assert.match(requestBody.system_instruction, /Never invent requirements/);
  assert.match(requestBody.system_instruction, /explicit/);
  assert.match(requestBody.system_instruction, /inferred/);
  assert.match(requestBody.system_instruction, /assumptions/);
  assert.match(requestBody.system_instruction, /make the website fast/);
  assert.match(requestBody.system_instruction, /conflicting instructions/);
  assert.match(requestBody.system_instruction, /implementation suggestions/);
  assert.match(requestBody.input, new RegExp(`Task ID: ${taskId}`));
  assert.match(requestBody.input, /Project: Sample App/);
  assert.match(requestBody.input, /Build a login page with email and password\./);
  assert.ok(
    requestBody.input.indexOf("Add CSV export.") <
      requestBody.input.indexOf("Use a green button"),
  );
  assert.match(requestBody.input, /FOLLOW-UP 1 \([^)]*promptId: prompt-csv[^)]*\):/);
  assert.match(requestBody.input, /FOLLOW-UP 2 \([^)]*promptId: prompt-green[^)]*\):/);
  assert.equal(requestBody.response_format.type, "text");
  assert.equal(requestBody.response_format.mime_type, "application/json");
  assert.equal(requestBody.response_format.schema.type, "object");
  assert.ok(requestBody.response_format.schema.properties.requirements);
  assert.ok(requestBody.response_format.schema.properties.ambiguities);
  assert.ok(requestBody.response_format.schema.properties.unresolvedQuestions);
  assert.ok(requestBody.response_format.schema.properties.conflicts);

  const { set: v1Set, text: v1Text } = await readSavedSet(cwd, taskId, 1);
  assert.equal(v1Set.status, "draft");
  assert.equal(v1Set.approvedAt, null);
  assert.deepEqual(v1Set.provider, {
    id: "gemini",
    name: "Google Gemini",
    model: "gemini-3.5-flash-lite",
    endpoint: mock.endpoint,
  });
  assert.equal(
    v1Set.requirements[0].description,
    "The login page accepts an email address and a password.",
  );
  assert.equal(v1Set.requirements[2].source.promptId, "prompt-csv");
  assert.equal(v1Text.includes(TEST_GEMINI_KEY), false);
  assert.equal(await getLatestApprovedRequirementSet(cwd, taskId), null);
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);

  const statusWithoutKey = executeSync(["requirements", "status", taskId], cwd, {
    env: envWithoutGeminiKey(),
  });
  assert.equal(statusWithoutKey.status, 0, statusWithoutKey.stderr);
  assert.match(statusWithoutKey.stdout, /Status: draft/);
  assert.match(statusWithoutKey.stdout, /Provider: Google Gemini \(gemini\)/);

  const validate = executeSync(["requirements", "validate", taskId], cwd);
  assert.equal(validate.status, 0, validate.stderr);
  assert.match(
    validate.stdout,
    new RegExp(`Requirement set for task ${taskId} \\(version 1\\) is valid`),
  );
  assert.equal((await readSavedSet(cwd, taskId, 1)).set.status, "draft");

  const approve = executeSync(["requirements", "approve", taskId], cwd);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /Approved requirement set v1/);
  const { set: approvedV1, text: approvedV1Text } = await readSavedSet(cwd, taskId, 1);
  assert.equal(approvedV1.status, "approved");
  assert.match(approvedV1.approvedAt, /^\d{4}-\d{2}-\d{2}T/);

  const regenerate = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(regenerate.status, 0, regenerate.stderr);
  assert.match(regenerate.stdout, new RegExp(`Generated requirement set v2 for task ${taskId}`));
  assert.equal(
    await readFile(join(requirementsDirectory(cwd), `${taskId}.v1.json`), "utf8"),
    approvedV1Text,
  );
  const { set: v2Set } = await readSavedSet(cwd, taskId, 2);
  assert.equal(v2Set.status, "draft");
  assert.equal(v2Set.approvedAt, null);
  assert.equal(
    v2Set.requirements[0].description,
    "The login page captures an email address and a password.",
  );
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);
  assert.equal(mock.requests.length, 4);
});

test("Gemini configuration supports defaults, provider switching, and preserves Ollama settings", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd, { extra: { customSetting: { keep: true } } });
  const configPath = join(cwd, ".agent-qa", "config.json");
  const cleanEnv = envWithoutGeminiKey();
  const envWithKey = envWithoutGeminiKey({ GEMINI_API_KEY: TEST_GEMINI_KEY });

  const defaultConfig = executeSync(
    ["requirements", "configure", "--provider", "gemini"],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(defaultConfig.status, 0, defaultConfig.stderr);
  assert.match(defaultConfig.stdout, /Provider: Google Gemini \(gemini\)/);
  assert.match(defaultConfig.stdout, /Model: gemini-3\.5-flash-lite/);
  assert.match(
    defaultConfig.stdout,
    /Endpoint: https:\/\/generativelanguage\.googleapis\.com\/v1beta/,
  );
  assert.match(defaultConfig.stdout, /API key: GEMINI_API_KEY is not set/);
  assert.match(defaultConfig.stdout, /sent to the Google Gemini API/);
  assert.doesNotMatch(defaultConfig.stdout, /not the Google Gemini address/);

  let config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.requirementsExtraction, {
    provider: "gemini",
    model: "gemini-3.5-flash-lite",
    providers: { gemini: { endpoint: "https://generativelanguage.googleapis.com/v1beta" } },
  });
  assert.deepEqual(config.customSetting, { keep: true });

  const showWithKey = executeSync(["requirements", "configure"], cwd, { env: envWithKey });
  assert.equal(showWithKey.status, 0, showWithKey.stderr);
  assert.match(showWithKey.stdout, /Provider: gemini/);
  assert.match(showWithKey.stdout, /Model: gemini-3\.5-flash-lite/);
  assert.match(
    showWithKey.stdout,
    /Endpoint: https:\/\/generativelanguage\.googleapis\.com\/v1beta/,
  );
  assert.match(showWithKey.stdout, /API key: GEMINI_API_KEY is set/);
  assert.equal(showWithKey.stdout.includes(TEST_GEMINI_KEY), false);

  const otherModel = executeSync(
    ["requirements", "configure", "--provider=gemini", "--model=gemini-helium"],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(otherModel.status, 0, otherModel.stderr);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.requirementsExtraction.model, "gemini-helium");
  assert.equal(
    config.requirementsExtraction.providers.gemini.endpoint,
    "https://generativelanguage.googleapis.com/v1beta",
  );

  const ollama = executeSync(
    ["requirements", "configure", "--provider", "ollama", "--model", "qwen-test"],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(ollama.status, 0, ollama.stderr);
  assert.match(ollama.stdout, /Provider: Ollama \(ollama\)/);
  assert.match(ollama.stdout, /Endpoint: http:\/\/localhost:11434/);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.requirementsExtraction, {
    provider: "ollama",
    model: "qwen-test",
    providers: {
      gemini: { endpoint: "https://generativelanguage.googleapis.com/v1beta" },
      ollama: { endpoint: "http://localhost:11434" },
    },
  });

  const backToGemini = executeSync(
    ["requirements", "configure", "--provider", "gemini"],
    cwd,
    { env: envWithKey },
  );
  assert.equal(backToGemini.status, 0, backToGemini.stderr);
  assert.match(backToGemini.stdout, /Model: gemini-3\.5-flash-lite/);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.requirementsExtraction.provider, "gemini");
  assert.equal(
    config.requirementsExtraction.providers.ollama.endpoint,
    "http://localhost:11434",
  );

  const ollamaWithoutModel = executeSync(
    ["requirements", "configure", "--provider", "ollama"],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(ollamaWithoutModel.status, 1);
  assert.match(ollamaWithoutModel.stderr, /A model is required/);

  const remote = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "gemini",
      "--endpoint",
      "http://192.0.2.10:8080/v1beta/",
    ],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stdout, /Warning: this endpoint is not the Google Gemini address/);
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(
    config.requirementsExtraction.providers.gemini.endpoint,
    "http://192.0.2.10:8080/v1beta",
  );

  const configTextBeforeBad = await readFile(configPath, "utf8");
  const badEndpoint = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "gemini",
      "--endpoint",
      "ftp://example.com/v1beta",
    ],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(badEndpoint.status, 1);
  assert.match(badEndpoint.stderr, /must start with http:\/\/ or https:\/\//);

  const credentialsInUrl = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "gemini",
      "--endpoint",
      "https://user:pass@example.com/v1beta",
    ],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(credentialsInUrl.status, 1);
  assert.match(credentialsInUrl.stderr, /Do not put credentials in the endpoint URL/);

  const keyInQuery = executeSync(
    [
      "requirements",
      "configure",
      "--provider",
      "gemini",
      "--endpoint",
      "https://generativelanguage.googleapis.com/v1beta?key=super-secret-key",
    ],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(keyInQuery.status, 1);
  assert.match(keyInQuery.stderr, /must not include a query string or fragment/);
  assert.doesNotMatch(keyInQuery.stderr, /super-secret-key/);
  assert.doesNotMatch(keyInQuery.stdout, /super-secret-key/);

  const apiKeyOption = executeSync(
    ["requirements", "configure", "--provider", "gemini", "--api-key", "super-secret-key"],
    cwd,
    { env: cleanEnv },
  );
  assert.equal(apiKeyOption.status, 1);
  assert.match(apiKeyOption.stderr, /Unknown configure option: --api-key/);
  assert.match(apiKeyOption.stderr, /Credentials are not stored/);
  assert.doesNotMatch(apiKeyOption.stderr, /super-secret-key/);
  assert.doesNotMatch(apiKeyOption.stdout, /super-secret-key/);
  assert.equal(await readFile(configPath, "utf8"), configTextBeforeBad);

  const help = executeSync(["requirements", "configure", "--help"], cwd);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /gemini/);
  assert.match(help.stdout, /GEMINI_API_KEY/);
  assert.match(help.stdout, /gemini-3\.5-flash-lite/);
  assert.match(help.stdout, /https:\/\/generativelanguage\.googleapis\.com\/v1beta/);
  assert.match(help.stdout, /https:\/\/aistudio\.google\.com\/apikey/);

  const topHelp = executeSync(["--help"], process.cwd());
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /Google Gemini/);
  assert.match(topHelp.stdout, /GEMINI_API_KEY/);
  assert.match(topHelp.stdout, /gemini-3\.5-flash-lite/);
});

test("Gemini failures for missing key, bad key, rate limits, outage, and missing model save nothing", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd);
  const { path: taskPath, text: originalTaskText } = await writeTask(cwd);
  const env = envWithoutGeminiKey({ GEMINI_API_KEY: TEST_GEMINI_KEY });
  const mock = await startMockGemini(t);
  const writeConfig = async () => {
    await writeProjectConfig(cwd, {
      requirementsExtraction: {
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        providers: { gemini: { endpoint: mock.endpoint } },
      },
    });
  };
  await writeConfig();

  const missingKey = executeSync(["requirements", "generate", taskId], cwd, {
    env: envWithoutGeminiKey(),
  });
  assert.equal(missingKey.status, 1);
  assert.match(missingKey.stderr, /GEMINI_API_KEY is not set/);
  assert.match(missingKey.stderr, /environment/);
  assert.match(missingKey.stderr, /Do not store the API key in project configuration/);
  assert.equal(mock.requests.length, 0);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setModelHandler(() => ({
    status: 401,
    body: {
      error: {
        code: "authentication",
        message: "API key not valid. Please pass a valid API key.",
      },
    },
  }));
  const invalidKey = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(invalidKey.status, 1);
  assert.match(invalidKey.stderr, /HTTP 401/);
  assert.match(invalidKey.stderr, /GEMINI_API_KEY/);
  assert.match(invalidKey.stderr, /API key not valid/);
  assert.equal(invalidKey.stdout.includes(TEST_GEMINI_KEY), false);
  assert.equal(invalidKey.stderr.includes(TEST_GEMINI_KEY), false);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setModelHandler(() => ({
    status: 403,
    body: {
      error: {
        code: "permission_denied",
        message: `API key ${TEST_GEMINI_KEY} was reported as leaked.`,
      },
    },
  }));
  const blockedKey = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(blockedKey.status, 1);
  assert.match(blockedKey.stderr, /HTTP 403/);
  assert.match(blockedKey.stderr, /GEMINI_API_KEY/);
  assert.match(blockedKey.stderr, /\[redacted\]/);
  assert.equal(blockedKey.stdout.includes(TEST_GEMINI_KEY), false);
  assert.equal(blockedKey.stderr.includes(TEST_GEMINI_KEY), false);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setModelHandler(undefined);
  mock.setInteractionHandler(() => ({
    status: 400,
    body: {
      error: {
        code: "invalid_request",
        message: "API key not valid. Please pass a valid API key.",
      },
    },
  }));
  const invalidKeyPost = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(invalidKeyPost.status, 1);
  assert.match(invalidKeyPost.stderr, /rejected the API key \(HTTP 400\)/);
  assert.match(invalidKeyPost.stderr, /GEMINI_API_KEY/);
  assert.equal(invalidKeyPost.stdout.includes(TEST_GEMINI_KEY), false);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setInteractionHandler(() => ({
    status: 429,
    body: {
      error: { code: "rate_limit_exceeded", message: "Resource has been exhausted." },
    },
  }));
  const rateLimited = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(rateLimited.status, 1);
  assert.match(rateLimited.stderr, /rate limit or quota exceeded \(HTTP 429\)/);
  assert.match(rateLimited.stderr, /Wait and try again/);
  assert.match(rateLimited.stderr, /rate_limit_exceeded/);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setInteractionHandler(() => ({
    status: 503,
    body: {
      error: {
        code: "service_unavailable",
        message: "The service is temporarily unavailable.",
      },
    },
  }));
  const unavailable = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /temporarily unavailable \(HTTP 503/);
  assert.match(unavailable.stderr, /Try again later/);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  mock.setInteractionHandler(undefined);
  mock.setModelHandler(() => ({
    status: 404,
    body: {
      error: { code: "not_found", message: "Model is not found." },
    },
  }));
  const missingModel = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(missingModel.status, 1);
  assert.match(
    missingModel.stderr,
    /Model "gemini-3\.5-flash-lite" is not available in the Gemini API \(HTTP 404/,
  );
  assert.match(missingModel.stderr, /--model/);
  assert.deepEqual(await listRequirementFiles(cwd), []);

  const failingFetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    () => generateRequirementSet({ cwd, taskId, fetchImpl: failingFetch, env }),
    (error) => {
      assert.ok(error instanceof RequirementsError);
      assert.equal(error.code, "PROVIDER_UNAVAILABLE");
      assert.match(error.message, /Could not reach the Gemini API/);
      assert.equal(error.message.includes(TEST_GEMINI_KEY), false);
      return true;
    },
  );
  const timeoutFetch = async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  await assert.rejects(
    () => generateRequirementSet({ cwd, taskId, fetchImpl: timeoutFetch, env }),
    (error) => {
      assert.ok(error instanceof RequirementsError);
      assert.equal(error.code, "PROVIDER_TIMEOUT");
      assert.match(error.message, /did not answer within/);
      return true;
    },
  );
  assert.deepEqual(await listRequirementFiles(cwd), []);
  assert.equal(await readFile(taskPath, "utf8"), originalTaskText);
});

test("Gemini malformed responses and invalid extraction data are rejected without saving", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd);
  await writeTask(cwd);
  const env = envWithoutGeminiKey({ GEMINI_API_KEY: TEST_GEMINI_KEY });
  const mock = await startMockGemini(t);
  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      providers: { gemini: { endpoint: mock.endpoint } },
    },
  });

  const cases = [
    {
      name: "malformed HTTP body",
      handler: () => ({ status: 200, body: "not json" }),
      expected: [/invalid JSON response/, /No requirement set was saved/],
    },
    {
      name: "missing content",
      handler: () => ({
        status: 200,
        body: { id: "interaction-1", status: "completed", steps: [] },
      }),
      expected: [/empty response/, /No requirement set was saved/],
    },
    {
      name: "failed interaction",
      handler: () => ({
        status: 200,
        body: {
          id: "interaction-1",
          status: "failed",
          error: { code: "api_error", message: "Model failed." },
        },
      }),
      expected: [/failed to complete the request/, /Model failed/, /No requirement set was saved/],
    },
    {
      name: "incomplete interaction",
      handler: () => ({
        status: 200,
        body: { id: "interaction-1", status: "incomplete", steps: [] },
      }),
      expected: [/did not complete the response/, /incomplete/, /No requirement set was saved/],
    },
    {
      name: "non-JSON model output",
      handler: () => ({ status: 200, body: makeInteractionResponse("this is not JSON") }),
      expected: [/did not return valid JSON/, /No requirement set was saved/],
    },
    {
      name: "invalid extraction shape",
      handler: () => ({
        status: 200,
        body: makeInteractionResponse(JSON.stringify({ requirements: [] })),
      }),
      expected: [/invalid requirement data/, /No requirement set was saved/],
    },
  ];

  for (const testCase of cases) {
    mock.setInteractionHandler(testCase.handler);
    const result = await executeAsync(["requirements", "generate", taskId], cwd, { env });
    assert.equal(result.status, 1, testCase.name);
    for (const pattern of testCase.expected) {
      assert.match(result.stderr, pattern, testCase.name);
    }
    assert.equal(result.stdout.includes(TEST_GEMINI_KEY), false, testCase.name);
    assert.equal(result.stderr.includes(TEST_GEMINI_KEY), false, testCase.name);
    assert.deepEqual(await listRequirementFiles(cwd), [], testCase.name);
  }

  mock.setInteractionHandler(undefined);
  mock.setModelHandler(() => ({ status: 200, body: "not json" }));
  const badModelBody = await executeAsync(["requirements", "generate", taskId], cwd, { env });
  assert.equal(badModelBody.status, 1);
  assert.match(badModelBody.stderr, /invalid model response/);
  assert.deepEqual(await listRequirementFiles(cwd), []);
});

test("requirements generate JSON mode returns JSON and keeps provider failures off stdout", async (t) => {
  const cwd = await tempProject(t);
  await writeProjectConfig(cwd);
  await writeTask(cwd);
  let shouldFail = false;
  const { endpoint, requests } = await startMockOllama(t, {
    chatHandler: (body) =>
      shouldFail
        ? { status: 500, body: { error: "model crashed" } }
        : {
            status: 200,
            body: {
              model: body.model,
              message: { role: "assistant", content: JSON.stringify(makeRawExtraction()) },
              done: true,
            },
          },
  });
  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "mock-model",
      providers: { ollama: { endpoint } },
    },
  });

  let result = await executeAsync(["requirements", "generate", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.taskId, taskId);
  assert.equal(payload.version, 1);
  assert.equal(payload.status, "draft");
  assert.equal(payload.counts.requirements, 4);
  assert.equal(payload.provider.id, "ollama");
  assert.match(payload.path, /\.agent-qa/);
  assert.equal(payload.set.taskId, taskId);

  shouldFail = true;
  result = await executeAsync(["requirements", "generate", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, "PROVIDER_REQUEST_FAILED");
  assert.match(failure.error.message, /Ollama returned HTTP 500/);
  assert.equal((await listRequirementFiles(cwd)).length, 1);
  const requestCount = requests.length;

  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "mock-model",
      providers: { ollama: { endpoint: "https://user:TOPSECRET@[" } },
    },
  });
  result = await executeAsync(["requirements", "generate", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("TOPSECRET"), false);
  let invalid = JSON.parse(result.stderr);
  assert.equal(invalid.error.code, "INVALID_ENDPOINT");
  assert.match(invalid.error.message, /Invalid endpoint URL/);

  await writeProjectConfig(cwd, {
    requirementsExtraction: {
      provider: "ollama",
      model: "mock-model",
      providers: {
        ollama: { endpoint: "http://localhost:11434/api?token=ENDPOINT-SECRET" },
      },
    },
  });
  result = await executeAsync(["requirements", "generate", taskId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("ENDPOINT-SECRET"), false);
  invalid = JSON.parse(result.stderr);
  assert.equal(invalid.error.code, "INVALID_ENDPOINT");
  assert.match(invalid.error.message, /query string or fragment/);
  assert.equal(requests.length, requestCount);
});
