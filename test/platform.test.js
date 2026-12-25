import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.js";
import { listIntegrations } from "../src/integrations/index.js";
import {
  readStorageFile,
  storageLockPath,
  writeFileAtomic,
} from "../src/storage/safe-storage.js";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));
const WINDOWS_LINK_UNAVAILABLE_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "UNKNOWN"]);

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

async function tempDir(t, prefix = "veriqo-platform-") {
  const dir = await mkdtemp(join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createDirectoryLink(target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await symlink(resolve(target), linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    throw new Error(
      `Directory links and Windows junctions are required on supported platforms (${error.code}): ${linkPath}`,
      { cause: error },
    );
  }
}

async function createFileLinkOrReport(target, linkPath) {
  await mkdir(dirname(linkPath), { recursive: true });
  try {
    await symlink(resolve(target), linkPath, process.platform === "win32" ? "file" : undefined);
    return null;
  } catch (error) {
    if (process.platform === "win32" && WINDOWS_LINK_UNAVAILABLE_CODES.has(error.code)) {
      return error.code;
    }
    throw error;
  }
}

test("platform link capabilities are explicit and required directory links execute", async (t) => {
  const root = await tempDir(t);
  const targetDirectory = join(root, "target directory");
  const targetFile = join(root, "target file.txt");
  await mkdir(targetDirectory, { recursive: true });
  await writeFile(targetFile, "target content\n");
  t.diagnostic(`platform=${process.platform} arch=${process.arch} node=${process.version}`);

  const directoryLink = join(root, "directory-link");
  await createDirectoryLink(targetDirectory, directoryLink);
  assert.equal((await lstat(directoryLink)).isSymbolicLink(), true);
  await writeFile(join(directoryLink, "through-link.txt"), "linked write\n");
  assert.equal(await readFile(join(targetDirectory, "through-link.txt"), "utf8"), "linked write\n");
  t.diagnostic("directory links/junctions: available and executed");

  const fileLink = join(root, "file-link.txt");
  const fileLinkError = await createFileLinkOrReport(targetFile, fileLink);
  if (fileLinkError) {
    assert.equal(process.platform, "win32");
    t.diagnostic(
      `file symlinks: unavailable (${fileLinkError}); Windows without Developer Mode or symlink privilege skips only file-link tests`,
    );
  } else {
    assert.equal(await readFile(fileLink, "utf8"), "target content\n");
    t.diagnostic("file symlinks: available and executed");
  }

  const hardLink = join(root, "hard-link.txt");
  await link(targetFile, hardLink);
  assert.equal((await lstat(hardLink)).nlink, 2);
  assert.equal(await readFile(hardLink, "utf8"), "target content\n");
  t.diagnostic("hard links: available and executed");
});

test("paths with spaces and Unicode work for setup, storage, and locks", async (t) => {
  const root = await tempDir(t);
  const project = join(root, "project space", "caf\u00e9 \u5de5\u4f5c \u30c6\u30b9\u30c8");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, "package.json"),
    `${JSON.stringify({ name: "unicode-path-app", version: "1.0.0" }, null, 2)}\n`,
  );
  await writeFile(join(project, "README.md"), "# Unicode Path App\n");

  const directLock = await storageLockPath(project);
  assert.equal(await storageLockPath(await realpath(project)), directLock);

  const setup = await runCli(["setup", "--agent", "My Custom Agent", "--enable-prompt-capture", "--json"], project);
  assert.equal(setup.status, 0, setup.stderr);
  const config = JSON.parse(await readFile(join(project, ".agent-qa", "config.json"), "utf8"));
  assert.equal(config.project.root, resolve(project));

  const notePath = join(project, ".agent-qa", "unicode-note.json");
  await writeFileAtomic(project, notePath, '{"ok":true}\n');
  assert.equal(
    await readStorageFile(project, notePath, { encoding: "utf8" }),
    '{"ok":true}\n',
  );

  const spawned = spawnSync(
    process.execPath,
    [
      cliPath,
      "tasks",
      "add",
      "--agent",
      "My Custom Agent",
      "--session",
      "unicode-session",
      "Build a caf\u00e9 workspace.",
    ],
    { cwd: project, encoding: "utf8" },
  );
  assert.equal(spawned.status, 0, spawned.stderr);
  const taskFiles = (await readdir(join(project, ".agent-qa", "tasks"))).filter((name) =>
    name.endsWith(".json"),
  );
  assert.equal(taskFiles.length, 1);
});

