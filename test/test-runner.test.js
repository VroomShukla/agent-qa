import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseRunnerArgs,
  validateRequiredBrowserSummary,
} from "../scripts/run-tests.mjs";
import {
  findClassificationErrors,
  TEST_GROUPS,
  TEST_GROUP_NAMES,
  validateTestClassification,
} from "../scripts/suite-groups.mjs";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("every repository test file belongs to exactly one test group", async () => {
  const discovered = await validateTestClassification({ repoRoot, groups: TEST_GROUPS });
  assert.deepEqual(TEST_GROUP_NAMES, ["offline", "package", "browser", "real-agents"]);
  assert.equal(discovered.includes("examples/demo-login-app/test/login.test.js"), true);
  assert.equal(discovered.includes("test/package.test.js"), true);
  assert.equal(discovered.includes("test/browser-real.test.js"), true);
  assert.equal(discovered.includes("test/real-agents.test.js"), true);
  assert.deepEqual(TEST_GROUPS.package, ["test/package.test.js"]);
  assert.deepEqual(TEST_GROUPS.browser, ["test/browser-real.test.js"]);
  assert.deepEqual(TEST_GROUPS["real-agents"], ["test/real-agents.test.js"]);
  const listed = TEST_GROUP_NAMES.flatMap((name) => TEST_GROUPS[name]);
  assert.equal(listed.length, discovered.length);
  assert.equal(new Set(listed).size, listed.length);
});

test("test classification guard rejects unclassified, duplicate, and missing files", async (t) => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "veriqo-test-classification-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  await mkdir(join(tempRoot, "test"), { recursive: true });
  await writeFile(join(tempRoot, "test", "known.test.js"), "// known\n");
  await writeFile(join(tempRoot, "test", "unclassified.test.js"), "// unclassified\n");

  await assert.rejects(
    () =>
      validateTestClassification({
        repoRoot: tempRoot,
        groups: { offline: ["test/known.test.js"] },
      }),
    /unclassified test file\(s\): test\/unclassified\.test\.js/,
  );

  const duplicate = findClassificationErrors({
    discoveredFiles: ["test/a.test.js"],
    groups: {
      offline: ["test/a.test.js"],
      package: ["test/a.test.js"],
    },
  });
  assert.equal(duplicate.duplicates.length, 1);
  assert.match(duplicate.duplicates[0], /test\/a\.test\.js/);

  const unknown = findClassificationErrors({
    discoveredFiles: ["test/a.test.js"],
    groups: { offline: ["test/a.test.js", "test/ghost.test.js"] },
  });
  assert.deepEqual(unknown.unknown, ["test/ghost.test.js"]);
});

test("test runner arguments select explicit groups and required browser mode", () => {
  assert.deepEqual(parseRunnerArgs([]), { group: "all", requireBrowser: false });
  assert.deepEqual(parseRunnerArgs(["offline"]), { group: "offline", requireBrowser: false });
  assert.deepEqual(parseRunnerArgs(["package"]), { group: "package", requireBrowser: false });
  assert.deepEqual(parseRunnerArgs(["browser"]), { group: "browser", requireBrowser: false });
  assert.deepEqual(parseRunnerArgs(["real-agents"]), {
    group: "real-agents",
    requireBrowser: false,
  });
  assert.deepEqual(parseRunnerArgs(["browser", "--require-browser"]), {
    group: "browser",
    requireBrowser: true,
  });
  assert.throws(() => parseRunnerArgs(["--require-browser", "offline"]), /browser test group/);
  assert.throws(() => parseRunnerArgs(["unknown"]), /Unknown test group/);
  assert.throws(() => parseRunnerArgs(["--unknown"]), /Unknown option/);

  const okMetrics = { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  assert.deepEqual(validateRequiredBrowserSummary(okMetrics), []);
  assert.match(
    validateRequiredBrowserSummary({ ...okMetrics, skipped: 1 }).join(" "),
    /skipped browser tests/,
  );
  assert.match(
    validateRequiredBrowserSummary({ ...okMetrics, tests: 1, pass: 1 }).join(" "),
    /expected 2 browser tests/,
  );
  assert.match(
    validateRequiredBrowserSummary({ ...okMetrics, fail: 1 }).join(" "),
    /failed browser tests/,
  );

  const bogus = spawnSync(process.execPath, ["scripts/run-tests.mjs", "bogus"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.notEqual(bogus.status, 0);
  assert.match(bogus.stderr, /Unknown test group/);
});

test("CI workflows record platform and architecture in every job summary", async () => {
  const workflows = [
    ["ci.yml", join(repoRoot, ".github", "workflows", "ci.yml")],
    [
      "optional-integrations.yml",
      join(repoRoot, ".github", "workflows", "optional-integrations.yml"),
    ],
  ];
  for (const [name, path] of workflows) {
    const text = await readFile(path, "utf8");
    const jobs = text.split(/^jobs:\s*$/m)[1];
    assert.ok(jobs, `${name} must define jobs`);
    const blocks = jobs.split(/^  [A-Za-z0-9_-]+:\s*$/m).slice(1);
    assert.ok(blocks.length > 0, `${name} must define at least one job`);
    for (const [index, block] of blocks.entries()) {
      assert.match(
        block,
        /- name: Record platform information\r?\n\s+run: node scripts\/platform-summary\.mjs/,
        `${name} job ${index + 1} must record platform information in its summary`,
      );
    }
  }
});

test("real-agent smoke mode requires explicit selection and configured commands", async (t) => {
  const cleanEnv = () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        key === "NODE_TEST_CONTEXT" ||
        key.startsWith("AGENT_QA_REAL_AGENT_SMOKE") ||
        key.startsWith("AGENT_QA_REAL_SMOKE_")
      ) {
        delete env[key];
      }
    }
    return env;
  };
  const runRealAgents = (overrides = {}) =>
    spawnSync(process.execPath, ["--test", "test/real-agents.test.js"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...cleanEnv(), ...overrides },
    });

  await t.test("default run skips optional tests and exits zero", () => {
    const result = runRealAgents();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Optional real-agent smoke test/);
  });

  await t.test("enabled mode without selected agents fails", () => {
    const result = runRealAgents({
      AGENT_QA_REAL_AGENT_SMOKE: "1",
      AGENT_QA_REAL_AGENT_SMOKE_AGENTS: "",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /AGENT_QA_REAL_AGENT_SMOKE_AGENTS/);
  });

  await t.test("selected agent without a configured command fails", () => {
    const result = runRealAgents({
      AGENT_QA_REAL_AGENT_SMOKE: "1",
      AGENT_QA_REAL_AGENT_SMOKE_AGENTS: "claude-code",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /AGENT_QA_REAL_SMOKE_CLAUDE_CODE_COMMAND/);
  });

  await t.test("manual-only agent selection fails", () => {
    const result = runRealAgents({
      AGENT_QA_REAL_AGENT_SMOKE: "1",
      AGENT_QA_REAL_AGENT_SMOKE_AGENTS: "cursor",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /manual-only/);
  });
});
