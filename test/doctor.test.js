import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { run } from "../src/cli.js";
import { collectDoctorResult } from "../src/diagnostics/doctor.js";
import { agentQaIgnoreText, projectDirectories } from "../src/init.js";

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

async function tempDir(t, prefix = "veriqo-doctor-") {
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

function doctorConfig(cwd, overrides = {}) {
  return {
    schemaVersion: 1,
    project: { name: "Doctor App", root: resolve(cwd), setup: {} },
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

async function createDoctorProject(t, overrides = {}) {
  const cwd = await tempDir(t);
  const agentQa = join(cwd, ".agent-qa");
  await mkdir(agentQa, { recursive: true });
  for (const directory of projectDirectories) {
    await mkdir(join(agentQa, directory), { recursive: true });
  }
  await writeProjectFile(cwd, ".agent-qa/.gitignore", agentQaIgnoreText);
  await writeProjectFile(
    cwd,
    ".agent-qa/config.json",
    `${JSON.stringify(doctorConfig(cwd, overrides), null, 2)}\n`,
  );
  return cwd;
}

async function snapshotTree(root) {
  const snapshot = {};
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      const rel = relative(root, fullPath).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        snapshot[rel] = { type: "symlink" };
      } else if (entry.isDirectory()) {
        snapshot[rel] = { type: "directory" };
        await visit(fullPath);
      } else {
        const info = await stat(fullPath);
        const contents = await readFile(fullPath);
        snapshot[rel] = {
          type: "file",
          size: info.size,
          mtimeMs: info.mtimeMs,
          hash: createHash("sha256").update(contents).digest("hex"),
        };
      }
    }
  }
  await visit(root);
  return snapshot;
}

function checkById(result, id) {
  const check = result.checks.find((entry) => entry.id === id);
  assert.ok(check, `Missing doctor check ${id}`);
  return check;
}

