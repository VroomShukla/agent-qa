import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { run } from "../src/cli.js";
import claudeCodeAdapter from "../src/integrations/adapters/claude-code.js";
import cursorAdapter from "../src/integrations/adapters/cursor.js";
import geminiCliAdapter from "../src/integrations/adapters/gemini-cli.js";
import googleAntigravityAdapter from "../src/integrations/adapters/google-antigravity.js";
import openaiCodexAdapter from "../src/integrations/adapters/openai-codex.js";

const adapterCases = [
  {
    id: "claude-code",
    name: "Claude Code",
    adapter: claudeCodeAdapter,
    root: ".claude",
    hooksDir: ".claude/hooks",
    settings: ".claude/settings.json",
    script: ".claude/hooks/agent-qa-claude-code.mjs",
  },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    adapter: openaiCodexAdapter,
    root: ".codex",
    hooksDir: ".codex/hooks",
    settings: ".codex/hooks.json",
    script: ".codex/hooks/agent-qa-codex.mjs",
  },
  {
    id: "cursor",
    name: "Cursor",
    adapter: cursorAdapter,
    root: ".cursor",
    hooksDir: ".cursor/hooks",
    settings: ".cursor/hooks.json",
    script: ".cursor/hooks/agent-qa-cursor.mjs",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    adapter: geminiCliAdapter,
    root: ".gemini",
    hooksDir: ".gemini/hooks",
    settings: ".gemini/settings.json",
    script: ".gemini/hooks/agent-qa-gemini-cli.mjs",
  },
  {
    id: "google-antigravity",
    name: "Google Antigravity",
    adapter: googleAntigravityAdapter,
    root: ".agents",
    hooksDir: ".agents/hooks",
    settings: ".agents/hooks.json",
    script: ".agents/hooks/agent-qa-antigravity.mjs",
  },
];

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

async function tempDir(t, prefix = "veriqo-integration-safe-") {
  const dir = await mkdtemp(join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function projectPath(cwd, relativePath) {
  return join(cwd, ...relativePath.split("/"));
}

async function writeConfig(cwd, caseData) {
  const directory = join(cwd, ".agent-qa");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "config.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        codingAgent: { name: caseData.name, id: caseData.id },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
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

function externalHookScript(markerPath, secretMarker) {
  return `// ${secretMarker}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(
    markerPath,
  )}, "EXTERNAL-HOOK-EXECUTED");\n`;
}

function assertNoMarkers(text, markers, label) {
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, `${label} leaked ${marker}`);
  }
}

async function assertMissing(path, label) {
  await assert.rejects(
    () => lstat(path),
    (error) => {
      assert.equal(error.code, "ENOENT", label);
      return true;
    },
  );
}

test("linked settings files with malformed external JSON are rejected by all adapters", async (t) => {
  for (const caseData of adapterCases) {
    await t.test(caseData.id, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      const outside = await tempDir(t, "veriqo-external-settings-");
      const secret = "EXTERNAL-SETTINGS-SECRET-MARKER";
      const externalSettings = join(outside, "external-settings.json");
      const externalText = `{"${secret}":`;
      await writeFile(externalSettings, externalText, "utf8");
      const settingsPath = projectPath(cwd, caseData.settings);
      if (!(await createFileLinkOrSkip(t, externalSettings, settingsPath))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} install error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.remove({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} remove error`);
          return true;
        },
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
        ["integrations", "remove", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stdout, [secret], label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(result.stderr.includes("Unexpected token"), false, label);
        assert.equal(result.stderr.includes("not valid JSON"), false, label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalSettings, "utf8"), externalText);
      await assertMissing(projectPath(cwd, caseData.script), `${caseData.id} script`);
    });
  }
});

test("linked installed hook scripts are rejected and never executed by all adapters", async (t) => {
  for (const caseData of adapterCases) {
    await t.test(caseData.id, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      await caseData.adapter.install({ cwd });

      const scriptPath = projectPath(cwd, caseData.script);
      await rm(scriptPath);
      const outside = await tempDir(t, "veriqo-external-hook-");
      const secret = "EXTERNAL-HOOK-SECRET-MARKER";
      const markerPath = join(outside, "EXTERNAL-HOOK-EXECUTED.txt");
      const externalScript = join(outside, "external-hook.mjs");
      const externalText = externalHookScript(markerPath, secret);
      await writeFile(externalScript, externalText, "utf8");
      if (!(await createFileLinkOrSkip(t, externalScript, scriptPath))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} install error`);
          return true;
        },
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stdout, [secret], label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalScript, "utf8"), externalText);
      await assertMissing(markerPath, `${caseData.id} marker after status and install`);

      const removed = await runCli(["integrations", "remove", caseData.name, "--json"], cwd);
      assert.equal(removed.status, 0, removed.stderr);
      assertNoMarkers(removed.stdout, [secret], `${caseData.id} remove output`);
      assertNoMarkers(removed.stderr, [secret], `${caseData.id} remove error`);
      assert.equal(await readFile(externalScript, "utf8"), externalText);
      await assertMissing(markerPath, `${caseData.id} marker after remove`);
      await assertMissing(scriptPath, `${caseData.id} linked script path after remove`);
    });
  }
});

