import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readProjectConfig, writeProjectConfig } from "../src/config.js";
import { ensureProjectDirectories } from "../src/init.js";
import claudeCodeAdapter from "../src/integrations/adapters/claude-code.js";
import cursorAdapter from "../src/integrations/adapters/cursor.js";
import geminiCliAdapter from "../src/integrations/adapters/gemini-cli.js";
import googleAntigravityAdapter from "../src/integrations/adapters/google-antigravity.js";
import openaiCodexAdapter from "../src/integrations/adapters/openai-codex.js";
import { EVENT_TYPES, createEvent, storeEvent } from "../src/integrations/events.js";
import { saveRequirementSet } from "../src/requirements/store.js";
import {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_WAIT_MS,
  createDirectoryExclusive,
  ensureSafeDirectory,
  removeDirectorySafe,
  removeFileSafe,
  storageLockPath,
  withStorageLock,
  writeFileAtomic,
  writeFileExclusive,
} from "../src/storage/safe-storage.js";
import {
  associateEventWithTask,
  associateExistingEvents,
  readTask,
  recordPrompt,
  listTasks,
} from "../src/tasks/store.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const safeStorageUrl = new URL("../src/storage/safe-storage.js", import.meta.url).href;

const adapters = [
  { id: "claude-code", root: ".claude", adapter: claudeCodeAdapter, script: ".claude/hooks/agent-qa-claude-code.mjs" },
  { id: "openai-codex", root: ".codex", adapter: openaiCodexAdapter, script: ".codex/hooks/agent-qa-codex.mjs" },
  { id: "cursor", root: ".cursor", adapter: cursorAdapter, script: ".cursor/hooks/agent-qa-cursor.mjs" },
  { id: "gemini-cli", root: ".gemini", adapter: geminiCliAdapter, script: ".gemini/hooks/agent-qa-gemini-cli.mjs" },
  { id: "google-antigravity", root: ".agents", adapter: googleAntigravityAdapter, script: ".agents/hooks/agent-qa-antigravity.mjs" },
];

async function tempDir(t, prefix = "veriqo-storage-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function lockArtifactPaths(lockPath) {
  const directory = dirname(lockPath);
  const base = basename(lockPath);
  let files;
  try {
    files = await readdir(directory);
  } catch {
    return [];
  }
  return files
    .filter(
      (file) =>
        file === base ||
        file === `${base}.guard` ||
        file.startsWith(`${base}.ticket-`) ||
        file.startsWith(`${base}.choosing-`),
    )
    .sort()
    .map((file) => join(directory, file));
}

async function writeConfig(cwd, overrides = {}) {
  const directory = join(cwd, ".agent-qa");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const config = {
    schemaVersion: 1,
    project: { name: "Storage Test", root: cwd, directory: cwd },
    codingAgent: { name: "OpenAI Codex", id: "openai-codex" },
    developmentServer: { command: null, source: "not provided" },
    ...overrides,
  };
  await writeFile(join(directory, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

async function readJsonDirectory(cwd, folder) {
  const directory = join(cwd, ".agent-qa", folder);
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const file of files.sort()) {
    if (!file.endsWith(".json")) continue;
    const text = await readFile(join(directory, file), "utf8");
    entries.push({ file, text, data: JSON.parse(text) });
  }
  return entries;
}

async function createDirectoryLink(target, linkPath, t) {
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

async function tryCreateFileLink(target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await symlink(resolve(target), linkPath, process.platform === "win32" ? "file" : undefined);
    return null;
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "UNKNOWN"].includes(error.code)
    ) {
      return error.code;
    }
    throw error;
  }
}

async function createFileLink(target, linkPath, t) {
  const unavailable = await tryCreateFileLink(target, linkPath);
  if (!unavailable) return true;
  t.skip(
    `File symlinks are unavailable on Windows without Developer Mode or symlink privilege (${unavailable}). Directory junction tests still run.`,
  );
  return false;
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function runHook(scriptPath, cwd, payload, options = {}) {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    input: options.rawInput ?? JSON.stringify(payload),
    env: { ...process.env, ...(options.env ?? {}) },
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function spawnHook(scriptPath, cwd, payload) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("atomic replacement keeps the old file on simulated failures and recovers from stray temp files", async (t) => {
  const cwd = await tempDir(t);
  const target = join(cwd, ".agent-qa", "state.json");
  await writeFileAtomic(cwd, target, '{"version":1}\n');

  const staleTemp = join(dirname(target), ".state.json.99999-stale.tmp");
  await writeFile(staleTemp, '{"partial":', "utf8");
  assert.equal(await readFile(target, "utf8"), '{"version":1}\n');

  await assert.rejects(
    () =>
      writeFileAtomic(cwd, target, '{"version":2}\n', {
        hooks: {
          beforeRename() {
            throw new Error("simulated write failure");
          },
        },
      }),
    /simulated write failure/,
  );
  assert.equal(await readFile(target, "utf8"), '{"version":1}\n');
  const afterFailure = await readdir(dirname(target));
  assert.equal(
    afterFailure.filter((name) => name.includes(`.${process.pid}.`) && name.endsWith(".tmp")).length,
    0,
  );

  await assert.rejects(
    () =>
      writeFileAtomic(cwd, target, '{"version":3}\n', {
        hooks: {
          afterWrite() {
            throw new Error("simulated interruption");
          },
        },
      }),
    /simulated interruption/,
  );
  assert.equal(await readFile(target, "utf8"), '{"version":1}\n');

  await writeFileAtomic(cwd, target, '{"version":4}\n');
  assert.equal(await readFile(target, "utf8"), '{"version":4}\n');
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { version: 4 });
  await removeFileSafe(cwd, staleTemp);
});

test("post-rename directory sync failure resolves as committed with a durability warning", async (t) => {
  const cwd = await tempDir(t);
  const target = join(cwd, ".agent-qa", "sync-warning.json");
  const first = await writeFileAtomic(cwd, target, '{"version":1}\n');
  assert.deepEqual(first, { path: target, committed: true, warning: null });

  const syncFailure = Object.assign(new Error("simulated directory sync failure"), { code: "EIO" });
  let syncCalls = 0;
  const warned = await writeFileAtomic(cwd, target, '{"version":2}\n', {
    hooks: {
      beforeDirectorySync({ parentPath, targetPath }) {
        syncCalls += 1;
        assert.equal(parentPath, dirname(target));
        assert.equal(targetPath, target);
        throw syncFailure;
      },
    },
  });
  assert.equal(syncCalls, 1);
  assert.equal(warned.path, target);
  assert.equal(warned.committed, true);
  assert.equal(warned.warning.code, "STORAGE_DURABILITY_WARNING");
  assert.equal(warned.warning.cause, syncFailure);
  assert.match(warned.warning.message, /Committed/);
  assert.match(warned.warning.message, /may not survive/);
  assert.equal(await readFile(target, "utf8"), '{"version":2}\n');
  assert.deepEqual(
    (await readdir(dirname(target))).filter((name) => name.endsWith(".tmp")),
    [],
  );

  const commitFailure = Object.assign(new Error("simulated rename failure"), { code: "EIO" });
  await assert.rejects(
    () =>
      writeFileAtomic(cwd, target, '{"version":3}\n', {
        hooks: {
          beforeRename() {
            throw commitFailure;
          },
        },
      }),
    (error) => error === commitFailure,
  );
  assert.equal(await readFile(target, "utf8"), '{"version":2}\n');
});

test("exclusive writes are atomic under collisions and concurrent attempts", async (t) => {
  const cwd = await tempDir(t);
  const target = join(cwd, ".agent-qa", "tasks", "task-concurrent.json");

  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, index) => writeFileExclusive(cwd, target, `{"winner":${index}}\n`)),
  );
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  const rejected = results.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 7);
  for (const entry of rejected) {
    assert.equal(entry.reason.code, "EEXIST");
  }
  const content = await readFile(target, "utf8");
  assert.ok(Number.isInteger(JSON.parse(content).winner));
  for (const entry of fulfilled) {
    assert.equal(entry.value.path, target);
    assert.equal(entry.value.committed, true);
    assert.equal(entry.value.warning, null);
  }
  await assert.rejects(
    () => writeFileExclusive(cwd, target, '{"winner":99}\n'),
    (error) => error.code === "EEXIST",
  );
  assert.equal(await readFile(target, "utf8"), content);
  const leftovers = (await readdir(dirname(target))).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test(
  "new private storage uses 0700 directories and 0600 files and preserves existing modes",
  { skip: process.platform === "win32" ? "POSIX permission bits are not supported on Windows." : false },
  async (t) => {
    const cwd = await tempDir(t);
    const nested = join(cwd, ".agent-qa", "nested");
    await ensureSafeDirectory(cwd, nested);
    const rootMode = (await stat(join(cwd, ".agent-qa"))).mode & 0o777;
    const nestedMode = (await stat(nested)).mode & 0o777;
    assert.equal(rootMode, 0o700);
    assert.equal(nestedMode, 0o700);

    const target = join(nested, "state.json");
    await writeFileAtomic(cwd, target, '{"new":true}\n');
    assert.equal((await stat(target)).mode & 0o777, 0o600);

    const exclusive = join(nested, "exclusive.json");
    await writeFileExclusive(cwd, exclusive, '{"exclusive":true}\n');
    assert.equal((await stat(exclusive)).mode & 0o777, 0o600);

    await chmod(target, 0o640);
    await chmod(nested, 0o750);
    await writeFileAtomic(cwd, target, '{"updated":true}\n');
    assert.equal((await stat(target)).mode & 0o777, 0o640);
    await ensureSafeDirectory(cwd, nested);
    assert.equal((await stat(nested)).mode & 0o777, 0o750);

    const other = await tempDir(t);
    const configPath = join(other, ".agent-qa", "config.json");
    await writeFileAtomic(other, configPath, '{"one":1}\n');
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    await chmod(configPath, 0o644);
    await writeProjectConfig(other, { schemaVersion: 1, custom: true });
    assert.equal((await stat(configPath)).mode & 0o777, 0o644);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      schemaVersion: 1,
      custom: true,
    });

    const lockPath = join(cwd, "private-lock.lock");
    let checkedLockMode = false;
    await withStorageLock(
      cwd,
      async () => {
        assert.equal((await stat(lockPath)).mode & 0o777, 0o600);
        const files = await readdir(cwd);
        for (const file of files) {
          if (
            file.startsWith("private-lock.lock.ticket-") ||
            file.startsWith("private-lock.lock.choosing-")
          ) {
            assert.equal((await stat(join(cwd, file))).mode & 0o777, 0o600);
          }
        }
        checkedLockMode = true;
      },
      { lockPath, waitMs: 1000, pollMs: 10 },
    );
    assert.equal(checkedLockMode, true);
  },
);