test("doctor passes on a healthy project, reuses integration checks, and is read-only", async (t) => {
  const cwd = await tempDir(t);
  let result = await runCli(
    ["setup", "--json", "--agent=Claude Code", "--enable-prompt-capture"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  result = await runCli(
    ["requirements", "configure", "--json", "--provider=ollama", "--model=qwen-test"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  result = await runCli(
    ["verify", "author", "configure", "--json", "--provider=ollama", "--model=qwen-test"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);

  const before = await snapshotTree(cwd);
  result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const doctor = JSON.parse(result.stdout);
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
    .version;
  assert.equal(doctor.ok, true);
  assert.equal(doctor.version, version);
  assert.equal(doctor.nodeVersion, process.version);
  assert.equal(doctor.platform, process.platform);
  assert.match(doctor.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  const setupConfig = JSON.parse(await readFile(join(cwd, ".agent-qa", "config.json"), "utf8"));
  assert.deepEqual(doctor.project, {
    name: setupConfig.project.name,
    root: resolve(cwd),
    initialized: true,
  });
  assert.equal(doctor.summary.total, doctor.checks.length);
  assert.equal(doctor.summary.errors, 0);
  assert.equal(
    doctor.summary.errors,
    doctor.checks.filter((check) => !check.ok && check.level === "error").length,
  );
  assert.equal(doctor.summary.warnings, doctor.checks.filter((check) => !check.ok && check.level === "warning").length);
  assert.equal(doctor.summary.passed + doctor.summary.warnings, doctor.checks.length);
  assert.ok(doctor.checks.every((check) => typeof check.id === "string"));
  assert.ok(doctor.checks.every((check) => typeof check.ok === "boolean"));
  assert.ok(doctor.checks.every((check) => ["info", "warning", "error"].includes(check.level)));
  assert.ok(doctor.checks.every((check) => typeof check.message === "string"));

  const runtime = checkById(doctor, "runtime");
  assert.equal(runtime.ok, true);
  assert.equal(runtime.details.requiredMajor, 24);
  assert.match(runtime.message, /supported/);
  assert.equal(checkById(doctor, "configuration").ok, true);
  assert.equal(checkById(doctor, "config-schema").ok, true);
  assert.equal(checkById(doctor, "config-structure").ok, true);
  assert.equal(checkById(doctor, "config-root").ok, true);
  assert.equal(checkById(doctor, "storage-root").ok, true);
  for (const directory of projectDirectories) {
    assert.equal(checkById(doctor, `storage-${directory}`).ok, true, directory);
  }
  assert.equal(checkById(doctor, "storage-gitignore").ok, true);
  assert.equal(checkById(doctor, "storage-links").ok, true);
  assert.equal(checkById(doctor, "storage-json").ok, true);
  assert.equal(checkById(doctor, "storage-temp-files").ok, true);
  assert.equal(doctor.checks.some((check) => check.id === "integration-configuration"), false);
  assert.equal(checkById(doctor, "integration-hooks-registered").ok, true);
  assert.equal(checkById(doctor, "integration-hook-runtime-current").ok, true);
  assert.equal(checkById(doctor, "integration-self-test").ok, true);
  assert.equal(checkById(doctor, "integration-configured-agent").ok, true);
  assert.equal(checkById(doctor, "prompt-capture").ok, true);
  assert.match(checkById(doctor, "prompt-capture").message, /enabled/);
  const requirementsProvider = checkById(doctor, "requirements-provider");
  assert.equal(requirementsProvider.ok, true);
  assert.equal(requirementsProvider.level, "info");
  assert.equal(requirementsProvider.details.provider, "ollama");
  assert.equal(requirementsProvider.details.apiKey, null);
  const authoringProvider = checkById(doctor, "authoring-provider");
  assert.equal(authoringProvider.ok, true);
  assert.equal(authoringProvider.level, "info");
  assert.equal(authoringProvider.details.provider, "ollama");
  for (const optionalId of ["git", "playwright"]) {
    const check = checkById(doctor, optionalId);
    assert.equal(check.level === "warning", check.ok === false, optionalId);
  }
  const after = await snapshotTree(cwd);
  assert.deepEqual(after, before);

  result = await runCli(["doctor"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Veriqo doctor \(read-only\)/);
  assert.match(result.stdout, /^Result: OK$/m);
  assert.match(result.stdout, /^OK: \[runtime\]/m);
  assert.match(result.stdout, /^Summary: \d+ checks, \d+ passed, \d+ warnings, 0 errors$/m);
  assert.deepEqual(await snapshotTree(cwd), before);
});

test("doctor reports uninitialized and invalid configuration without writing files", async (t) => {
  const empty = await tempDir(t);
  let result = await runCli(["doctor", "--json"], empty);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  let doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, false);
  assert.equal(checkById(doctor, "configuration").level, "error");
  assert.match(checkById(doctor, "configuration").message, /not initialized/i);
  assert.equal(checkById(doctor, "storage-root").level, "error");
  assert.match(checkById(doctor, "storage-root").message, /\.agent-qa$/);
  assert.ok(doctor.summary.errors >= 1);
  assert.deepEqual(await readdir(empty), []);

  result = await runCli(["doctor"], empty);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Veriqo doctor \(read-only\)/);
  assert.match(result.stdout, /^Result: FAILED$/m);
  assert.deepEqual(await readdir(empty), []);

  result = await runCli(["doctor", "--bogus", "--json"], empty);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "INVALID_ARGUMENTS");
  assert.deepEqual(await readdir(empty), []);

  const invalid = await tempDir(t);
  await writeProjectFile(
    invalid,
    ".agent-qa/config.json",
    '{"apiKey":"super-secret-config-value"',
  );
  result = await runCli(["doctor", "--json"], invalid);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.includes("super-secret-config-value"), false);
  assert.equal(result.stderr.includes("super-secret-config-value"), false);
  doctor = JSON.parse(result.stdout);
  assert.equal(checkById(doctor, "configuration").level, "error");
  assert.match(checkById(doctor, "configuration").message, /not valid JSON/);
  assert.equal(await readFile(join(invalid, ".agent-qa", "config.json"), "utf8"), '{"apiKey":"super-secret-config-value"');
});

test("doctor warns on custom agents, malformed metadata, temporary files, and root mismatch", async (t) => {
  const cwd = await createDoctorProject(t, {
    project: { name: "Doctor App", root: "/different/project/root", setup: {} },
  });
  await rm(join(cwd, ".agent-qa", ".gitignore"));
  await writeProjectFile(cwd, ".agent-qa/tasks/bad.json", "{broken json");
  await writeProjectFile(cwd, ".agent-qa/tasks/partial.tmp", "partial");

  let result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.summary.errors, 0);
  assert.ok(doctor.summary.warnings >= 4);
  assert.equal(result.stdout.includes("broken json"), false);

  const rootCheck = checkById(doctor, "config-root");
  assert.equal(rootCheck.ok, false);
  assert.equal(rootCheck.level, "warning");
  assert.match(rootCheck.message, /does not match/);

  const gitIgnore = checkById(doctor, "storage-gitignore");
  assert.equal(gitIgnore.ok, false);
  assert.equal(gitIgnore.level, "warning");
  assert.match(gitIgnore.message, /missing/);

  const malformed = checkById(doctor, "storage-json");
  assert.equal(malformed.ok, false);
  assert.equal(malformed.level, "warning");
  assert.match(malformed.message, /tasks\/bad\.json/);

  const tempFiles = checkById(doctor, "storage-temp-files");
  assert.equal(tempFiles.ok, false);
  assert.equal(tempFiles.level, "warning");
  assert.match(tempFiles.message, /tasks\/partial\.tmp/);

  const integration = checkById(doctor, "integration-dedicated-integration");
  assert.equal(integration.ok, false);
  assert.equal(integration.level, "warning");
  assert.match(integration.message, /No dedicated integration exists for "My Custom Agent"/);
  assert.match(integration.message, /custom or unknown agents/);

  assert.equal(checkById(doctor, "prompt-capture").ok, true);
  assert.equal(checkById(doctor, "requirements-provider").ok, true);
  assert.equal(checkById(doctor, "authoring-provider").ok, true);

  result = await runCli(["doctor", "--json", "--agent", "My Custom Agent"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const withAgent = JSON.parse(result.stdout);
  assert.equal(checkById(withAgent, "integration-dedicated-integration").level, "warning");
  assert.equal(withAgent.ok, true);
});

test("doctor rejects symlinked or junctioned storage directories as an error", async (t) => {
  const cwd = await tempDir(t);
  const target = await tempDir(t, "veriqo-doctor-target-");
  const agentQa = join(cwd, ".agent-qa");
  await mkdir(agentQa, { recursive: true });
  for (const directory of projectDirectories) {
    if (directory === "tasks") continue;
    await mkdir(join(agentQa, directory), { recursive: true });
  }
  await writeProjectFile(cwd, ".agent-qa/.gitignore", agentQaIgnoreText);
  await writeProjectFile(
    cwd,
    ".agent-qa/config.json",
    `${JSON.stringify(doctorConfig(cwd), null, 2)}\n`,
  );
  await symlink(target, join(agentQa, "tasks"), process.platform === "win32" ? "junction" : "dir");

  const result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, false);
  const tasks = checkById(doctor, "storage-tasks");
  assert.equal(tasks.level, "error");
  assert.equal(tasks.ok, false);
  assert.match(tasks.message, /symbolic link or junction/);
  assert.equal(tasks.details.symlink, true);
  const links = checkById(doctor, "storage-links");
  assert.equal(links.level, "error");
  assert.match(links.message, /\.agent-qa\/tasks/);
  assert.deepEqual(await readdir(target), []);
  assert.equal(await lstat(join(agentQa, "tasks")).then((info) => info.isSymbolicLink()), true);
});

test("doctor checks provider key presence without network calls or secret exposure", async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "doctor must not call providers" }));
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1beta`;
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  });

  const cwd = await createDoctorProject(t, {
    requirementsExtraction: {
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      providers: { gemini: { endpoint } },
    },
    verificationAuthoring: {
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      providers: { gemini: { endpoint } },
    },
  });

  const withoutKey = await collectDoctorResult({ cwd, env: {} });
  for (const id of ["requirements-provider", "authoring-provider"]) {
    const check = checkById(withoutKey, id);
    assert.equal(check.ok, false);
    assert.equal(check.level, "warning");
    assert.match(check.message, /GEMINI_API_KEY is not set/);
    assert.deepEqual(check.details.apiKey, { envVar: "GEMINI_API_KEY", set: false });
  }
  assert.equal(requests.length, 0);

  const secret = "super-secret-doctor-key";
  const withKey = await collectDoctorResult({ cwd, env: { GEMINI_API_KEY: secret } });
  for (const id of ["requirements-provider", "authoring-provider"]) {
    const check = checkById(withKey, id);
    assert.equal(check.ok, true);
    assert.equal(check.level, "info");
    assert.match(check.message, /GEMINI_API_KEY is set/);
    assert.deepEqual(check.details.apiKey, { envVar: "GEMINI_API_KEY", set: true });
  }
  assert.equal(JSON.stringify(withKey).includes(secret), false);
  assert.equal(requests.length, 0);

  let result = await runCli(["doctor", "--json"], cwd, { env: { GEMINI_API_KEY: secret } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.includes(secret), false);
  assert.equal(result.stderr.includes(secret), false);
  assert.match(result.stdout, /"envVar": "GEMINI_API_KEY"/);
  assert.match(result.stdout, /"set": true/);
  const doctor = JSON.parse(result.stdout);
  assert.equal(checkById(doctor, "requirements-provider").ok, true);
  assert.equal(checkById(doctor, "authoring-provider").ok, true);
  assert.equal(requests.length, 0);

  result = await runCli(["doctor", "--json"], cwd, { env: { GEMINI_API_KEY: undefined } });
  assert.equal(result.status, 0, result.stderr);
  const noKeyDoctor = JSON.parse(result.stdout);
  assert.equal(checkById(noKeyDoctor, "requirements-provider").level, "warning");
  assert.match(checkById(noKeyDoctor, "requirements-provider").message, /GEMINI_API_KEY is not set/);
  assert.equal(requests.length, 0);
});

test("doctor never reads through a linked storage root and reports no external data", async (t) => {
  const cwd = await tempDir(t);
  const external = await tempDir(t, "veriqo-doctor-external-");
  await writeProjectFile(
    external,
    "config.json",
    `${JSON.stringify(
      doctorConfig(cwd, {
        project: { name: "EXTERNAL-CONFIG-NAME", root: resolve(cwd), setup: {} },
        codingAgent: { name: "EXTERNAL-AGENT-NAME", source: "user" },
        requirementsExtraction: {
          provider: "ollama",
          model: "EXTERNAL-MODEL",
          providers: { ollama: { endpoint: "http://localhost:11434/api?token=ENDPOINT-SECRET" } },
        },
      }),
      null,
      2,
    )}\n`,
  );
  await writeProjectFile(external, "tasks/EXTERNAL-PROMPT-NAME.json", "{broken external json");
  await writeProjectFile(
    external,
    ".gitignore",
    `# EXTERNAL-GITIGNORE-MARKER\n${agentQaIgnoreText}`,
  );
  await symlink(
    external,
    join(cwd, ".agent-qa"),
    process.platform === "win32" ? "junction" : "dir",
  );

  for (const args of [["doctor", "--json"], ["doctor"]]) {
    const result = await runCli(args, cwd);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    for (const marker of [
      "EXTERNAL-CONFIG-NAME",
      "EXTERNAL-AGENT-NAME",
      "EXTERNAL-MODEL",
      "EXTERNAL-PROMPT-NAME.json",
      "EXTERNAL-GITIGNORE-MARKER",
      "ENDPOINT-SECRET",
      "broken external json",
    ]) {
      assert.equal(result.stdout.includes(marker), false, `${args.join(" ")} leaked ${marker}`);
    }
    if (args.includes("--json")) {
      const doctor = JSON.parse(result.stdout);
      assert.equal(doctor.ok, false);
      assert.equal(doctor.project.name, basename(cwd));
      assert.equal(doctor.project.initialized, false);
      assert.equal(checkById(doctor, "configuration").level, "error");
      assert.match(checkById(doctor, "configuration").message, /symbolic link or junction/);
      const rootCheck = checkById(doctor, "storage-root");
      assert.equal(rootCheck.level, "error");
      assert.equal(rootCheck.details.symlink, true);
      const links = checkById(doctor, "storage-links");
      assert.equal(links.ok, false);
      assert.equal(links.level, "error");
      assert.match(links.message, /symbolic link or junction: \.agent-qa/);
      assert.deepEqual(links.details.paths, [".agent-qa"]);
      const gitIgnore = checkById(doctor, "storage-gitignore");
      assert.equal(gitIgnore.level, "error");
      assert.match(gitIgnore.message, /not checked/);
      const jsonCheck = checkById(doctor, "storage-json");
      assert.equal(jsonCheck.ok, false);
      assert.match(jsonCheck.message, /not checked/);
      assert.equal(checkById(doctor, "storage-temp-files").ok, false);
      for (const directory of projectDirectories) {
        const check = checkById(doctor, `storage-${directory}`);
        assert.equal(check.level, "error", directory);
        assert.equal(check.details.checked, false, directory);
      }
    }
  }
  const integrationResult = await runCli(["integrations", "doctor", "--json"], cwd);
  assert.equal(integrationResult.status, 1);
  assert.equal(integrationResult.stderr, "");
  for (const marker of [
    "EXTERNAL-CONFIG-NAME",
    "EXTERNAL-AGENT-NAME",
    "EXTERNAL-MODEL",
    "EXTERNAL-PROMPT-NAME.json",
    "ENDPOINT-SECRET",
  ]) {
    assert.equal(integrationResult.stdout.includes(marker), false, marker);
  }
  const integrationDoctor = JSON.parse(integrationResult.stdout);
  const integrationConfiguration = integrationDoctor.checks.find(
    (check) => check.id === "configuration",
  );
  assert.ok(integrationConfiguration);
  assert.match(integrationConfiguration.message, /symbolic link or junction/);
  assert.equal(
    await readFile(join(external, "tasks", "EXTERNAL-PROMPT-NAME.json"), "utf8"),
    "{broken external json",
  );
});