test("hard-linked settings and hook scripts are rejected by all adapters", async (t) => {
  for (const caseData of adapterCases) {
    await t.test(`${caseData.id} settings`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      const outside = await tempDir(t, "veriqo-hardlink-settings-");
      const secret = "EXTERNAL-HARD-SETTINGS-SECRET-MARKER";
      const externalSettings = join(outside, "external-settings.json");
      const externalText = `{"${secret}":`;
      await writeFile(externalSettings, externalText, "utf8");
      const settingsPath = projectPath(cwd, caseData.settings);
      if (!(await createHardLinkOrSkip(t, externalSettings, settingsPath))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_HARDLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => error.code === "STORAGE_HARDLINK_BLOCKED",
      );
      await assert.rejects(
        () => caseData.adapter.remove({ cwd }),
        (error) => error.code === "STORAGE_HARDLINK_BLOCKED",
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
        ["integrations", "remove", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_HARDLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalSettings, "utf8"), externalText);
      assert.equal((await lstat(settingsPath)).nlink, 2);
    });

    await t.test(`${caseData.id} hook script`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      await caseData.adapter.install({ cwd });
      const scriptPath = projectPath(cwd, caseData.script);
      await rm(scriptPath);

      const outside = await tempDir(t, "veriqo-hardlink-hook-");
      const secret = "EXTERNAL-HARD-HOOK-SECRET-MARKER";
      const markerPath = join(outside, "HARDLINK-HOOK-EXECUTED.txt");
      const externalScript = join(outside, "external-hard-hook.mjs");
      const externalText = externalHookScript(markerPath, secret);
      await writeFile(externalScript, externalText, "utf8");
      if (!(await createHardLinkOrSkip(t, externalScript, scriptPath))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_HARDLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => error.code === "STORAGE_HARDLINK_BLOCKED",
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_HARDLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalScript, "utf8"), externalText);
      await assertMissing(markerPath, `${caseData.id} marker after status and install`);

      const removed = await runCli(["integrations", "remove", caseData.name, "--json"], cwd);
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(await readFile(externalScript, "utf8"), externalText);
      await assertMissing(markerPath, `${caseData.id} marker after remove`);
      await assertMissing(scriptPath, `${caseData.id} hard-linked script path after remove`);
    });
  }
});