test("storage writes reject symlink parents, symlink targets, and lexical escapes", async (t) => {
  const cwd = await tempDir(t);
  const outside = await tempDir(t, "veriqo-outside-");

  const outsideKeep = join(outside, "keep.txt");
  await writeFile(outsideKeep, "keep-outside", "utf8");

  const nestedParentCwd = await tempDir(t);
  await mkdir(join(nestedParentCwd, ".agent-qa"), { recursive: true });
  if (!(await createDirectoryLink(outside, join(nestedParentCwd, ".agent-qa", "tasks"), t))) return;
  await assert.rejects(
    () => writeFileAtomic(nestedParentCwd, join(nestedParentCwd, ".agent-qa", "tasks", "task-x.json"), "{}\n"),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  assert.equal(await pathExists(join(outside, "task-x.json")), false);
  assert.equal(await readFile(outsideKeep, "utf8"), "keep-outside");

  const wholeStorageCwd = await tempDir(t);
  if (!(await createDirectoryLink(outside, join(wholeStorageCwd, ".agent-qa"), t))) return;
  await assert.rejects(
    () => writeFileAtomic(wholeStorageCwd, join(wholeStorageCwd, ".agent-qa", "config.json"), "{}\n"),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  assert.equal(await pathExists(join(outside, "config.json")), false);
  assert.equal(await readFile(outsideKeep, "utf8"), "keep-outside");

  const escapeTarget = join(outside, `escape-${randomUUID()}.txt`);
  await assert.rejects(
    () => writeFileAtomic(cwd, escapeTarget, "nope\n"),
    (error) => error.code === "STORAGE_PATH_ESCAPE",
  );
  assert.equal(await pathExists(escapeTarget), false);

  await assert.rejects(
    () => writeFileExclusive(cwd, join(cwd, "..", "..", `escape-${randomUUID()}.txt`), "nope\n"),
    (error) => error.code === "STORAGE_PATH_ESCAPE",
  );
});

test("storage writes reject existing file symlink targets without changing outside data", async (t) => {
  const cwd = await tempDir(t);
  const outside = await tempDir(t, "veriqo-outside-");
  await mkdir(join(cwd, ".agent-qa"), { recursive: true });
  const outsideTarget = join(outside, "config.json");
  await writeFile(outsideTarget, '{"outside":true}\n', "utf8");
  if (!(await createFileLink(outsideTarget, join(cwd, ".agent-qa", "config.json"), t))) return;

  await assert.rejects(
    () => writeFileAtomic(cwd, join(cwd, ".agent-qa", "config.json"), '{"inside":true}\n'),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  await assert.rejects(
    () => writeProjectConfig(cwd, { schemaVersion: 1, inside: true }),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  assert.equal(await readFile(outsideTarget, "utf8"), '{"outside":true}\n');
});

test(
  "config, requirement, verification, and event storage reject symlinked parent directories",
  async (t) => {
    const cwd = await tempDir(t);
    const outside = await tempDir(t, "veriqo-outside-");
    await writeConfig(cwd);

    if (!(await createDirectoryLink(outside, join(cwd, ".agent-qa", "requirements"), t))) return;
    await assert.rejects(
      () =>
        saveRequirementSet(cwd, {
          schemaVersion: 1,
          taskId: "task-symlink",
          version: 1,
          project: { name: "Test", directory: cwd },
          originalPrompt: "x",
          status: "draft",
          requirements: [],
          createdAt: new Date().toISOString(),
        }),
      (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
    );
    assert.deepEqual(await readdir(outside), []);

    const verificationCwd = await tempDir(t);
    const verificationOutside = await tempDir(t, "veriqo-outside-");
    await mkdir(join(verificationCwd, ".agent-qa"), { recursive: true });
    if (
      !(await createDirectoryLink(
        verificationOutside,
        join(verificationCwd, ".agent-qa", "verification-runs"),
        t,
      ))
    ) {
      return;
    }
    const { createRunDirectory } = await import("../src/verification/store.js");
    await assert.rejects(
      () => createRunDirectory(verificationCwd, "run-symlink-test"),
      (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
    );
    assert.deepEqual(await readdir(verificationOutside), []);

    const eventCwd = await tempDir(t);
    const eventOutside = await tempDir(t, "veriqo-outside-");
    await mkdir(join(eventCwd, ".agent-qa"), { recursive: true });
    if (!(await createDirectoryLink(eventOutside, join(eventCwd, ".agent-qa", "events"), t))) return;
    const event = createEvent({
      type: EVENT_TYPES.TURN_END,
      agent: "openai-codex",
      sessionId: "symlink-session",
      cwd: eventCwd,
      details: { hookEvent: "Stop" },
    });
    await assert.rejects(
      () => storeEvent({ cwd: eventCwd, event }),
      (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
    );
    assert.deepEqual(await readdir(eventOutside), []);
  },
);

test("all integration installs reject symlinked settings and hook directories", async (t) => {
  for (const caseData of adapters) {
    await t.test(caseData.id, async (t) => {
      const cwd = await tempDir(t);
      const outside = await tempDir(t, "veriqo-outside-");
      if (!(await createDirectoryLink(outside, join(cwd, caseData.root), t))) return;
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => ["STORAGE_SYMLINK_BLOCKED", "ENOENT"].includes(error.code),
      );
      assert.deepEqual(await readdir(outside), []);
    });
  }
});

test("integration settings and installed hook file symlink targets stay untouched", async (t) => {
  const cwd = await tempDir(t);
  const outside = await tempDir(t, "veriqo-outside-");
  await mkdir(join(cwd, ".claude"), { recursive: true });
  const settingsTarget = join(outside, "settings.json");
  await writeFile(settingsTarget, '{"outside":"keep"}\n', "utf8");
  if (!(await createFileLink(settingsTarget, join(cwd, ".claude", "settings.json"), t))) return;
  await assert.rejects(
    () => claudeCodeAdapter.install({ cwd }),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  assert.equal(await readFile(settingsTarget, "utf8"), '{"outside":"keep"}\n');

  const hookCwd = await tempDir(t);
  const hookOutside = await tempDir(t, "veriqo-outside-");
  const hookTarget = join(hookOutside, "agent-qa-codex.mjs");
  await writeFile(hookTarget, "// outside hook\n", "utf8");
  if (!(await createFileLink(hookTarget, join(hookCwd, ".codex", "hooks", "agent-qa-codex.mjs"), t))) {
    return;
  }
  await assert.rejects(
    () => openaiCodexAdapter.install({ cwd: hookCwd }),
    (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
  );
  assert.equal(await readFile(hookTarget, "utf8"), "// outside hook\n");
  assert.equal(await pathExists(join(hookCwd, ".codex", "hooks.json")), false);
});

test("storage lock rejects stale configuration mismatch and serializes contention with timeout", async (t) => {
  assert.ok(DEFAULT_LOCK_WAIT_MS > DEFAULT_LOCK_STALE_MS);
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const lockPath = join(lockHolder, "test.lock");
  t.after(() => rm(lockHolder, { recursive: true, force: true }));

  let releaseGate;
  const gate = new Promise((resolvePromise) => {
    releaseGate = resolvePromise;
  });
  let startedResolve;
  const started = new Promise((resolvePromise) => {
    startedResolve = resolvePromise;
  });
  const order = [];

  const first = withStorageLock(
    cwd,
    async () => {
      startedResolve();
      await gate;
      order.push("first");
      return "first";
    },
    { lockPath, waitMs: 1000, staleMs: 5000, pollMs: 10 },
  );
  await started;

  await assert.rejects(
    () =>
      withStorageLock(cwd, async () => "timeout", {
        lockPath,
        waitMs: 120,
        staleMs: 5000,
        pollMs: 10,
      }),
    (error) => error.code === "STORAGE_LOCK_TIMEOUT",
  );
  assert.equal(await pathExists(lockPath), true);

  const queued = withStorageLock(
    cwd,
    async () => {
      order.push("second");
      return "second";
    },
    { lockPath, waitMs: 2000, staleMs: 5000, pollMs: 10 },
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  releaseGate();
  assert.equal(await first, "first");
  assert.equal(await queued, "second");
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(await pathExists(lockPath), false);
});

test("stale locks with dead owners recover, while live fresh locks are never stolen", async (t) => {
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const lockPath = join(lockHolder, "recovery.lock");
  t.after(() => rm(lockHolder, { recursive: true, force: true }));

  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = Number.isInteger(dead.pid) && dead.pid > 0 ? dead.pid : 999999;
  await writeFile(
    lockPath,
    JSON.stringify({
      version: 1,
      token: "dead-token",
      pid: deadPid,
      hostname: hostname(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    "utf8",
  );
  const recovered = await withStorageLock(cwd, async () => "recovered", {
    lockPath,
    waitMs: 300,
    staleMs: 5000,
    pollMs: 10,
  });
  assert.equal(recovered, "recovered");
  assert.equal(await pathExists(lockPath), false);

  const liveToken = randomUUID();
  const liveText = JSON.stringify({
    version: 1,
    token: liveToken,
    pid: process.pid,
    hostname: hostname(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await writeFile(lockPath, liveText, "utf8");
  await assert.rejects(
    () =>
      withStorageLock(cwd, async () => "should-not-run", {
        lockPath,
        waitMs: 120,
        staleMs: 5000,
        pollMs: 10,
      }),
    (error) => error.code === "STORAGE_LOCK_TIMEOUT",
  );
  assert.equal(await readFile(lockPath, "utf8"), liveText);

  const oldTime = new Date(Date.now() - 10000);
  await utimes(lockPath, oldTime, oldTime);
  await assert.rejects(
    () =>
      withStorageLock(cwd, async () => "should-not-run", {
        lockPath,
        waitMs: 200,
        staleMs: 1000,
        pollMs: 10,
      }),
    (error) => error.code === "STORAGE_LOCK_TIMEOUT",
  );
  assert.equal(await readFile(lockPath, "utf8"), liveText);

  const remoteText = JSON.stringify({
    version: 1,
    token: "remote-old-token",
    pid: process.pid,
    hostname: "another-host.example",
    createdAt: Date.now() - 10000,
    updatedAt: Date.now() - 10000,
  });
  await writeFile(lockPath, remoteText, "utf8");
  await utimes(lockPath, oldTime, oldTime);
  const reclaimed = await withStorageLock(cwd, async () => "reclaimed", {
    lockPath,
    waitMs: 300,
    staleMs: 1000,
    pollMs: 10,
  });
  assert.equal(reclaimed, "reclaimed");
  assert.equal(await pathExists(lockPath), false);
});

test("releasing a lock cannot delete another owner's replacement lock", async (t) => {
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const lockPath = join(lockHolder, "ownership.lock");
  t.after(() => rm(lockHolder, { recursive: true, force: true }));

  let startedResolve;
  const started = new Promise((resolvePromise) => {
    startedResolve = resolvePromise;
  });
  let releaseGate;
  const gate = new Promise((resolvePromise) => {
    releaseGate = resolvePromise;
  });
  const first = withStorageLock(
    cwd,
    async () => {
      startedResolve();
      await gate;
      return "first";
    },
    { lockPath, waitMs: 1000, staleMs: 5000, pollMs: 10 },
  );
  await started;

  await unlink(lockPath);
  await writeFile(
    lockPath,
    JSON.stringify({
      version: 1,
      token: "replacement-token",
      pid: process.pid,
      hostname: hostname(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    "utf8",
  );
  releaseGate();
  assert.equal(await first, "first");
  assert.equal(await pathExists(lockPath), true);
  const remaining = JSON.parse(await readFile(lockPath, "utf8"));
  assert.equal(remaining.token, "replacement-token");
});

test("concurrent child processes serialize through the shared storage lock", async (t) => {
  const cwd = await tempDir(t);
  const workerPath = join(cwd, "worker.mjs");
  const counterPath = join(cwd, "counter.json");
  const lockPath = await storageLockPath(cwd);
  t.after(async () => {
    for (const artifact of await lockArtifactPaths(lockPath)) {
      await rm(artifact, { force: true });
    }
  });

  await writeFile(
    workerPath,
    `import { withStorageLock } from ${JSON.stringify(safeStorageUrl)};\n` +
      `import { readFile, writeFile } from "node:fs/promises";\n` +
      `const [cwd, counterPath] = process.argv.slice(2);\n` +
      `for (let index = 0; index < 3; index += 1) {\n` +
      `  await withStorageLock(cwd, async () => {\n` +
      `    let count = 0;\n` +
      `    try { count = JSON.parse(await readFile(counterPath, "utf8")).count; } catch {}\n` +
      `    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));\n` +
      `    await writeFile(counterPath, JSON.stringify({ count: count + 1 }));\n` +
      `  });\n` +
      `}\n`,
    "utf8",
  );

  const children = Array.from({ length: 5 }, () => {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [workerPath, cwd, counterPath], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`worker failed with ${code}: ${stderr}`));
        else resolvePromise();
      });
    });
  });
  await Promise.all(children);
  assert.deepEqual(JSON.parse(await readFile(counterPath, "utf8")), { count: 15 });
  assert.equal(await pathExists(lockPath), false);
});

test("manual task add aligns with automatic no-ID capture dedupe", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });

  await recordPrompt(cwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "manual-session",
    prompt: "Build a manual request",
    source: "automatic",
  });
  await storeEvent({
    cwd,
    event: createEvent({
      type: EVENT_TYPES.TURN_END,
      agent: "claude-code",
      sessionId: "manual-session",
      cwd,
      details: { hookEvent: "Stop" },
    }),
  });
  const taskAfterTurn = (await listTasks(cwd))[0];
  assert.equal(taskAfterTurn.status, "waiting");

  const duplicate = runCli(
    ["tasks", "add", "--session", "manual-session", "--agent", "Claude Code", "Build a manual request"],
    cwd,
  );
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.match(duplicate.stdout, /already saved/);
  let task = await readTask(cwd, taskAfterTurn.id);
  assert.equal(task.followUps.length, 0);
  assert.equal(task.status, "waiting");

  const noSessionFirst = runCli(["tasks", "add", "--agent", "Claude Code", "Repeated no-session prompt"], cwd);
  assert.equal(noSessionFirst.status, 0, noSessionFirst.stderr);
  const noSessionSecond = runCli(["tasks", "add", "--agent", "Claude Code", "Repeated no-session prompt"], cwd);
  assert.equal(noSessionSecond.status, 0, noSessionSecond.stderr);
  assert.match(noSessionSecond.stdout, /already saved/);
  const noSessionId = noSessionFirst.stdout.match(/task-[0-9a-f-]{36}/)?.[0];
  assert.ok(noSessionId);
  task = await readTask(cwd, noSessionId);
  assert.equal(task.followUps.length, 0);

  const distinct = runCli(["tasks", "add", "--agent", "Claude Code", "A genuinely new request"], cwd);
  assert.equal(distinct.status, 0, distinct.stderr);
  assert.doesNotMatch(distinct.stdout, /already saved/);
  assert.equal((await listTasks(cwd)).length, 3);
});

test("event processing deduplicates identified repeats without suppressing distinct events", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await recordPrompt(cwd, {
    agent: "openai-codex",
    agentName: "OpenAI Codex",
    sessionId: "event-session",
    prompt: "Event test",
    source: "automatic",
  });
  const task = (await listTasks(cwd))[0];
  const baseEvent = {
    schemaVersion: 1,
    type: EVENT_TYPES.TURN_END,
    agent: "openai-codex",
    sessionId: "event-session",
    cwd,
    timestamp: "2026-01-01T00:00:00.000Z",
    details: { hookEvent: "Stop", turnId: "turn-1" },
  };

  const [pathA, pathB] = await Promise.all([
    storeEvent({ cwd, event: { ...baseEvent, details: { hookEvent: "Stop", turnId: "turn-1" } } }),
    storeEvent({
      cwd,
      event: {
        ...baseEvent,
        timestamp: "2026-01-01T00:00:01.000Z",
        details: { hookEvent: "Stop", turnId: "turn-1" },
      },
    }),
  ]);
  assert.equal(pathA, pathB);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 1);
  assert.equal((await readTask(cwd, task.id)).events.length, 1);

  await storeEvent({
    cwd,
    event: { ...baseEvent, details: { hookEvent: "Stop", turnId: "turn-2" } },
  });
  assert.equal((await readJsonDirectory(cwd, "events")).length, 2);
  assert.equal((await readTask(cwd, task.id)).events.length, 2);

  await storeEvent({ cwd, event: { ...baseEvent, details: { hookEvent: "Stop" } } });
  await storeEvent({ cwd, event: { ...baseEvent, details: { hookEvent: "Stop" } } });
  assert.equal((await readJsonDirectory(cwd, "events")).length, 4);
  assert.equal((await readTask(cwd, task.id)).events.length, 4);

  await associateExistingEvents(cwd);
  await associateExistingEvents(cwd);
  assert.equal((await readTask(cwd, task.id)).events.length, 4);

  const legacyCwd = await tempDir(t);
  await writeConfig(legacyCwd);
  await recordPrompt(legacyCwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "legacy-session",
    prompt: "Legacy events",
    source: "automatic",
  });
  const legacyTask = (await listTasks(legacyCwd))[0];
  const legacyEvent = {
    schemaVersion: 1,
    type: EVENT_TYPES.TURN_END,
    agent: "claude-code",
    sessionId: "legacy-session",
    cwd: legacyCwd,
    timestamp: "2026-01-01T00:00:00.000Z",
    details: { hookEvent: "Stop" },
  };
  const legacyDir = join(legacyCwd, ".agent-qa", "events");
  await mkdir(legacyDir, { recursive: true, mode: 0o700 });
  await writeFile(join(legacyDir, "legacy-a.json"), `${JSON.stringify(legacyEvent)}\n`, "utf8");
  await writeFile(join(legacyDir, "legacy-b.json"), `${JSON.stringify(legacyEvent)}\n`, "utf8");
  await associateExistingEvents(legacyCwd);
  await associateExistingEvents(legacyCwd);
  const updatedLegacyTask = await readTask(legacyCwd, legacyTask.id);
  assert.equal(updatedLegacyTask.events.length, 2);
  const legacyFiles = await readJsonDirectory(legacyCwd, "events");
  assert.equal(legacyFiles.every((entry) => entry.data.taskId === legacyTask.id), true);
});

test("concurrent duplicate hook events collapse to one record while distinct events are kept", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await openaiCodexAdapter.install({ cwd });
  const scriptPath = join(cwd, ".codex", "hooks", "agent-qa-codex.mjs");
  const sessionId = "concurrent-hook-session";
  await runHook(scriptPath, cwd, {
    hook_event_name: "UserPromptSubmit",
    session_id: sessionId,
    turn_id: "turn-prompt",
    cwd,
    prompt: "Concurrent duplicate test",
  });

  const completion = {
    hook_event_name: "Stop",
    session_id: sessionId,
    turn_id: "same-turn",
    cwd,
    prompt: "ignored",
  };
  const results = await Promise.all([
    spawnHook(scriptPath, cwd, completion),
    spawnHook(scriptPath, cwd, completion),
    spawnHook(scriptPath, cwd, completion),
  ]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 1);
  let task = (await listTasks(cwd))[0];
  assert.equal(task.events.length, 1);

  await runHook(scriptPath, cwd, { ...completion, turn_id: "different-turn" });
  assert.equal((await readJsonDirectory(cwd, "events")).length, 2);
  task = await readTask(cwd, task.id);
  assert.equal(task.events.length, 2);
});

test("hooks enforce stdin, prompt, and metadata limits without creating records and stay fail-open", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await openaiCodexAdapter.install({ cwd });
  await cursorAdapter.install({ cwd });
  const codexScript = join(cwd, ".codex", "hooks", "agent-qa-codex.mjs");
  const cursorScript = join(cwd, ".cursor", "hooks", "agent-qa-cursor.mjs");

  const oversizedPrompt = {
    hook_event_name: "UserPromptSubmit",
    session_id: "oversized-session",
    turn_id: "oversized-turn",
    cwd,
    prompt: "x".repeat(1024 * 1024),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedPrompt)) > 1024 * 1024);
  const oversizedResult = runHook(codexScript, cwd, oversizedPrompt);
  assert.equal(oversizedResult.stdout, "");
  assert.equal((await readJsonDirectory(cwd, "tasks")).length, 0);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);

  const oversizedCursor = runHook(cursorScript, cwd, {
    hook_event_name: "beforeSubmitPrompt",
    conversation_id: "oversized-cursor",
    generation_id: "g-1",
    workspace_roots: [cwd],
    prompt: "y".repeat(1024 * 1024),
  });
  assert.equal(JSON.parse(oversizedCursor.stdout).continue, true);
  assert.equal((await readJsonDirectory(cwd, "tasks")).length, 0);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);

  const oversizedEvent = {
    hook_event_name: "Stop",
    session_id: "oversized-event-session",
    turn_id: "turn-huge",
    cwd,
    padding: "z".repeat(1024 * 1024),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedEvent)) > 1024 * 1024);
  runHook(codexScript, cwd, oversizedEvent);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);

  runHook(codexScript, cwd, {
    hook_event_name: "UserPromptSubmit",
    session_id: "prompt-too-long",
    turn_id: "turn-long",
    cwd,
    prompt: "a".repeat(100001),
  });
  runHook(codexScript, cwd, {
    hook_event_name: "UserPromptSubmit",
    session_id: "s".repeat(257),
    turn_id: "turn-meta",
    cwd,
    prompt: "Metadata too long",
  });
  runHook(codexScript, cwd, {
    hook_event_name: "UserPromptSubmit",
    session_id: "bad-meta-type",
    turn_id: "turn-type",
    cwd,
    prompt: { text: "not a string" },
  });
  runHook(codexScript, cwd, null, { rawInput: "[]" });
  assert.equal((await readJsonDirectory(cwd, "tasks")).length, 0);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);

  const base = {
    hook_event_name: "UserPromptSubmit",
    session_id: "boundary-session",
    turn_id: "turn-boundary",
    cwd,
    prompt: "Boundary input",
  };
  const emptyPaddingLength = Buffer.byteLength(JSON.stringify({ ...base, padding: "" }));
  const allowedPayload = {
    ...base,
    padding: "p".repeat(1024 * 1024 - emptyPaddingLength),
  };
  assert.equal(Buffer.byteLength(JSON.stringify(allowedPayload)), 1024 * 1024);
  runHook(codexScript, cwd, allowedPayload);
  assert.equal((await readJsonDirectory(cwd, "tasks")).length, 1);

  const rejectedBase = {
    ...base,
    session_id: "boundary-session-over",
    turn_id: "turn-boundary-over",
    padding: "",
  };
  const rejectedPayload = {
    ...rejectedBase,
    padding: "p".repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(rejectedBase)) + 1),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(rejectedPayload)) > 1024 * 1024);
  runHook(codexScript, cwd, rejectedPayload);
  assert.equal((await readJsonDirectory(cwd, "tasks")).length, 1);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 0);

  const scriptText = await readFile(codexScript, "utf8");
  assert.doesNotMatch(scriptText, /from\s+["']\.\.?\//);
  assert.match(scriptText, /MAX_HOOK_INPUT_BYTES = 1024 \* 1024/);
  assert.match(scriptText, /const writeFileAtomic = writeAtomically/);
});