test(
  "Windows path normalization matches drive-letter, separator, and verbatim forms",
  {
    skip:
      process.platform !== "win32"
        ? "Windows-specific path normalization and drive-letter behavior."
        : false,
  },
  async (t) => {
    const cwd = await tempDir(t);
    const baseLock = await storageLockPath(cwd);
    const upperDrive = cwd.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
    const lowerDrive = cwd.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
    assert.equal(await storageLockPath(upperDrive), baseLock);
    assert.equal(await storageLockPath(lowerDrive), baseLock);
    assert.equal(await storageLockPath(cwd.replaceAll("\\", "/")), baseLock);
    assert.equal(await storageLockPath(`\\\\?\\${cwd}`), baseLock);
    t.diagnostic(`drive variants resolved for ${cwd}`);

    await writeFile(join(cwd, "README.md"), "# Windows Path App\n");
    let result = await runCli(["setup", "--agent", "My Custom Agent", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr);
    const configPath = join(cwd, ".agent-qa", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.project.root = cwd.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    result = await runCli(["doctor", "--json"], cwd);
    const doctor = JSON.parse(result.stdout);
    const rootCheck = doctor.checks.find((check) => check.id === "config-root");
    assert.equal(rootCheck.ok, true, rootCheck.message);
  },
);

test("storage locks follow actual filesystem case behavior and macOS real-path aliases", async (t) => {
  const cwd = await tempDir(t);
  const original = join(cwd, "CaseProbe-Aa");
  const variant = join(cwd, "cASEpROBE-aA");
  await mkdir(original);
  const originalInfo = await stat(original, { bigint: true });
  assert.equal(originalInfo.isDirectory(), true);
  assert.notEqual(originalInfo.ino, 0n, "The case probe must expose a usable inode.");
  const originalIdentity = `${originalInfo.dev}:${originalInfo.ino}`;
  const originalLock = await storageLockPath(original);

  let variantInfo = null;
  try {
    variantInfo = await stat(variant, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }

  if (variantInfo) {
    assert.equal(
      `${variantInfo.dev}:${variantInfo.ino}`,
      originalIdentity,
      "An existing case-variant path must resolve to the same directory.",
    );
    t.diagnostic("filesystem is case-insensitive; case-variant paths share one lock key");
    assert.equal(await storageLockPath(variant), originalLock);
  } else {
    t.diagnostic("filesystem is case-sensitive; distinct case-variant directories keep distinct lock keys");
    await mkdir(variant);
    const variantInfoAfterMkdir = await stat(variant, { bigint: true });
    assert.notEqual(
      `${variantInfoAfterMkdir.dev}:${variantInfoAfterMkdir.ino}`,
      originalIdentity,
      "Distinct case-sensitive directories must have distinct identities.",
    );
    assert.notEqual(await storageLockPath(variant), originalLock);
  }

  if (process.platform === "darwin") {
    const realCwd = await realpath(cwd);
    const cwdLock = await storageLockPath(cwd);
    assert.equal(await storageLockPath(realCwd), cwdLock);
    if (cwd.startsWith("/var/")) {
      assert.equal(await storageLockPath(cwd.replace(/^\/var\//, "/private/var/")), cwdLock);
    }
  }
});

test(
  "POSIX storage permissions and O_NOFOLLOW behavior are enforced",
  {
    skip:
      process.platform === "win32"
        ? "POSIX permission bits and O_NOFOLLOW are not available on Windows."
        : false,
  },
  async (t) => {
    const cwd = await tempDir(t);
    const statePath = join(cwd, ".agent-qa", "posix", "state.json");
    const stateContent = '{"ok":true}\n';
    await writeFileAtomic(cwd, statePath, stateContent);
    assert.equal((await stat(join(cwd, ".agent-qa"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(cwd, ".agent-qa", "posix"))).mode & 0o777, 0o700);
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    assert.notEqual(fsConstants.O_NOFOLLOW, undefined);
    assert.equal(await readStorageFile(cwd, statePath, { encoding: "utf8" }), stateContent);

    const target = join(cwd, "outside-target.txt");
    const outsideSecret = "outside content must not be returned";
    await writeFile(target, `${outsideSecret}\n`);
    const linkPath = join(cwd, ".agent-qa", "posix", "linked.txt");
    await createFileLinkOrReport(target, linkPath);
    await assert.rejects(
      () => readStorageFile(cwd, linkPath, { encoding: "utf8" }),
      (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
    );

    const backupPath = join(cwd, ".agent-qa", "posix", "state.json.original");
    let hookCalls = 0;
    let observedFlags = null;
    let returnedValue = null;
    let readError = null;
    try {
      returnedValue = await readStorageFile(cwd, statePath, {
        encoding: "utf8",
        hooks: {
          async beforeOpen({ targetPath, flags }) {
            hookCalls += 1;
            observedFlags = flags;
            await rename(targetPath, backupPath);
            await symlink(resolve(target), targetPath, "file");
          },
        },
      });
    } catch (error) {
      readError = error;
    }
    assert.equal(hookCalls, 1, "The storage read must reach its guarded open operation.");
    assert.equal(typeof observedFlags, "number");
    assert.notEqual(
      observedFlags & fsConstants.O_NOFOLLOW,
      0,
      "readStorageFile must pass O_NOFOLLOW to its open operation.",
    );
    assert.equal(
      returnedValue,
      null,
      "readStorageFile must not return external content after a symlink swap.",
    );
    assert.equal(readError?.code, "STORAGE_SYMLINK_BLOCKED");
    assert.equal(String(readError?.message ?? "").includes(outsideSecret), false);
  },
);

test("hook install, upgrade, and removal work for all five agents with spaces and Unicode paths", async (t) => {
  for (const integration of listIntegrations()) {
    await t.test(integration.id, async (t) => {
      const root = await tempDir(t, "veriqo-hooks-path-");
      const cwd = join(root, "hook project caf\u00e9 \u5de5\u4f5c");
      await mkdir(cwd, { recursive: true });
      await writeFile(
        join(cwd, "package.json"),
        `${JSON.stringify({ name: `hook-path-${integration.id}`, version: "1.0.0" }, null, 2)}\n`,
      );
      await writeFile(join(cwd, "README.md"), "# Hook Path App\n");

      let result = await runCli(["setup", "--agent", integration.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const setup = JSON.parse(result.stdout);
      assert.equal(setup.ok, true);
      assert.equal(setup.integration.id, integration.id);
      assert.equal(setup.integration.state, "installed");
      assert.equal(setup.integration.current, true);
      assert.equal(setup.integration.working, true);

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const status = JSON.parse(result.stdout);
      const settingsPath = status.settingsPath ?? status.hooksPath;
      const scriptPath = status.scriptPath;
      assert.ok(settingsPath, `${integration.id} status must report a settings or hooks path`);
      assert.ok(scriptPath, `${integration.id} status must report a script path`);

      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.userCustom = { keep: true };
      await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

      const installedScript = await readFile(scriptPath, "utf8");
      const staleScript = installedScript.replace(
        "const AGENT_QA_RUNTIME_VERSION = 4;",
        "const AGENT_QA_RUNTIME_VERSION = 2;",
      );
      assert.notEqual(staleScript, installedScript);
      await writeFile(scriptPath, staleScript, "utf8");

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).state, "outdated");

      result = await runCli(["integrations", "install", integration.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const upgradedScript = await readFile(scriptPath, "utf8");
      assert.match(upgradedScript, /const AGENT_QA_RUNTIME_VERSION = 4;/);
      assert.equal(
        JSON.parse(await readFile(settingsPath, "utf8")).userCustom.keep,
        true,
        `${integration.id} must keep custom settings after upgrade`,
      );

      result = await runCli(["integrations", "remove", integration.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      await assert.rejects(
        () => lstat(scriptPath),
        (error) => error.code === "ENOENT",
        `${integration.id} must remove its hook script`,
      );
      assert.equal(
        JSON.parse(await readFile(settingsPath, "utf8")).userCustom.keep,
        true,
        `${integration.id} must keep custom settings after removal`,
      );
    });
  }
});