test("linked parent directories are rejected by all adapters", async (t) => {
  for (const caseData of adapterCases) {
    await t.test(`${caseData.id} settings directory link`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      const outside = await tempDir(t, "veriqo-linked-root-");
      const secret = "EXTERNAL-PARENT-SETTINGS-SECRET-MARKER";
      const settingsName = caseData.settings.split("/").at(-1);
      const externalSettings = join(outside, settingsName);
      const externalText = `{"${secret}":`;
      await writeFile(externalSettings, externalText, "utf8");
      if (!(await createDirectoryLinkOrSkip(t, outside, projectPath(cwd, caseData.root)))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
      );
      await assert.rejects(
        () => caseData.adapter.remove({ cwd }),
        (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
        ["integrations", "remove", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalSettings, "utf8"), externalText);
    });

    await t.test(`${caseData.id} hook script directory link`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      await caseData.adapter.install({ cwd });

      const hooksDir = projectPath(cwd, caseData.hooksDir);
      await rm(hooksDir, { recursive: true, force: true });
      const outside = await tempDir(t, "veriqo-linked-hooks-");
      const secret = "EXTERNAL-PARENT-HOOK-SECRET-MARKER";
      const markerPath = join(outside, "LINKED-PARENT-HOOK-EXECUTED.txt");
      const scriptName = caseData.script.split("/").at(-1);
      const externalScript = join(outside, scriptName);
      const externalText = externalHookScript(markerPath, secret);
      await writeFile(externalScript, externalText, "utf8");
      if (!(await createDirectoryLinkOrSkip(t, outside, hooksDir))) return;

      await assert.rejects(
        () => caseData.adapter.status({ cwd }),
        (error) => {
          assert.equal(error.code, "STORAGE_SYMLINK_BLOCKED");
          assertNoMarkers(error.message, [secret], `${caseData.id} status error`);
          return true;
        },
      );
      await assert.rejects(
        () => caseData.adapter.install({ cwd }),
        (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
      );
      await assert.rejects(
        () => caseData.adapter.remove({ cwd }),
        (error) => error.code === "STORAGE_SYMLINK_BLOCKED",
      );

      for (const args of [
        ["integrations", "status", "--json"],
        ["integrations", "install", caseData.name, "--json"],
        ["integrations", "remove", caseData.name, "--json"],
      ]) {
        const result = await runCli(args, cwd);
        const label = `${caseData.id} ${args.join(" ")}`;
        assert.equal(result.status, 1, label);
        assert.equal(result.stdout, "", label);
        assertNoMarkers(result.stderr, [secret], label);
        assert.equal(JSON.parse(result.stderr).error.code, "STORAGE_SYMLINK_BLOCKED", label);
      }

      assert.equal(await readFile(externalScript, "utf8"), externalText);
      await assertMissing(markerPath, `${caseData.id} marker after linked parent checks`);
    });
  }
});