test("existing project data and configuration are retained across new writes", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { customSetting: { keep: true } });
  const legacyTaskText = '{"schemaVersion":1,"id":"task-legacy","marker":"keep-me"}\n';
  const legacyEventText = '{"schemaVersion":1,"type":"agent.turn-end","marker":"keep-event"}\n';
  const legacyRequirementText =
    '{"schemaVersion":1,"taskId":"task-legacy","version":1,"marker":"keep-requirement"}\n';
  await mkdir(join(cwd, ".agent-qa", "tasks"), { recursive: true });
  await mkdir(join(cwd, ".agent-qa", "events"), { recursive: true });
  await mkdir(join(cwd, ".agent-qa", "requirements"), { recursive: true });
  await writeFile(join(cwd, ".agent-qa", "tasks", "task-legacy.json"), legacyTaskText, "utf8");
  await writeFile(join(cwd, ".agent-qa", "events", "legacy-event.json"), legacyEventText, "utf8");
  await writeFile(
    join(cwd, ".agent-qa", "requirements", "task-legacy.v1.json"),
    legacyRequirementText,
    "utf8",
  );

  await ensureProjectDirectories(cwd);
  await writeProjectConfig(cwd, {
    ...(await readProjectConfig(cwd)),
    promptCapture: { enabled: true },
  });
  await recordPrompt(cwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "retention-session",
    prompt: "New prompt after upgrade",
    source: "automatic",
  });
  await storeEvent({
    cwd,
    event: createEvent({
      type: EVENT_TYPES.TURN_END,
      agent: "claude-code",
      sessionId: "retention-session",
      cwd,
      details: { hookEvent: "Stop" },
    }),
  });

  assert.equal(await readFile(join(cwd, ".agent-qa", "tasks", "task-legacy.json"), "utf8"), legacyTaskText);
  assert.equal(await readFile(join(cwd, ".agent-qa", "events", "legacy-event.json"), "utf8"), legacyEventText);
  assert.equal(
    await readFile(join(cwd, ".agent-qa", "requirements", "task-legacy.v1.json"), "utf8"),
    legacyRequirementText,
  );
  const config = await readProjectConfig(cwd);
  assert.deepEqual(config.customSetting, { keep: true });
  assert.equal(config.promptCapture.enabled, true);
  assert.equal((await listTasks(cwd)).length, 2);
});