test("doctor rejects linked config and gitignore files before reading them", async (t) => {
  const cwd = await createDoctorProject(t);
  const external = await tempDir(t, "veriqo-doctor-files-");
  const externalConfig = join(external, "external-config.json");
  const externalIgnore = join(external, "external-gitignore");
  await writeFile(
    externalConfig,
    `${JSON.stringify(
      doctorConfig(cwd, {
        project: { name: "EXTERNAL-CONFIG-NAME", root: resolve(cwd), setup: {} },
        requirementsExtraction: {
          provider: "gemini",
          model: "EXTERNAL-MODEL",
          providers: { gemini: { endpoint: "https://user:TOPSECRET@example.test/v1" } },
        },
      }),
      null,
      2,
    )}\n`,
  );
  await writeFile(externalIgnore, `# EXTERNAL-GITIGNORE-MARKER\n${agentQaIgnoreText}`);
  await rm(join(cwd, ".agent-qa", "config.json"));
  await rm(join(cwd, ".agent-qa", ".gitignore"));
  try {
    await symlink(externalConfig, join(cwd, ".agent-qa", "config.json"), "file");
    await symlink(externalIgnore, join(cwd, ".agent-qa", ".gitignore"), "file");
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "UNKNOWN"].includes(error.code)
    ) {
      t.skip(
        `File symlinks are unavailable on Windows without Developer Mode or symlink privilege (${error.code}). Directory junction tests still run.`,
      );
      return;
    }
    throw error;
  }

  const result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  for (const marker of [
    "EXTERNAL-CONFIG-NAME",
    "EXTERNAL-MODEL",
    "EXTERNAL-GITIGNORE-MARKER",
    "TOPSECRET",
  ]) {
    assert.equal(result.stdout.includes(marker), false, marker);
  }
  const doctor = JSON.parse(result.stdout);
  assert.equal(doctor.project.name, basename(cwd));
  assert.equal(doctor.project.initialized, false);
  assert.equal(checkById(doctor, "storage-root").ok, true);
  const configuration = checkById(doctor, "configuration");
  assert.equal(configuration.level, "error");
  assert.match(configuration.message, /not a regular file/);
  const links = checkById(doctor, "storage-links");
  assert.equal(links.ok, false);
  assert.equal(links.level, "error");
  assert.ok(links.details.paths.includes(".agent-qa/config.json"));
  assert.ok(links.details.paths.includes(".agent-qa/.gitignore"));
  const gitIgnore = checkById(doctor, "storage-gitignore");
  assert.equal(gitIgnore.level, "error");
  assert.match(gitIgnore.message, /not a regular file/);
  const integrationResult = await runCli(["integrations", "doctor", "--json"], cwd);
  assert.equal(integrationResult.status, 1);
  assert.equal(integrationResult.stderr, "");
  assert.equal(integrationResult.stdout.includes("EXTERNAL-CONFIG-NAME"), false);
  assert.equal(integrationResult.stdout.includes("TOPSECRET"), false);
  const integrationDoctor = JSON.parse(integrationResult.stdout);
  assert.match(
    integrationDoctor.checks.find((check) => check.id === "configuration").message,
    /not a regular file/,
  );
  assert.equal(await readFile(externalConfig, "utf8").then((text) => text.includes("TOPSECRET")), true);
});

