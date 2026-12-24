import { readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

export const TEST_GROUPS = Object.freeze({
  offline: Object.freeze([
    "examples/demo-login-app/test/login.test.js",
    "test/agent-parity.test.js",
    "test/antigravity.test.js",
    "test/authoring.test.js",
    "test/browser.test.js",
    "test/claude-code.test.js",
    "test/cli-consistency.test.js",
    "test/cli.test.js",
    "test/completion.test.js",
    "test/cursor.test.js",
    "test/docs.test.js",
    "test/doctor.test.js",
    "test/examples-workflow.test.js",
    "test/gemini-cli.test.js",
    "test/init.test.js",
    "test/integration-safe-reads.test.js",
    "test/integrations.test.js",
    "test/openai-codex.test.js",
    "test/platform.test.js",
    "test/privacy.test.js",
    "test/project-tests.test.js",
    "test/requirements.test.js",
    "test/reverification.test.js",
    "test/scope-verdicts.test.js",
    "test/server.test.js",
    "test/storage-safe-reads.test.js",
    "test/storage.test.js",
    "test/tasks.test.js",
    "test/test-runner.test.js",
    "test/verification.test.js",
  ]),
  package: Object.freeze(["test/package.test.js"]),
  browser: Object.freeze(["test/browser-real.test.js"]),
  "real-agents": Object.freeze(["test/real-agents.test.js"]),
});

export const TEST_GROUP_NAMES = Object.freeze(Object.keys(TEST_GROUPS));
export const EXPECTED_BROWSER_TEST_COUNT = 2;

const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".agent-qa",
  ".freebuff",
  "sources",
  "coverage",
  "dist",
]);

function toRepoPath(root, path) {
  return relative(root, path).split(sep).join("/");
}

function isJavaScriptFile(name) {
  return /\.(?:cjs|mjs|js)$/.test(name);
}

function isTestFile(repoPath) {
  if (!isJavaScriptFile(repoPath)) return false;
  const segments = repoPath.split("/");
  if (segments.includes("test") || segments.includes("tests")) return true;
  return /(?:^|\/)(?:.*\.test|.*[-_]test|test-.*|test)\.(?:cjs|mjs|js)$/.test(repoPath);
}

export async function collectTestFiles(repoRoot) {
  const root = resolve(repoRoot);
  const found = [];

  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        await visit(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const repoPath = toRepoPath(root, join(directory, entry.name));
      if (isTestFile(repoPath)) found.push(repoPath);
    }
  }

  await visit(root);
  return found.sort();
}

export function findClassificationErrors({ discoveredFiles, groups = TEST_GROUPS }) {
  const listed = new Map();
  const duplicates = [];
  for (const [group, files] of Object.entries(groups)) {
    for (const file of files) {
      if (listed.has(file)) {
        duplicates.push(`${file} (${listed.get(file)} and ${group})`);
      } else {
        listed.set(file, group);
      }
    }
  }
  const normalized = [...new Set(discoveredFiles)].sort();
  const discovered = new Set(normalized);
  return {
    missing: normalized.filter((file) => !listed.has(file)),
    duplicates: duplicates.sort(),
    unknown: [...listed.keys()].filter((file) => !discovered.has(file)).sort(),
  };
}

export async function validateTestClassification({ repoRoot, groups = TEST_GROUPS }) {
  const discoveredFiles = await collectTestFiles(repoRoot);
  const errors = findClassificationErrors({ discoveredFiles, groups });
  const problems = [];
  if (errors.missing.length > 0) {
    problems.push(`unclassified test file(s): ${errors.missing.join(", ")}`);
  }
  if (errors.duplicates.length > 0) {
    problems.push(`test file(s) in more than one group: ${errors.duplicates.join(", ")}`);
  }
  if (errors.unknown.length > 0) {
    problems.push(`classified test file(s) not found: ${errors.unknown.join(", ")}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `Test classification guard failed. ${problems.join("; ")}. ` +
        "Update scripts/suite-groups.mjs so every test file belongs to exactly one group.",
    );
  }
  return discoveredFiles;
}