test("stale guard records do not remove or replace another live lock owner", async (t) => {
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const counterPath = join(cwd, "counter.json");
  const lockPath = join(lockHolder, "guard-race.lock");
  const guardPath = `${lockPath}.guard`;
  t.after(() => rm(lockHolder, { recursive: true, force: true }));

  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = Number.isInteger(dead.pid) && dead.pid > 0 ? dead.pid : 999999;
  const oldTime = new Date(Date.now() - 60000);
  const staleGuardText = JSON.stringify({
    version: 1,
    token: "stale-guard-token",
    pid: deadPid,
    hostname: hostname(),
    createdAt: oldTime.getTime(),
  });
  const staleLockText = JSON.stringify({
    version: 1,
    token: "stale-lock-token",
    pid: deadPid,
    hostname: hostname(),
    createdAt: oldTime.getTime(),
    updatedAt: oldTime.getTime(),
  });
  await writeFile(guardPath, staleGuardText, "utf8");
  await utimes(guardPath, oldTime, oldTime);
  await writeFile(lockPath, staleLockText, "utf8");
  await utimes(lockPath, oldTime, oldTime);

  const workerPath = join(cwd, "guard-worker.mjs");
  await writeFile(
    workerPath,
    [
      `import { withStorageLock } from ${JSON.stringify(safeStorageUrl)};`,
      `import { readFile, writeFile } from "node:fs/promises";`,
      `const [cwd, lockPath, counterPath] = process.argv.slice(2);`,
      `for (let index = 0; index < 2; index += 1) {`,
      `  await withStorageLock(cwd, async () => {`,
      `    const first = JSON.parse(await readFile(lockPath, "utf8"));`,
      `    let count = 0;`,
      `    try { count = JSON.parse(await readFile(counterPath, "utf8")).count; } catch {}`,
      `    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));`,
      `    const second = JSON.parse(await readFile(lockPath, "utf8"));`,
      `    if (second.token !== first.token) throw new Error("marker replaced during action");`,
      `    await writeFile(counterPath, JSON.stringify({ count: count + 1 }));`,
      `  }, { lockPath, waitMs: 4000, staleMs: 200, pollMs: 10 });`,
      `}`,
    ].join("\n"),
    "utf8",
  );

  const children = Array.from({ length: 4 }, () => {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [workerPath, cwd, lockPath, counterPath], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`worker failed with ${code}: ${stderr}`));
        else resolvePromise();
      });
    });
  });
  await Promise.all(children);
  assert.deepEqual(JSON.parse(await readFile(counterPath, "utf8")), { count: 8 });
  assert.equal(await readFile(guardPath, "utf8"), staleGuardText);
  assert.equal(await pathExists(lockPath), false);
  assert.deepEqual(
    (await lockArtifactPaths(lockPath)).filter((path) => !path.endsWith(".guard")),
    [],
  );
});