test("doctor treats missing required storage directories as errors", async (t) => {
  const cwd = await createDoctorProject(t);
  await rm(join(cwd, ".agent-qa", "tasks"), { recursive: true, force: true });

  const result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const doctor = JSON.parse(result.stdout);
  assert.equal(doctor.ok, false);
  assert.equal(checkById(doctor, "storage-root").ok, true);
  const tasks = checkById(doctor, "storage-tasks");
  assert.equal(tasks.ok, false);
  assert.equal(tasks.level, "error");
  assert.match(tasks.message, /missing/);
  assert.ok(doctor.summary.errors >= 1);
});

test("doctor reports malformed provider configuration and redacts endpoint credentials", async (t) => {
  const cwd = await createDoctorProject(t, {
    requirementsExtraction: {
      provider: "ollama",
      model: "qwen-test",
      providers: { ollama: { endpoint: "https://user:TOPSECRET@[" } },
    },
    verificationAuthoring: {
      provider: "ollama",
      model: "qwen-test",
      providers: {
        ollama: {
          endpoint: "https://alice:password@example.test:8443/v1?token=ENDPOINT-SECRET#fragment",
        },
      },
    },
  });

  let result = await runCli(["doctor", "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  for (const secret of ["TOPSECRET", "ENDPOINT-SECRET", "alice", "password", "fragment"]) {
    assert.equal(result.stdout.includes(secret), false, secret);
    assert.equal(result.stderr.includes(secret), false, secret);
  }
  let doctor = JSON.parse(result.stdout);
  const requirements = checkById(doctor, "requirements-provider");
  assert.equal(requirements.level, "error");
  assert.match(requirements.message, /not a valid URL/);
  assert.equal(requirements.details.endpoint, "invalid endpoint");
  const authoring = checkById(doctor, "authoring-provider");
  assert.equal(authoring.level, "error");
  assert.match(authoring.message, /contains credentials/);
  assert.equal(authoring.details.endpoint, "https://example.test:8443/v1");

  const malformed = await createDoctorProject(t, {
    requirementsExtraction: { provider: 42, model: ["broken"], providers: null },
    verificationAuthoring: { provider: "unknown-provider", model: "x" },
  });
  result = await runCli(["doctor", "--json"], malformed);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  doctor = JSON.parse(result.stdout);
  const malformedRequirements = checkById(doctor, "requirements-provider");
  assert.equal(malformedRequirements.level, "warning");
  assert.match(malformedRequirements.message, /not configured/);
  const malformedAuthoring = checkById(doctor, "authoring-provider");
  assert.equal(malformedAuthoring.level, "error");
  assert.match(malformedAuthoring.message, /Unknown Verification authoring AI provider/);
});
