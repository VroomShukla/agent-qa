import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EXPECTED_BROWSER_TEST_COUNT,
  TEST_GROUPS,
  TEST_GROUP_NAMES,
  validateTestClassification,
} from "./suite-groups.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const VALID_GROUPS = ["all", ...TEST_GROUP_NAMES];

export function parseRunnerArgs(argv) {
  let group = "all";
  let groupSeen = false;
  let requireBrowser = false;
  for (const arg of argv) {
    if (arg === "--require-browser") {
      requireBrowser = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (groupSeen) {
      throw new Error(`Unexpected extra test group: ${arg}`);
    }
    if (!VALID_GROUPS.includes(arg)) {
      throw new Error(`Unknown test group "${arg}". Use one of: ${VALID_GROUPS.join(", ")}.`);
    }
    group = arg;
    groupSeen = true;
  }
  if (requireBrowser && group !== "browser") {
    throw new Error("--require-browser can only be used with the browser test group.");
  }
  return { group, requireBrowser };
}

function filesForGroup(group) {
  if (group === "all") {
    return [...new Set(TEST_GROUP_NAMES.flatMap((name) => TEST_GROUPS[name]))].sort();
  }
  return [...TEST_GROUPS[group]].sort();
}

function readTapSummary(tapText) {
  const metrics = {};
  for (const name of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
    const match = tapText.match(new RegExp(`^# ${name} (\\d+)$`, "m"));
    metrics[name] = match ? Number(match[1]) : null;
  }
  return metrics;
}

export function validateRequiredBrowserSummary(metrics) {
  const expected = EXPECTED_BROWSER_TEST_COUNT;
  const problems = [];
  if (metrics.tests !== expected) {
    problems.push(`expected ${expected} browser tests, saw ${metrics.tests ?? "none"}`);
  }
  if (metrics.pass !== expected) {
    problems.push(`expected ${expected} passing browser tests, saw ${metrics.pass ?? "none"}`);
  }
  if (metrics.fail !== 0) problems.push(`saw ${metrics.fail ?? "unknown"} failed browser tests`);
  if (metrics.cancelled !== 0) {
    problems.push(`saw ${metrics.cancelled ?? "unknown"} cancelled browser tests`);
  }
  if (metrics.skipped !== 0) {
    problems.push(`saw ${metrics.skipped ?? "unknown"} skipped browser tests; required mode cannot skip`);
  }
  if (metrics.todo !== 0) problems.push(`saw ${metrics.todo ?? "unknown"} todo browser tests`);
  return problems;
}

export async function runTests(argv = process.argv.slice(2)) {
  const { group, requireBrowser } = parseRunnerArgs(argv);
  await validateTestClassification({ repoRoot, groups: TEST_GROUPS });

  const files = filesForGroup(group);
  const filePaths = files.map((file) => join(repoRoot, ...file.split("/")));
  const label = group === "all" ? "all groups" : `${group} group`;
  const browserRequired =
    group === "browser" && (requireBrowser || process.env.AGENT_QA_REQUIRE_BROWSER === "1");

  process.stdout.write(`Veriqo test run: ${label}\n`);
  process.stdout.write(
    `Runtime: Node.js ${process.version}; platform: ${process.platform}; arch: ${process.arch}\n`,
  );
  process.stdout.write(`Files: ${files.length}${group === "all" ? " (all classified groups)" : ""}\n`);

  const env = { ...process.env };
  if (browserRequired) env.AGENT_QA_REQUIRE_BROWSER = "1";

  let status = 1;
  let tempDir = null;
  try {
    const args = ["--test"];
    if (browserRequired) {
      tempDir = await mkdtemp(join(tmpdir(), "veriqo-browser-tests-"));
      const tapPath = join(tempDir, "results.tap");
      args.push(
        "--test-reporter=spec",
        "--test-reporter=tap",
        "--test-reporter-destination=stdout",
        `--test-reporter-destination=${tapPath}`,
      );
      const result = spawnSync(process.execPath, [...args, ...filePaths], {
        cwd: repoRoot,
        env,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      status = result.status ?? 1;
      const tapText = await readFile(tapPath, "utf8").catch(() => "");
      const metrics = readTapSummary(tapText);
      const problems = validateRequiredBrowserSummary(metrics);
      if (problems.length > 0) {
        process.stderr.write(`Required browser test verification failed: ${problems.join("; ")}.\n`);
        status = 1;
      } else {
        process.stdout.write(
          `Required browser check: ${metrics.tests} tests executed, ${metrics.pass} passed, ${metrics.skipped} skipped.\n`,
        );
      }
    } else {
      args.push("--test-reporter=spec", ...filePaths);
      const result = spawnSync(process.execPath, args, {
        cwd: repoRoot,
        env,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      status = result.status ?? 1;
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
  process.exitCode = status;
  return status;
}

const entryUrl =
  typeof process.argv[1] === "string" && process.argv[1].length > 0
    ? pathToFileURL(resolve(process.argv[1])).href
    : null;

if (entryUrl === import.meta.url) {
  runTests().catch((error) => {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  });
}