test("lock keys canonicalize symlink aliases and Windows path variants", async (t) => {
  const cwd = await tempDir(t);
  const aliasParent = await tempDir(t);
  const alias = join(aliasParent, "project-alias");
  if (!(await createDirectoryLink(cwd, alias, t))) return;

  const realLockPath = await storageLockPath(cwd);
  assert.equal(await storageLockPath(alias), realLockPath);
  assert.equal(await storageLockPath(join(cwd, ".agent-qa", "..")), realLockPath);
  if (process.platform === "win32") {
    const lowerDrive = cwd.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
    const upperDrive = cwd.replace(/^[A-Za-z]:/, (drive) => drive.toUpperCase());
    assert.equal(await storageLockPath(lowerDrive), realLockPath);
    assert.equal(await storageLockPath(upperDrive), realLockPath);
  }
  t.after(async () => {
    for (const artifact of await lockArtifactPaths(realLockPath)) {
      await rm(artifact, { force: true });
    }
  });

  let releaseGate;
  const gate = new Promise((resolvePromise) => {
    releaseGate = resolvePromise;
  });
  let startedResolve;
  const started = new Promise((resolvePromise) => {
    startedResolve = resolvePromise;
  });
  const first = withStorageLock(cwd, async () => {
    startedResolve();
    await gate;
    return "first";
  });
  await started;
  await assert.rejects(
    () => withStorageLock(alias, async () => "blocked", { waitMs: 120, pollMs: 10 }),
    (error) => error.code === "STORAGE_LOCK_TIMEOUT",
  );
  releaseGate();
  assert.equal(await first, "first");
  assert.equal(await withStorageLock(alias, async () => "after", { waitMs: 1000, pollMs: 10 }), "after");
  assert.deepEqual(await lockArtifactPaths(realLockPath), []);
});