test("healthy integration status, upgrade, and preservation work for all adapters", async (t) => {
  for (const caseData of adapterCases) {
    await t.test(`${caseData.id} first install with missing settings`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      await assertMissing(projectPath(cwd, caseData.settings), `${caseData.id} settings before install`);

      const initial = await caseData.adapter.status({ cwd });
      assert.equal(initial.installed, false);
      assert.equal(initial.state, "not-installed");

      const installed = await runCli(["integrations", "install", caseData.name, "--json"], cwd);
      assert.equal(installed.status, 0, installed.stderr);
      const status = JSON.parse((await runCli(["integrations", "status", "--json"], cwd)).stdout);
      assert.equal(status.state, "installed");
      assert.equal(status.installed, true);
      assert.equal(status.working, true);
      assert.equal(status.current, true);
    });

    await t.test(`${caseData.id} preserves user settings and upgrades stale hooks`, async (t) => {
      const cwd = await tempDir(t);
      await writeConfig(cwd, caseData);
      const settingsPath = projectPath(cwd, caseData.settings);
      await mkdir(dirname(settingsPath), { recursive: true });
      const userSettings = {
        userCustom: { keep: "YES-SETTINGS-KEEP" },
        permissions: { allow: ["Bash(echo ok)"] },
        ...(caseData.id === "google-antigravity"
          ? { unrelatedHooks: { Stop: [{ type: "command", command: "echo user-hook" }] } }
          : {
              hooks: {
                UnrelatedEvent: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
              },
            }),
      };
      await writeFile(settingsPath, `${JSON.stringify(userSettings, null, 2)}\n`, "utf8");

      await caseData.adapter.install({ cwd });
      const installedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.deepEqual(installedSettings.userCustom, userSettings.userCustom);
      assert.deepEqual(installedSettings.permissions, userSettings.permissions);
      if (caseData.id === "google-antigravity") {
        assert.deepEqual(installedSettings.unrelatedHooks, userSettings.unrelatedHooks);
      } else {
        assert.deepEqual(installedSettings.hooks.UnrelatedEvent, userSettings.hooks.UnrelatedEvent);
      }

      let result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      let status = JSON.parse(result.stdout);
      assert.equal(status.state, "installed");
      assert.equal(status.installed, true);
      assert.equal(status.working, true);
      assert.equal(status.current, true);

      const scriptPath = projectPath(cwd, caseData.script);
      const scriptText = await readFile(scriptPath, "utf8");
      const staleText = scriptText.replace(
        "const AGENT_QA_RUNTIME_VERSION = 4;",
        "const AGENT_QA_RUNTIME_VERSION = 2;",
      );
      assert.notEqual(staleText, scriptText);
      await writeFile(scriptPath, staleText, "utf8");

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      status = JSON.parse(result.stdout);
      assert.equal(status.state, "outdated");
      assert.equal(status.installed, true);
      assert.equal(status.current, false);
      assert.equal(status.working, true);

      result = await runCli(["integrations", "install", caseData.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const upgradedText = await readFile(scriptPath, "utf8");
      assert.match(upgradedText, /const AGENT_QA_RUNTIME_VERSION = 4;/);

      result = await runCli(["integrations", "status", "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      status = JSON.parse(result.stdout);
      assert.equal(status.state, "installed");
      assert.equal(status.installed, true);
      assert.equal(status.working, true);
      assert.equal(status.current, true);

      const upgradedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.deepEqual(upgradedSettings.userCustom, userSettings.userCustom);
      assert.deepEqual(upgradedSettings.permissions, userSettings.permissions);
      if (caseData.id === "google-antigravity") {
        assert.deepEqual(upgradedSettings.unrelatedHooks, userSettings.unrelatedHooks);
      } else {
        assert.deepEqual(
          upgradedSettings.hooks.UnrelatedEvent,
          userSettings.hooks.UnrelatedEvent,
        );
      }

      result = await runCli(["integrations", "remove", caseData.name, "--json"], cwd);
      assert.equal(result.status, 0, result.stderr);
      const removedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.deepEqual(removedSettings.userCustom, userSettings.userCustom);
      assert.deepEqual(removedSettings.permissions, userSettings.permissions);
      if (caseData.id === "google-antigravity") {
        assert.deepEqual(removedSettings.unrelatedHooks, userSettings.unrelatedHooks);
        assert.equal(removedSettings["agent-qa"], undefined);
      } else {
        assert.deepEqual(removedSettings.hooks.UnrelatedEvent, userSettings.hooks.UnrelatedEvent);
      }
      await assertMissing(scriptPath, `${caseData.id} script after remove`);
    });
  }
});

test("healthy integration installs are idempotent and version-3 hooks still upgrade for every adapter", async (t) => {
  const scriptNameFor = (caseData) => caseData.script.split("/").at(-1);
  const isAgentQaHandler = (handler, scriptName) =>
    Boolean(handler) &&
    typeof handler.command === "string" &&
    handler.command.includes(scriptName);
  const hasDirectAgentQaHandler = (handlers, scriptName) =>
    Array.isArray(handlers) && handlers.some((handler) => isAgentQaHandler(handler, scriptName));
  const hasGroupedAgentQaHandler = (groups, scriptName) =>
    Array.isArray(groups) &&
    groups.some(
      (group) =>
        group &&
        Array.isArray(group.hooks) &&
        group.hooks.some((handler) => isAgentQaHandler(handler, scriptName)),
    );
  const removeAgentQaEvent = (settings, caseData) => {
    const scriptName = scriptNameFor(caseData);
    if (caseData.id === "google-antigravity") {
      for (const [eventName, handlers] of Object.entries(settings["agent-qa"] ?? {})) {
        if (hasDirectAgentQaHandler(handlers, scriptName)) {
          delete settings["agent-qa"][eventName];
          return eventName;
        }
      }
      return null;
    }
    if (caseData.id === "cursor") {
      for (const [eventName, handlers] of Object.entries(settings.hooks ?? {})) {
        if (hasDirectAgentQaHandler(handlers, scriptName)) {
          delete settings.hooks[eventName];
          return eventName;
        }
      }
      return null;
    }
    for (const [eventName, groups] of Object.entries(settings.hooks ?? {})) {
      if (hasGroupedAgentQaHandler(groups, scriptName)) {
        delete settings.hooks[eventName];
        return eventName;
      }
    }
    return null;
  };
  const eventHasAgentQaHandler = (settings, caseData, eventName) => {
    const scriptName = scriptNameFor(caseData);
    if (caseData.id === "google-antigravity") {
      return hasDirectAgentQaHandler(settings["agent-qa"]?.[eventName], scriptName);
    }
    if (caseData.id === "cursor") {
      return hasDirectAgentQaHandler(settings.hooks?.[eventName], scriptName);
    }
    return hasGroupedAgentQaHandler(settings.hooks?.[eventName], scriptName);
  };

  for (const caseData of adapterCases) {
    for (const commandMode of ["setup", "install"]) {
      await t.test(`${caseData.id} via ${commandMode}`, async (t) => {
        const cwd = await tempDir(t, "veriqo-idempotent-");
        await writeFile(
          join(cwd, "package.json"),
          `${JSON.stringify({ name: `idempotent-${caseData.id}`, version: "1.0.0" }, null, 2)}\n`,
          "utf8",
        );
        await writeFile(join(cwd, "README.md"), "# Idempotent App\n", "utf8");
        const settingsPath = projectPath(cwd, caseData.settings);
        const scriptPath = projectPath(cwd, caseData.script);
        const configPath = projectPath(cwd, ".agent-qa/config.json");
        const taskPath = projectPath(cwd, ".agent-qa/tasks/task-keep.json");
        const eventPath = projectPath(cwd, ".agent-qa/events/event-keep.json");
        await mkdir(dirname(taskPath), { recursive: true });
        await mkdir(dirname(eventPath), { recursive: true });
        const taskText = '{"schemaVersion":1,"id":"task-keep","marker":"keep-task"}\n';
        const eventText = '{"marker":"keep-event"}\n';
        await writeFile(taskPath, taskText, "utf8");
        await writeFile(eventPath, eventText, "utf8");
        await assertMissing(scriptPath, `${caseData.id} script before install`);
        await assertMissing(settingsPath, `${caseData.id} settings before install`);

        const installArgs =
          commandMode === "setup"
            ? ["setup", "--agent", caseData.name, "--json"]
            : ["integrations", "install", caseData.name, "--json"];
        const repairArgs =
          commandMode === "setup"
            ? ["setup", "--json"]
            : ["integrations", "install", caseData.name, "--json"];

        let result = await runCli(installArgs, cwd);
        assert.equal(result.status, 0, result.stderr);
        if (commandMode === "setup") assert.equal(JSON.parse(result.stdout).ok, true);
        assert.equal((await lstat(scriptPath)).isFile(), true);
        assert.equal((await lstat(settingsPath)).isFile(), true);
        const version4Script = await readFile(scriptPath, "utf8");
        assert.match(version4Script, /const AGENT_QA_RUNTIME_VERSION = 4;/);

        let config;
        try {
          config = JSON.parse(await readFile(configPath, "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          config = { schemaVersion: 1, codingAgent: { name: caseData.name, id: caseData.id } };
        }
        config.customSetting = { keep: "YES-CONFIG" };
        await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
        const configText = await readFile(configPath, "utf8");

        const settings = JSON.parse(await readFile(settingsPath, "utf8"));
        settings.userCustom = { keep: "YES-SETTINGS" };
        settings.permissions = { allow: ["Bash(echo ok)"] };
        if (caseData.id === "google-antigravity") {
          settings.unrelatedHooks = { Stop: [{ type: "command", command: "echo user-hook" }] };
        } else {
          settings.hooks = {
            ...(settings.hooks ?? {}),
            UnrelatedEvent: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
          };
        }
        await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
        const userSettingsText = await readFile(settingsPath, "utf8");
        const expectedSettings = JSON.parse(userSettingsText);

        const version3Script = version4Script.replace(
          "const AGENT_QA_RUNTIME_VERSION = 4;",
          "const AGENT_QA_RUNTIME_VERSION = 3;",
        );
        assert.notEqual(version3Script, version4Script);
        await writeFile(scriptPath, version3Script, "utf8");
        result = await runCli(repairArgs, cwd);
        assert.equal(result.status, 0, result.stderr);
        if (commandMode === "setup") assert.equal(JSON.parse(result.stdout).ok, true);
        assert.equal(await readFile(scriptPath, "utf8"), version4Script);
        assert.equal(await readFile(settingsPath, "utf8"), userSettingsText);

        const oldTime = new Date(Date.now() - 60_000);
        await utimes(scriptPath, oldTime, oldTime);
        await utimes(settingsPath, oldTime, oldTime);
        const beforeScript = await lstat(scriptPath, { bigint: true });
        const beforeSettings = await lstat(settingsPath, { bigint: true });
        const beforeScriptText = await readFile(scriptPath, "utf8");
        const beforeSettingsText = await readFile(settingsPath, "utf8");

        result = await runCli(repairArgs, cwd);
        assert.equal(result.status, 0, result.stderr);
        if (commandMode === "setup") assert.equal(JSON.parse(result.stdout).ok, true);
        const afterScript = await lstat(scriptPath, { bigint: true });
        const afterSettings = await lstat(settingsPath, { bigint: true });
        assert.equal(await readFile(scriptPath, "utf8"), beforeScriptText);
        assert.equal(await readFile(settingsPath, "utf8"), beforeSettingsText);
        assert.equal(String(afterScript.ino), String(beforeScript.ino), `${caseData.id} script identity`);
        assert.equal(
          String(afterSettings.ino),
          String(beforeSettings.ino),
          `${caseData.id} settings identity`,
        );
        assert.equal(
          String(afterScript.mtimeNs),
          String(beforeScript.mtimeNs),
          `${caseData.id} script modification time`,
        );
        assert.equal(
          String(afterSettings.mtimeNs),
          String(beforeSettings.mtimeNs),
          `${caseData.id} settings modification time`,
        );

        const mutatedSettings = JSON.parse(beforeSettingsText);
        const removedEvent = removeAgentQaEvent(mutatedSettings, caseData);
        assert.ok(removedEvent, `${caseData.id} must have a Veriqo event to remove`);
        const mutatedSettingsText = `${JSON.stringify(mutatedSettings, null, 2)}\n`;
        assert.notEqual(mutatedSettingsText, beforeSettingsText);
        await writeFile(settingsPath, mutatedSettingsText, "utf8");
        result = await runCli(repairArgs, cwd);
        assert.equal(result.status, 0, result.stderr);
        if (commandMode === "setup") assert.equal(JSON.parse(result.stdout).ok, true);
        const repairedSettingsText = await readFile(settingsPath, "utf8");
        assert.notEqual(repairedSettingsText, mutatedSettingsText);
        const repairedSettings = JSON.parse(repairedSettingsText);
        assert.equal(eventHasAgentQaHandler(repairedSettings, caseData, removedEvent), true);
        assert.deepEqual(repairedSettings, expectedSettings);
        assert.equal(await readFile(scriptPath, "utf8"), version4Script);
        assert.equal(await readFile(configPath, "utf8"), configText);
        assert.equal(await readFile(taskPath, "utf8"), taskText);
        assert.equal(await readFile(eventPath, "utf8"), eventText);
      });
    }
  }
});