test("live lock owners keep ownership while their event loop is paused", async (t) => {
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const lockPath = join(lockHolder, "pause.lock");
  t.after(() => rm(lockHolder, { recursive: true, force: true }));
  const workerPath = join(cwd, "pause-worker.mjs");
  await writeFile(
    workerPath,
    [
      `import { withStorageLock } from ${JSON.stringify(safeStorageUrl)};`,
      `const [cwd, lockPath] = process.argv.slice(2);`,
      `const result = await withStorageLock(cwd, async () => {`,
      `  process.stdout.write("locked\\n");`,
      `  const end = Date.now() + 450;`,
      `  while (Date.now() < end) {}`,
      `  await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));`,
      `  return "ok";`,
      `}, { lockPath, waitMs: 1000, staleMs: 100, pollMs: 10 });`,
      `process.stdout.write("done:" + result + "\\n");`,
    ].join("\n"),
    "utf8",
  );
  const child = spawn(process.execPath, [workerPath, cwd, lockPath], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const locked = new Promise((resolvePromise, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("locked")) resolvePromise();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`pause worker failed with ${code}: ${stderr}`));
    });
  });
  await locked;
  await assert.rejects(
    () => withStorageLock(cwd, async () => "stolen", { lockPath, waitMs: 220, staleMs: 100, pollMs: 10 }),
    (error) => error.code === "STORAGE_LOCK_TIMEOUT",
  );
  const closeCode = await new Promise((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", resolvePromise);
  });
  assert.equal(closeCode, 0, stderr);
  assert.match(stdout, /done:ok/);
  assert.equal(await withStorageLock(cwd, async () => "after", { lockPath, waitMs: 1000, pollMs: 10 }), "after");
});

test("a process that loses lock ownership cannot continue protected writes", async (t) => {
  const cwd = await tempDir(t);
  const lockHolder = await tempDir(t);
  const lockPath = join(lockHolder, "fencing.lock");
  const targetPath = join(cwd, ".agent-qa", "fenced.json");
  t.after(() => rm(lockHolder, { recursive: true, force: true }));
  const workerPath = join(cwd, "fencing-worker.mjs");
  await writeFile(
    workerPath,
    [
      `import { withStorageLock, writeFileAtomic } from ${JSON.stringify(safeStorageUrl)};`,
      `import { createInterface } from "node:readline";`,
      `const [cwd, lockPath, targetPath] = process.argv.slice(2);`,
      `const rl = createInterface({ input: process.stdin });`,
      `const nextLine = () => new Promise((resolvePromise) => rl.once("line", resolvePromise));`,
      `await withStorageLock(cwd, async () => {`,
      `  process.stdout.write("locked\\n");`,
      `  await nextLine();`,
      `  try {`,
      `    await writeFileAtomic(cwd, targetPath, "{\\"child\\":true}\\n");`,
      `    process.stdout.write("wrote\\n");`,
      `  } catch (error) {`,
      `    process.stdout.write("error:" + (error.code ?? error.message) + "\\n");`,
      `  }`,
      `}, { lockPath, waitMs: 1000, staleMs: 5000, pollMs: 10 });`,
      `rl.close();`,
    ].join("\n"),
    "utf8",
  );
  const child = spawn(process.execPath, [workerPath, cwd, lockPath, targetPath], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const locked = new Promise((resolvePromise, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("locked")) resolvePromise();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
  });
  await locked;
  await unlink(lockPath);
  for (const artifact of await lockArtifactPaths(lockPath)) {
    if (artifact.includes(".ticket-")) await unlink(artifact);
  }
  await withStorageLock(
    cwd,
    async () => {
      await writeFileAtomic(cwd, targetPath, '{"owner":"replacement"}\n');
    },
    { lockPath, waitMs: 1000, staleMs: 5000, pollMs: 10 },
  );
  child.stdin.write("resume\n");
  const closeCode = await new Promise((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("close", resolvePromise);
  });
  assert.equal(closeCode, 0, stderr);
  assert.match(stdout, /error:STORAGE_LOCK_LOST/);
  assert.doesNotMatch(stdout, /wrote/);
  assert.equal(await readFile(targetPath, "utf8"), '{"owner":"replacement"}\n');
});

test("event association recovers after interrupted writes and repeated processing", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await recordPrompt(cwd, {
    agent: "openai-codex",
    agentName: "OpenAI Codex",
    sessionId: "recovery-session",
    prompt: "Recovery prompt",
    source: "automatic",
  });
  const task = (await listTasks(cwd))[0];
  const taskPath = join(cwd, ".agent-qa", "tasks", `${task.id}.json`);
  const event = createEvent({
    type: EVENT_TYPES.TURN_END,
    agent: "openai-codex",
    sessionId: "recovery-session",
    cwd,
    details: { hookEvent: "Stop", turnId: "recover-turn" },
  });
  const eventPath = await storeEvent({ cwd, event });
  assert.equal((await readTask(cwd, task.id)).events.length, 1);

  const damaged = JSON.parse(await readFile(taskPath, "utf8"));
  damaged.events = [];
  damaged.status = "active";
  await writeFile(taskPath, `${JSON.stringify(damaged, null, 2)}\n`, "utf8");
  await associateExistingEvents(cwd);
  let repaired = await readTask(cwd, task.id);
  assert.equal(repaired.events.length, 1);
  assert.equal(repaired.events[0].eventFile, basename(eventPath));
  assert.equal(repaired.status, "waiting");
  await associateExistingEvents(cwd);
  repaired = await readTask(cwd, task.id);
  assert.equal(repaired.events.length, 1);

  const damagedAgain = JSON.parse(await readFile(taskPath, "utf8"));
  damagedAgain.events = [];
  await writeFile(taskPath, `${JSON.stringify(damagedAgain, null, 2)}\n`, "utf8");
  const samePath = await storeEvent({
    cwd,
    event: { ...event, timestamp: "2026-01-02T00:00:00.000Z" },
  });
  assert.equal(samePath, eventPath);
  repaired = await readTask(cwd, task.id);
  assert.equal(repaired.events.length, 1);
  await associateEventWithTask(cwd, { ...event }, { eventFilePath: eventPath });
  assert.equal((await readTask(cwd, task.id)).events.length, 1);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 1);

  const legacyCwd = await tempDir(t);
  await writeConfig(legacyCwd, { promptCapture: { enabled: true } });
  await recordPrompt(legacyCwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "legacy-recovery",
    prompt: "Legacy recovery prompt",
    source: "automatic",
  });
  const legacyTask = (await listTasks(legacyCwd))[0];
  const legacyTime = "2026-02-01T00:00:00.000Z";
  const legacyTaskPath = join(legacyCwd, ".agent-qa", "tasks", `${legacyTask.id}.json`);
  const legacyTaskData = JSON.parse(await readFile(legacyTaskPath, "utf8"));
  legacyTaskData.events = [{ type: "agent.turn-end", timestamp: legacyTime, hookEvent: "Stop" }];
  legacyTaskData.status = "waiting";
  await writeFile(legacyTaskPath, `${JSON.stringify(legacyTaskData, null, 2)}\n`, "utf8");
  const legacyEventDir = join(legacyCwd, ".agent-qa", "events");
  await mkdir(legacyEventDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(legacyEventDir, "legacy-associated.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      type: EVENT_TYPES.TURN_END,
      agent: "claude-code",
      sessionId: "legacy-recovery",
      cwd: legacyCwd,
      timestamp: legacyTime,
      taskId: legacyTask.id,
      details: { hookEvent: "Stop" },
    })}\n`,
    "utf8",
  );
  await associateExistingEvents(legacyCwd);
  await associateExistingEvents(legacyCwd);
  const repairedLegacy = await readTask(legacyCwd, legacyTask.id);
  assert.equal(repairedLegacy.events.length, 1);
  assert.equal(repairedLegacy.events[0].eventFile, "legacy-associated.json");
});

test("exclusive writes report post-rename sync warnings for link and fallback commits", async (t) => {
  const cwd = await tempDir(t);
  const linkTarget = join(cwd, ".agent-qa", "exclusive-link-warning.json");
  const syncFailure = Object.assign(new Error("simulated directory sync failure"), { code: "EIO" });
  let linkSyncCalls = 0;
  const linkResult = await writeFileExclusive(cwd, linkTarget, '{"path":"link"}\n', {
    hooks: {
      beforeDirectorySync({ targetPath }) {
        linkSyncCalls += 1;
        assert.equal(targetPath, linkTarget);
        throw syncFailure;
      },
    },
  });
  assert.equal(linkSyncCalls, 1);
  assert.equal(linkResult.path, linkTarget);
  assert.equal(linkResult.committed, true);
  assert.equal(linkResult.warning.code, "STORAGE_DURABILITY_WARNING");
  assert.equal(linkResult.warning.cause, syncFailure);
  assert.equal(await readFile(linkTarget, "utf8"), '{"path":"link"}\n');

  await assert.rejects(
    () =>
      writeFileExclusive(cwd, linkTarget, '{"path":"retry"}\n', {
        hooks: {
          beforeDirectorySync() {
            throw new Error("a retry must not reach directory sync");
          },
        },
      }),
    (error) => error.code === "EEXIST",
  );
  assert.equal(await readFile(linkTarget, "utf8"), '{"path":"link"}\n');
  assert.deepEqual(
    (await readdir(dirname(linkTarget))).filter((name) => name.endsWith(".tmp")),
    [],
  );

  const fallbackTarget = join(cwd, ".agent-qa", "exclusive-fallback-warning.json");
  const fallbackSyncFailure = Object.assign(new Error("simulated fallback sync failure"), {
    code: "EIO",
  });
  let fallbackSyncCalls = 0;
  const fallbackResult = await writeFileExclusive(cwd, fallbackTarget, '{"path":"fallback"}\n', {
    hooks: {
      beforeLink() {
        throw Object.assign(new Error("hard links are unsupported"), { code: "EPERM" });
      },
      beforeDirectorySync({ targetPath }) {
        fallbackSyncCalls += 1;
        assert.equal(targetPath, fallbackTarget);
        throw fallbackSyncFailure;
      },
    },
  });
  assert.equal(fallbackSyncCalls, 1);
  assert.equal(fallbackResult.path, fallbackTarget);
  assert.equal(fallbackResult.committed, true);
  assert.equal(fallbackResult.warning.code, "STORAGE_DURABILITY_WARNING");
  assert.equal(fallbackResult.warning.cause, fallbackSyncFailure);
  assert.equal(await readFile(fallbackTarget, "utf8"), '{"path":"fallback"}\n');
  assert.deepEqual(
    (await readdir(dirname(fallbackTarget))).filter((name) => name.endsWith(".tmp")),
    [],
  );
  assert.deepEqual(await lockArtifactPaths(await storageLockPath(cwd)), []);
});

test("exclusive writes stay complete when hard links are unsupported or interrupted", async (t) => {
  const cwd = await tempDir(t);
  const target = join(cwd, ".agent-qa", "exclusive-fallback.json");
  const unsupportedLink = () => {
    throw Object.assign(new Error("hard links are unsupported"), { code: "EPERM" });
  };
  await assert.rejects(
    () =>
      writeFileExclusive(cwd, target, '{"value":1}\n', {
        hooks: {
          beforeLink: unsupportedLink,
          beforeFallbackCommit() {
            throw new Error("interrupted fallback");
          },
        },
      }),
    /interrupted fallback/,
  );
  assert.equal(await pathExists(target), false);
  const targetDir = dirname(target);
  assert.deepEqual(
    (await readdir(targetDir)).filter((name) => name.endsWith(".tmp")),
    [],
  );

  await writeFileExclusive(cwd, target, '{"value":2}\n', {
    hooks: { beforeLink: unsupportedLink },
  });
  assert.equal(await readFile(target, "utf8"), '{"value":2}\n');
  await assert.rejects(
    () =>
      writeFileExclusive(cwd, target, '{"value":3}\n', {
        hooks: { beforeLink: unsupportedLink },
      }),
    (error) => error.code === "EEXIST",
  );
  assert.equal(await readFile(target, "utf8"), '{"value":2}\n');
  assert.deepEqual(await lockArtifactPaths(await storageLockPath(cwd)), []);
});

test("directory swaps and symlink replacements are rejected during writes, creation, and removal", async (t) => {
  const outside = await tempDir(t, "veriqo-outside-");
  const outsideKeep = join(outside, "keep.txt");
  await writeFile(outsideKeep, "outside-keep", "utf8");
  const fixedLinkType = process.platform === "win32" ? "junction" : "dir";

  const probeCwd = await tempDir(t);
  const probe = join(probeCwd, "link-probe");
  if (!(await createDirectoryLink(outside, probe, t))) return;
  await unlink(probe);

  const cwd1 = await tempDir(t);
  const tasks1 = join(cwd1, ".agent-qa", "tasks");
  await mkdir(tasks1, { recursive: true });
  await assert.rejects(
    () =>
      writeFileAtomic(cwd1, join(tasks1, "task-race.json"), '{"race":1}\n', {
        hooks: {
          async beforeRename() {
            await rename(tasks1, join(cwd1, ".agent-qa", "tasks-original"));
            await symlink(resolve(outside), tasks1, fixedLinkType);
          },
        },
      }),
    (error) => ["STORAGE_SYMLINK_BLOCKED", "STORAGE_PATH_CHANGED"].includes(error.code),
  );
  assert.equal(await pathExists(join(outside, "task-race.json")), false);
  assert.equal(await readFile(outsideKeep, "utf8"), "outside-keep");

  const cwd2 = await tempDir(t);
  const tasks2 = join(cwd2, ".agent-qa", "tasks");
  await mkdir(tasks2, { recursive: true });
  await assert.rejects(
    () =>
      writeFileAtomic(cwd2, join(tasks2, "task-race-2.json"), '{"race":2}\n', {
        hooks: {
          async beforeWrite() {
            await rename(tasks2, join(cwd2, ".agent-qa", "tasks-original"));
            await symlink(resolve(outside), tasks2, fixedLinkType);
          },
        },
      }),
    (error) => ["STORAGE_SYMLINK_BLOCKED", "STORAGE_PATH_CHANGED"].includes(error.code),
  );
  assert.equal(await pathExists(join(outside, "task-race-2.json")), false);

  const fileProbeCwd = await tempDir(t);
  const fileProbe = join(fileProbeCwd, "file-link-probe");
  const fileLinkUnavailable = await tryCreateFileLink(outsideKeep, fileProbe);
  if (fileLinkUnavailable) {
    t.diagnostic(
      `File symlinks are unavailable on Windows without Developer Mode or symlink privilege (${fileLinkUnavailable}); file-link replacement check skipped while directory checks continue.`,
    );
  } else {
    await unlink(fileProbe);
    const cwd3 = await tempDir(t);
    const tasks3 = join(cwd3, ".agent-qa", "tasks");
    await mkdir(tasks3, { recursive: true });
    const target3 = join(tasks3, "task-race-3.json");
    const outsideTarget = join(outside, "outside-target.json");
    await writeFile(outsideTarget, '{"outside":true}\n', "utf8");
    await writeFileAtomic(cwd3, target3, '{"old":true}\n');
    await assert.rejects(
      () =>
        writeFileAtomic(cwd3, target3, '{"new":true}\n', {
          hooks: {
            async beforeRename() {
              await rename(target3, `${target3}.old`);
              await symlink(
                resolve(outsideTarget),
                target3,
                process.platform === "win32" ? "file" : undefined,
              );
            },
          },
        }),
      (error) => ["STORAGE_SYMLINK_BLOCKED", "STORAGE_PATH_CHANGED"].includes(error.code),
    );
    assert.equal(await readFile(outsideTarget, "utf8"), '{"outside":true}\n');
  }

  const cwd4 = await tempDir(t);
  const agentQa4 = join(cwd4, ".agent-qa");
  await mkdir(agentQa4, { recursive: true });
  const newDirectory = join(agentQa4, "new-directory");
  await assert.rejects(
    () =>
      createDirectoryExclusive(cwd4, newDirectory, {
        hooks: {
          async beforeMkdir({ path }) {
            if (path === newDirectory) {
              await rename(agentQa4, join(cwd4, ".agent-qa-original"));
              await symlink(resolve(outside), agentQa4, fixedLinkType);
            }
          },
        },
      }),
    (error) => ["STORAGE_SYMLINK_BLOCKED", "STORAGE_PATH_CHANGED"].includes(error.code),
  );
  assert.equal(await pathExists(join(outside, "new-directory")), false);

  const cwd5 = await tempDir(t);
  const tasks5 = join(cwd5, ".agent-qa", "tasks");
  await mkdir(tasks5, { recursive: true });
  const victim5 = join(tasks5, "victim.txt");
  await writeFile(victim5, "inside-victim", "utf8");
  const outsideVictim = join(outside, "victim.txt");
  await writeFile(outsideVictim, "outside-victim", "utf8");
  await assert.rejects(
    () =>
      removeFileSafe(cwd5, victim5, {
        hooks: {
          async beforeRemove() {
            await rename(tasks5, join(cwd5, ".agent-qa", "tasks-original"));
            await symlink(resolve(outside), tasks5, fixedLinkType);
          },
        },
      }),
    (error) => ["STORAGE_SYMLINK_BLOCKED", "STORAGE_PATH_CHANGED"].includes(error.code),
  );
  assert.equal(await readFile(outsideVictim, "utf8"), "outside-victim");

  const cwd6 = await tempDir(t);
  const cleanupDir = join(cwd6, ".agent-qa", "cleanup");
  const nestedDir = join(cleanupDir, "nested");
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(nestedDir, "inside.txt"), "inside-cleanup", "utf8");
  await removeDirectorySafe(cwd6, cleanupDir, {
    hooks: {
      async beforeRemoveEntry({ path }) {
        if (path === nestedDir) {
          await rename(nestedDir, join(outside, "moved-nested"));
          await symlink(resolve(outside), nestedDir, fixedLinkType);
        }
      },
    },
  });
  assert.equal(await pathExists(cleanupDir), false);
  assert.equal(await readFile(join(outside, "moved-nested", "inside.txt"), "utf8"), "inside-cleanup");
});

test("explicit event IDs stay distinct across agents while repeats stay idempotent", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await recordPrompt(cwd, {
    agent: "openai-codex",
    agentName: "OpenAI Codex",
    sessionId: "shared-event-session",
    prompt: "Codex prompt",
    source: "automatic",
  });
  await recordPrompt(cwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "shared-event-session",
    prompt: "Claude prompt",
    source: "automatic",
  });
  const base = {
    schemaVersion: 1,
    type: EVENT_TYPES.TURN_END,
    sessionId: "shared-event-session",
    cwd,
    timestamp: "2026-03-01T00:00:00.000Z",
    details: { hookEvent: "Stop", eventId: "shared-id" },
  };
  const codexEvent = { ...base, agent: "openai-codex" };
  const claudeEvent = { ...base, agent: "claude-code" };
  const [codexPath, claudePath] = await Promise.all([
    storeEvent({ cwd, event: codexEvent }),
    storeEvent({ cwd, event: claudeEvent }),
  ]);
  assert.notEqual(codexPath, claudePath);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 2);
  await storeEvent({ cwd, event: { ...codexEvent, timestamp: "2026-03-01T00:00:01.000Z" } });
  await storeEvent({ cwd, event: { ...claudeEvent, timestamp: "2026-03-01T00:00:01.000Z" } });
  assert.equal((await readJsonDirectory(cwd, "events")).length, 2);
  const tasks = await listTasks(cwd);
  assert.equal(tasks.find((task) => task.agent === "openai-codex").events.length, 1);
  assert.equal(tasks.find((task) => task.agent === "claude-code").events.length, 1);

  const sameAgentOtherType = {
    ...codexEvent,
    details: { hookEvent: "OtherHook", eventId: "shared-id" },
  };
  const otherPath = await storeEvent({ cwd, event: sameAgentOtherType });
  assert.ok(![codexPath, claudePath].includes(otherPath));
  assert.equal((await readJsonDirectory(cwd, "events")).length, 3);
});

test("malformed stored task IDs are ignored and task writes stay inside the task directory", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  const packagePath = join(cwd, "package.json");
  const packageText = '{"name":"keep-main-package"}\n';
  await writeFile(packagePath, packageText, "utf8");
  const configPath = join(cwd, ".agent-qa", "config.json");
  const configBefore = await readFile(configPath, "utf8");
  const tasksDir = join(cwd, ".agent-qa", "tasks");
  await mkdir(tasksDir, { recursive: true, mode: 0o700 });
  const malformedPath = join(tasksDir, "malformed.json");
  const malformedText = `${JSON.stringify({
    schemaVersion: 1,
    id: "../../package",
    project: { name: "malformed", directory: cwd },
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "main-malformed-session",
    status: "active",
    source: "automatic",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    originalPrompt: { id: "prompt-bad", text: "bad", timestamp: "2026-01-01T00:00:00.000Z" },
    followUps: [],
    dedupeKeys: [],
    events: [],
  })}\n`;
  await writeFile(malformedPath, malformedText, "utf8");

  const result = await recordPrompt(cwd, {
    agent: "claude-code",
    agentName: "Claude Code",
    sessionId: "main-malformed-session",
    prompt: "Valid main-runtime prompt",
    source: "automatic",
  });
  assert.equal(result.added, true);
  assert.notEqual(result.task.id, "../../package");
  assert.equal(await readFile(packagePath, "utf8"), packageText);
  assert.equal(await readFile(configPath, "utf8"), configBefore);
  assert.equal(await readFile(malformedPath, "utf8"), malformedText);
  assert.equal((await listTasks(cwd)).length, 1);

  const mismatchedPath = join(tasksDir, "task-mismatch.json");
  await writeFile(
    mismatchedPath,
    `${JSON.stringify({ schemaVersion: 1, id: "task-other", sessionId: "other-session" })}\n`,
    "utf8",
  );
  assert.equal(await readTask(cwd, "task-mismatch"), null);
  await assert.rejects(
    () =>
      writeFileAtomic(cwd, configPath, '{"bad":true}\n', {
        boundaryPath: tasksDir,
      }),
    (error) => error.code === "STORAGE_PATH_ESCAPE",
  );
  assert.equal(await readFile(configPath, "utf8"), configBefore);
});

test("standalone generated hooks reject malformed stored task IDs and repair interrupted events", async (t) => {
  const cwd = await tempDir(t);
  await writeConfig(cwd, { promptCapture: { enabled: true } });
  await openaiCodexAdapter.install({ cwd });
  const scriptPath = join(cwd, ".codex", "hooks", "agent-qa-codex.mjs");
  const packagePath = join(cwd, "package.json");
  const packageText = '{"name":"keep-package"}\n';
  await writeFile(packagePath, packageText, "utf8");
  const configPath = join(cwd, ".agent-qa", "config.json");
  const configBefore = await readFile(configPath, "utf8");
  const tasksDir = join(cwd, ".agent-qa", "tasks");
  await mkdir(tasksDir, { recursive: true, mode: 0o700 });
  const malformedPath = join(tasksDir, "malformed.json");
  const malformedText = `${JSON.stringify({
    schemaVersion: 1,
    id: "../../package",
    project: { name: "malformed", directory: cwd },
    agent: "openai-codex",
    agentName: "OpenAI Codex",
    sessionId: "hook-malformed-session",
    status: "active",
    source: "automatic",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    originalPrompt: { id: "prompt-bad", text: "bad", timestamp: "2026-01-01T00:00:00.000Z" },
    followUps: [],
    dedupeKeys: [],
    events: [],
  })}\n`;
  await writeFile(malformedPath, malformedText, "utf8");

  const sessionId = "hook-malformed-session";
  runHook(scriptPath, cwd, {
    hook_event_name: "UserPromptSubmit",
    session_id: sessionId,
    turn_id: "hook-turn",
    cwd,
    prompt: "Standalone hook safety",
  });
  assert.equal(await readFile(packagePath, "utf8"), packageText);
  assert.equal(await readFile(configPath, "utf8"), configBefore);
  assert.equal(await readFile(malformedPath, "utf8"), malformedText);
  assert.equal((await listTasks(cwd)).length, 1);

  const completion = {
    hook_event_name: "Stop",
    session_id: sessionId,
    turn_id: "hook-turn",
    cwd,
    prompt: "ignored",
  };
  runHook(scriptPath, cwd, completion);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 1);
  let task = (await listTasks(cwd))[0];
  assert.equal(task.events.length, 1);
  const taskPath = join(tasksDir, `${task.id}.json`);
  const damaged = JSON.parse(await readFile(taskPath, "utf8"));
  damaged.events = [];
  await writeFile(taskPath, `${JSON.stringify(damaged, null, 2)}\n`, "utf8");
  runHook(scriptPath, cwd, completion);
  assert.equal((await readJsonDirectory(cwd, "events")).length, 1);
  task = (await readTask(cwd, task.id));
  assert.equal(task.events.length, 1);
  assert.ok(task.events[0].eventFile);
});
