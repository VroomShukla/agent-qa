import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCommandArgs } from "../src/cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../src/cli/command-options.js";
import { HELP_TEXTS, USAGES } from "../src/cli/help.js";
import { run } from "../src/cli.js";
import { serverCommandsFromScripts } from "../src/init.js";
import { getProvider } from "../src/requirements/providers/index.js";
import { buildAuthoringContext } from "../src/verification/authoring/context.js";
import { isCloudAuthoringProvider } from "../src/verification/authoring/settings.js";
import {
  collectSensitiveEnvironmentValues,
  redactCapturedText,
} from "../src/verification/project-tests/environment.js";
import { validateBrowserRecipe } from "../src/verification/browser/recipe.js";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const demoRoot = join(repoRoot, "examples", "demo-login-app");
const markdownRoots = [
  "README.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "SUPPORT.md",
  "CODE_OF_CONDUCT.md",
  "RELEASING.md",
];

async function collectFiles(directory, predicate = () => true) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(path, predicate)));
    else if (entry.isFile() && predicate(path)) files.push(path);
  }
  return files;
}

async function collectMarkdownFiles() {
  const files = [];
  for (const rootFile of markdownRoots) files.push(join(repoRoot, rootFile));
  files.push(...(await collectFiles(join(repoRoot, "docs"), (path) => path.endsWith(".md"))));
  files.push(...(await collectFiles(join(repoRoot, "examples"), (path) => path.endsWith(".md"))));
  return files.sort();
}

function toRepoPath(path) {
  return relative(repoRoot, path).replaceAll("\\", "/");
}

function stripFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const marker = line.match(/^```(.*)$/);
    if (marker) {
      fence = fence === null ? marker[1].trim() : null;
      continue;
    }
    if (fence === null) kept.push(line);
  }
  return kept.join("\n");
}

function slugifyHeading(text) {
  return text
    .trim()
    .replaceAll("`", "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function headingAnchors(markdown) {
  const anchors = new Set();
  const counts = new Map();
  let fence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^```/);
    if (marker) {
      fence = fence === null ? true : null;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!heading) continue;
    const base = slugifyHeading(heading[1]);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function extractLinks(markdown) {
  const prose = stripFences(markdown);
  const links = [];
  for (const match of prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    links.push(match[1]);
  }
  return links;
}

function isExternalTarget(target) {
  return /^(?:https?:|mailto:|tel:)/i.test(target);
}

function tokenizeShell(line) {
  const tokens = [];
  let current = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === "\\" && quote === '"' && i + 1 < line.length) {
        const next = line[i + 1];
        if (['"', "\\", "$", "`"].includes(next)) {
          current += next;
          i += 1;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    if (char === "\\" && i + 1 < line.length) {
      current += line[i + 1];
      i += 1;
      started = true;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function splitPipeSegments(line) {
  const segments = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      current += char;
      if (char === "\\" && quote === '"' && i + 1 < line.length) {
        current += line[i + 1];
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "|") {
      segments.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

function validateDocumentedCommandLine(line, fileLabel, { requirePositionals = true } = {}) {
  for (let segment of splitPipeSegments(line)) {
    segment = segment.trim();
    if (segment.startsWith("npx ")) {
      const stripped = segment.replace(/^npx\s+/, "");
      if (/^veriqo(?:\s|$)/.test(stripped)) segment = stripped;
    }
    if (!/^veriqo(?:\s|$)/.test(segment)) continue;
    const trimmed = segment;
    const tokens = tokenizeShell(trimmed);
    if (tokens.length === 0 || tokens[0] !== "veriqo") continue;
    if (tokens.length === 1) continue;
    const top = tokens[1];
    if (top.startsWith("-")) {
      const allowedGlobal = new Set(["--help", "-h", "--version", "-v"]);
      for (const token of tokens.slice(1)) {
        assert.equal(
          allowedGlobal.has(token),
          true,
          `${fileLabel}: unsupported top-level option in "${trimmed}"`,
        );
      }
      continue;
    }

    let key = top;
    if (["integrations", "tasks", "requirements", "verify"].includes(top)) {
      for (let length = 2; length <= 3; length += 1) {
        const candidate = tokens.slice(1, 1 + length).join(" ");
        if (Object.hasOwn(HELP_TEXTS, candidate)) key = candidate;
      }
    }
    assert.equal(
      Object.hasOwn(HELP_TEXTS, key),
      true,
      `${fileLabel}: unknown command in "${trimmed}"`,
    );
    const spec = COMMAND_ARGUMENT_SPECS[key];
    assert.ok(
      spec && spec.positionals !== undefined,
      `${fileLabel}: missing CLI argument specification for "${key}"`,
    );

    const commandLength = key.split(" ").length + 1;
    const argv = [];
    let optionsEnded = false;
    for (let index = commandLength; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (optionsEnded) {
        argv.push(token);
        continue;
      }
      if (token === "--") {
        optionsEnded = true;
        argv.push(token);
        continue;
      }
      if (token === "<" || token === ">") {
        index += 1;
        continue;
      }
      if (
        token === "..." ||
        token.startsWith("[") ||
        (token.startsWith("<") && token.endsWith("]")) ||
        /^<[^>]*\|[^>]*>$/.test(token)
      ) {
        continue;
      }
      argv.push(token);
    }

    let parsed;
    try {
      parsed = parseCommandArgs(argv, spec.options, {
        usage: USAGES[key] ?? null,
        positionals: spec.positionals,
        requiredPositionals: requirePositionals ? (spec.requiredPositionals ?? 0) : 0,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.fail(
        `${fileLabel}: command "${trimmed}" is rejected for "${key}": ${message}`,
      );
    }
    if (parsed.help) continue;
    if (parsed.options.provider !== undefined) {
      const value = parsed.options.provider;
      if (!value.startsWith("<")) {
        assert.equal(
          ["ollama", "gemini"].includes(value),
          true,
          `${fileLabel}: invalid provider "${value}" in "${trimmed}"`,
        );
      }
    }
  }
}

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

async function tempDir(t, prefix = "veriqo-docs-") {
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

function makeRequirement(id, description, criterion, promptId, quote) {
  return {
    id,
    description,
    source: {
      type: "original-prompt",
      promptId,
      followUpIndex: null,
      quote,
    },
    classification: "explicit",
    acceptanceCriteria: [criterion],
    verificationApproach: "Inspect the project and check the criterion.",
    priority: "medium",
    assumptions: [],
    ambiguity: null,
    missingInformation: null,
  };
}

async function createTaskProject(t) {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, "README.md", "# Docs project\n");
  let result = await runCli(["setup", "--json", "--agent", "My Custom Agent"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const prompt = "Build the documented feature.";
  result = await runCli(
    [
      "tasks",
      "add",
      "--agent",
      "My Custom Agent",
      "--session",
      "docs-session",
      "--json",
      prompt,
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const added = JSON.parse(result.stdout);
  return { cwd, taskId: added.task.id, promptId: added.task.originalPrompt.id, prompt };
}

async function createPlannedProject(t, requirements) {
  const cwd = await tempDir(t);
  await writeProjectFile(cwd, "README.md", "# Docs project\n");
  await writeProjectFile(
    cwd,
    "package.json",
    `${JSON.stringify(
      {
        name: "docs-project",
        version: "1.0.0",
        scripts: {
          test: "node --test",
          "test:unit": "node --test test/sample.test.js",
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeProjectFile(
    cwd,
    "test/sample.test.js",
    'import test from "node:test";\nimport assert from "node:assert/strict";\n\ntest("sample test works", () => {\n  assert.equal(1 + 1, 2);\n});\n',
  );
  let result = await runCli(["setup", "--json", "--agent", "My Custom Agent"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const prompt = "Build the documented feature.";
  result = await runCli(
    [
      "tasks",
      "add",
      "--agent",
      "My Custom Agent",
      "--session",
      "docs-session",
      "--json",
      prompt,
    ],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const added = JSON.parse(result.stdout);
  const taskId = added.task.id;
  const promptId = added.task.originalPrompt.id;
  const set = {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "docs-project", directory: resolve(cwd) },
    extractedAt: "2026-12-24T10:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements: requirements.map((entry) =>
      makeRequirement(entry.id, entry.description, entry.criterion, promptId, prompt),
    ),
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
  await writeProjectFile(
    cwd,
    `.agent-qa/requirements/${taskId}.v1.json`,
    `${JSON.stringify(set, null, 2)}\n`,
  );
  result = await runCli(["requirements", "approve", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  result = await runCli(["verify", "plan", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  return { cwd, taskId, runId: planned.runId, planPath: planned.planPath, plan: planned.plan };
}

test("Markdown relative links and heading anchors resolve", async () => {
  const markdownFiles = await collectMarkdownFiles();
  const anchorCache = new Map();
  const errors = [];

  async function anchorsFor(path) {
    if (!anchorCache.has(path)) {
      anchorCache.set(path, headingAnchors(await readFile(path, "utf8")));
    }
    return anchorCache.get(path);
  }

  for (const file of markdownFiles) {
    const content = await readFile(file, "utf8");
    for (const rawTarget of extractLinks(content)) {
      if (isExternalTarget(rawTarget)) continue;
      const hashIndex = rawTarget.indexOf("#");
      const pathPart = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
      const anchor = hashIndex === -1 ? null : decodeURIComponent(rawTarget.slice(hashIndex + 1));
      const targetPath = pathPart
        ? resolve(dirname(file), decodeURIComponent(pathPart))
        : file;
      const rel = toRepoPath(targetPath);
      if (rel.startsWith("..")) {
        errors.push(`${toRepoPath(file)} links outside the repository: ${rawTarget}`);
        continue;
      }
      let exists = true;
      try {
        await access(targetPath);
      } catch {
        exists = false;
      }
      if (!exists) {
        errors.push(`${toRepoPath(file)} links to a missing file: ${rawTarget}`);
        continue;
      }
      if (anchor) {
        const anchors = await anchorsFor(targetPath);
        if (!anchors.has(anchor.toLowerCase())) {
          errors.push(
            `${toRepoPath(file)} links to a missing anchor "${anchor}" in ${rel}`,
          );
        }
      }
    }
  }

  assert.deepEqual(errors, []);
});

test("every Markdown page is reachable from the README", async () => {
  const markdownFiles = await collectMarkdownFiles();
  const known = new Map(markdownFiles.map((file) => [resolve(file), file]));
  const visited = new Set();
  const queue = [resolve(repoRoot, "README.md")];
  visited.add(queue[0]);

  while (queue.length > 0) {
    const current = queue.shift();
    const content = await readFile(current, "utf8");
    for (const rawTarget of extractLinks(content)) {
      if (isExternalTarget(rawTarget) || rawTarget.startsWith("#")) continue;
      const pathPart = rawTarget.split("#")[0];
      if (!pathPart) continue;
      const targetPath = resolve(dirname(current), decodeURIComponent(pathPart));
      if (!known.has(targetPath) || visited.has(targetPath)) continue;
      visited.add(targetPath);
      queue.push(targetPath);
    }
  }

  const unreachable = markdownFiles
    .map((file) => toRepoPath(file))
    .filter((file) => !visited.has(resolve(repoRoot, file)));
  assert.deepEqual(unreachable, []);
});

test("fenced JSON examples and example JSON files are valid", async () => {
  const markdownFiles = await collectMarkdownFiles();
  for (const file of markdownFiles) {
    const content = await readFile(file, "utf8");
    const blocks = content.matchAll(/^```json\r?\n([\s\S]*?)^```\s*$/gm);
    let index = 0;
    for (const block of blocks) {
      index += 1;
      assert.doesNotThrow(
        () => JSON.parse(block[1]),
        `${toRepoPath(file)} JSON block ${index} must parse`,
      );
    }
  }

  const exampleJsonFiles = await collectFiles(
    join(repoRoot, "examples"),
    (path) => path.endsWith(".json"),
  );
  assert.ok(exampleJsonFiles.length >= 6, "demo package and recipes must exist");
  for (const file of exampleJsonFiles) {
    const text = await readFile(file, "utf8");
    assert.doesNotThrow(() => JSON.parse(text), `${toRepoPath(file)} must parse`);
  }

  const recipeFiles = exampleJsonFiles.filter((file) => /[\\/]recipes[\\/]/.test(file));
  assert.ok(recipeFiles.length >= 5, "demo browser recipes must exist");
  for (const file of recipeFiles) {
    const recipe = JSON.parse(await readFile(file, "utf8"));
    const validation = validateBrowserRecipe(recipe);
    assert.equal(
      validation.valid,
      true,
      `${toRepoPath(file)} must be a valid browser recipe: ${validation.errors.join("; ")}`,
    );
  }
});

test("documented test commands reference existing files and packages", async () => {
  const markdownFiles = await collectMarkdownFiles();
  const errors = [];
  const seenCommands = [];
  const seenPrefixes = [];

  async function pathExists(path) {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  for (const file of markdownFiles) {
    const content = await readFile(file, "utf8");
    const label = toRepoPath(file);
    const lines = [];
    let fence = null;
    for (const line of content.split(/\r?\n/)) {
      const marker = line.match(/^```(.*)$/);
      if (marker) {
        if (fence === null) {
          const language = marker[1].trim().toLowerCase();
          fence = ["sh", "bash", "powershell", "pwsh"].includes(language) ? language : "skip";
        } else {
          fence = null;
        }
        continue;
      }
      if (fence && fence !== "skip") lines.push(line);
      if (fence === null) {
        for (const match of line.matchAll(/`([^`\n]+)`/g)) lines.push(match[1]);
      }
    }

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^node\s+--test(?:\s|$)/.test(trimmed)) {
        seenCommands.push(`${label}: ${trimmed}`);
        const tokens = tokenizeShell(trimmed);
        const testFiles = [];
        for (let index = 2; index < tokens.length; index += 1) {
          const token = tokens[index];
          if (token === "--test-name-pattern" || token === "--test-reporter") {
            index += 1;
            continue;
          }
          if (token.startsWith("-")) continue;
          testFiles.push(token);
        }
        for (const testFile of testFiles) {
          const inRepo = await pathExists(resolve(repoRoot, testFile));
          const inDemo = await pathExists(join(demoRoot, testFile));
          if (!inRepo && !inDemo) {
            errors.push(`${label}: documented test path does not exist: ${testFile}`);
          }
        }
      }
      for (const match of trimmed.matchAll(/npm test --prefix\s+([^\s`"]+)/g)) {
        const prefix = match[1].replace(/[.,;]+$/, "");
        seenPrefixes.push(`${label}: ${prefix}`);
        const packagePath = resolve(repoRoot, prefix, "package.json");
        if (!(await pathExists(packagePath))) {
          errors.push(`${label}: documented npm prefix has no package.json: ${prefix}`);
          continue;
        }
        const manifest = JSON.parse(await readFile(packagePath, "utf8"));
        if (typeof manifest.scripts?.test !== "string") {
          errors.push(`${label}: documented npm prefix has no test script: ${prefix}`);
        }
      }
    }
  }

  assert.ok(seenCommands.length > 0, "the documentation must contain at least one node --test command");
  assert.ok(seenPrefixes.length > 0, "the documentation must contain the demo npm test command");
  assert.deepEqual(errors, []);
});

test("CLI reference covers every canonical usage and documented commands use real options and arguments", async () => {
  const cliReference = await readFile(join(repoRoot, "docs", "cli-reference.md"), "utf8");
  for (const [key, usage] of Object.entries(USAGES)) {
    assert.equal(
      cliReference.includes(usage),
      true,
      `docs/cli-reference.md must include the usage for ${key}: ${usage}`,
    );
  }

  const markdownFiles = await collectMarkdownFiles();
  for (const file of markdownFiles) {
    const content = await readFile(file, "utf8");
    const fileLabel = toRepoPath(file);
    let fence = null;
    for (const line of content.split(/\r?\n/)) {
      const marker = line.match(/^```(.*)$/);
      if (marker) {
        if (fence === null) {
          const language = marker[1].trim().toLowerCase();
          fence = ["sh", "bash", "powershell", "pwsh"].includes(language) ? language : "skip";
        } else {
          fence = null;
        }
        continue;
      }
      if (fence && fence !== "skip") validateDocumentedCommandLine(line, fileLabel);
    }

    const prose = stripFences(content);
    for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
      validateDocumentedCommandLine(match[1], fileLabel, { requirePositionals: false });
    }
  }
});

test("documented command validation rejects inline flag values and missing option values", () => {
  assert.doesNotThrow(() =>
    validateDocumentedCommandLine("veriqo verify run <run-id> --json", "regression"),
  );
  assert.throws(
    () => validateDocumentedCommandLine("veriqo verify run <run-id> --json=true", "regression"),
    /Option --json does not take a value\./,
  );
  assert.doesNotThrow(() =>
    validateDocumentedCommandLine(
      "veriqo requirements configure --provider ollama --model qwen2.5-coder:7b --json",
      "regression",
    ),
  );
  assert.throws(
    () =>
      validateDocumentedCommandLine(
        "veriqo requirements configure --provider ollama --model --json",
        "regression",
      ),
    /Missing value for --model\./,
  );
});

test("documentation privacy wording and platform limits are present", async () => {
  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  assert.match(readme, /\.agent-qa\/\.gitignore/);
  assert.match(readme, /does not edit your root `\.gitignore`/);
  assert.match(readme, /does not manage `\.env` files/);

  const security = await readFile(join(repoRoot, "docs", "security-and-privacy.md"), "utf8");
  assert.match(security, /O_NOFOLLOW/);
  assert.match(security, /Windows/);
  assert.match(security, /not a defense/i);
  assert.match(security, /time-of-check to time-of-use/i);
  assert.match(security, /GEMINI_API_KEY/);
  assert.match(security, /does not edit your root `\.gitignore`/);
  assert.match(security, /does not manage `\.env` files/);
});

test("README, docs, and examples use Veriqo branding and current commands", async () => {
  const files = await collectMarkdownFiles();
  files.push(
    ...(await collectFiles(join(repoRoot, "examples"), (path) => /\.(?:js|json|html|css)$/.test(path))),
  );
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const name = toRepoPath(file);
    assert.doesNotMatch(text, /\bAgent QA\b/, `${name} contains stale Agent QA branding`);
    assert.doesNotMatch(
      text,
      /\bagent-qa\s+(?:init|setup|integrations|tasks|requirements|verify|--help|--version)\b/,
      `${name} contains a legacy agent-qa command`,
    );
    assert.doesNotMatch(
      text,
      /(?:npx|npm (?:run|exec|install))[^\n]*\bagent-qa\b/,
      `${name} contains a legacy package command`,
    );
  }
});

test("requirements status documentation matches actual CLI behavior", async (t) => {
  const { cwd, taskId } = await createTaskProject(t);

  let result = await runCli(["requirements", "status", taskId], cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^Requirement set: none$/m);
  assert.match(result.stdout, /^Status: not-generated$/m);

  result = await runCli(["requirements", "status", taskId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.taskId, taskId);
  assert.equal(status.requirementSet, null);
  assert.equal(status.status, "not-generated");

  const missingTaskId = "task-00000000-0000-4000-8000-000000000000";
  result = await runCli(["requirements", "status", missingTaskId], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Code: TASK_NOT_FOUND$/m);

  const cliReference = await readFile(join(repoRoot, "docs", "cli-reference.md"), "utf8");
  assert.match(cliReference, /Requirement set: none/);
  assert.match(cliReference, /Status: not-generated/);
  assert.match(cliReference, /returns `requirementSet: null`/);
  assert.match(cliReference, /exits `0`/);
  assert.match(cliReference, /TASK_NOT_FOUND/);
  assert.doesNotMatch(
    cliReference,
    /fails with `REQUIREMENT_SET_NOT_FOUND` or `TASK_NOT_FOUND` when related records are missing/,
  );
});

test("project-test mapping documentation matches actual append behavior", async (t) => {
  const { cwd, runId, plan } = await createPlannedProject(t, [
    {
      id: "REQ-001",
      description: "The sample tests pass.",
      criterion: "The sample tests pass.",
    },
  ]);
  assert.ok(plan.testCatalog.length >= 2, "the plan needs at least two test candidates");
  const [firstTest, secondTest] = plan.testCatalog;

  let result = await runCli(
    ["verify", "map", runId, "REQ-001", "1", firstTest.id, "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const firstMapping = JSON.parse(result.stdout);

  result = await runCli(
    ["verify", "map", runId, "REQ-001", "1", secondTest.id, "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  const secondMapping = JSON.parse(result.stdout);
  assert.notEqual(secondMapping.checkId, firstMapping.checkId);

  result = await runCli(["verify", "show", runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const shown = JSON.parse(result.stdout);
  const requirement = shown.plan.requirements.find((entry) => entry.requirementId === "REQ-001");
  const criterion = requirement.criteria[0];
  assert.equal(criterion.method, "project-tests");
  assert.equal(criterion.checks.length, 2);
  assert.deepEqual(
    criterion.checks.map((check) => check.testId),
    [firstTest.id, secondTest.id],
  );
  assert.deepEqual(
    criterion.checks.map((check) => check.id),
    [firstMapping.checkId, secondMapping.checkId],
  );

  const cliReference = await readFile(join(repoRoot, "docs", "cli-reference.md"), "utf8");
  const projectTests = await readFile(
    join(repoRoot, "docs", "workflows", "project-tests.md"),
    "utf8",
  );
  for (const [label, text] of [
    ["cli-reference.md", cliReference],
    ["workflows/project-tests.md", projectTests],
  ]) {
    assert.match(text, /already uses `project-tests`/, `${label} must describe existing mappings`);
    assert.match(text, /appends another check/, `${label} must describe append behavior`);
    assert.match(text, /replaces/i, `${label} must describe replacement of other methods`);
  }
  assert.doesNotMatch(
    cliReference,
    /Replaces existing checks on that criterion with the project-test check\./,
  );
});

test("NOT TESTED behavior and completed-run recovery match actual CLI behavior", async (t) => {
  const { cwd, runId, planPath } = await createPlannedProject(t, [
    {
      id: "REQ-001",
      description: "The login page is visible.",
      criterion: "The login page is visible.",
    },
  ]);
  const plan = JSON.parse(await readFile(planPath, "utf8"));
  plan.browser = {
    ...(plan.browser && typeof plan.browser === "object" ? plan.browser : {}),
    engine: "playwright",
    browser: "chromium",
    baseUrl: "http://127.0.0.1:4173/",
  };
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  await writeProjectFile(
    cwd,
    "browser-recipe.json",
    `${JSON.stringify(
      {
        steps: [
          { action: "goto", path: "/" },
          { action: "expect-visible", locator: { role: "heading", name: "Sign in" } },
        ],
      },
      null,
      2,
    )}\n`,
  );

  let result = await runCli(
    ["verify", "browser", "map", runId, "REQ-001", "1", "browser-recipe.json", "--json"],
    cwd,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).check.method, "browser");

  result = await runCli(["verify", "run", runId, "--json"], cwd);
  assert.equal(result.status, 0, result.stderr);
  const executed = JSON.parse(result.stdout);
  assert.equal(executed.status, "completed");
  assert.equal(executed.overallResult, "NOT TESTED");
  assert.equal(executed.verdicts[0].verdict, "NOT TESTED");
  await access(executed.reportPaths.json);
  await access(executed.reportPaths.markdown);
  await access(executed.evidenceIndexPath);
  const originalReport = await readFile(executed.reportPaths.json, "utf8");

  result = await runCli(["verify", "run", runId, "--json"], cwd);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const rerunError = JSON.parse(result.stderr);
  assert.equal(rerunError.ok, false);
  assert.equal(rerunError.error.code, "RUN_ALREADY_COMPLETED");
  assert.match(rerunError.error.message, /Create a new plan/);
  assert.equal(await readFile(executed.reportPaths.json, "utf8"), originalReport);

  const cliReference = await readFile(join(repoRoot, "docs", "cli-reference.md"), "utf8");
  assert.match(cliReference, /An invalid plan, including an unsafe command or unsafe check, fails before evidence or reports are written/);
  assert.match(cliReference, /A valid plan can complete with `NOT TESTED`/);
  assert.match(cliReference, /writes `NOT TESTED` evidence and reports/);
  assert.doesNotMatch(
    cliReference,
    /An invalid plan, missing prerequisite, or unsafe check fails before evidence or reports are written/,
  );

  const troubleshooting = await readFile(join(repoRoot, "docs", "troubleshooting.md"), "utf8");
  const sectionStart = troubleshooting.indexOf("### Browser check is `NOT TESTED`");
  assert.ok(sectionStart >= 0, "troubleshooting must have the browser NOT TESTED section");
  const nextSection = troubleshooting.indexOf("\n### ", sectionStart + 1);
  const browserSection = troubleshooting.slice(
    sectionStart,
    nextSection === -1 ? troubleshooting.length : nextSection,
  );
  assert.match(browserSection, /Completed runs cannot be rerun/);
  assert.match(browserSection, /RUN_ALREADY_COMPLETED/);
  assert.match(browserSection, /veriqo verify plan <task-id>/);
  assert.match(browserSection, /veriqo verify run <new-run-id>/);
  assert.doesNotMatch(browserSection, /run the check again/i);
});

test("local Ollama and cloud consent documentation matches provider classification", async () => {
  const ollama = getProvider("ollama");
  const gemini = getProvider("gemini");
  assert.ok(ollama, "ollama provider must exist");
  assert.ok(gemini, "gemini provider must exist");

  const classificationCases = [
    [ollama, "http://localhost:11434", false],
    [ollama, "http://localhost:11435/custom", false],
    [ollama, "http://127.0.0.1:11434", false],
    [ollama, "http://[::1]:11434", false],
    [ollama, "http://192.0.2.10:11434", true],
    [ollama, "https://ollama.example.test", true],
    [gemini, gemini.defaultEndpoint, true],
    [gemini, "http://127.0.0.1:8080/v1beta", true],
  ];
  for (const [provider, endpoint, expectedCloud] of classificationCases) {
    assert.equal(
      isCloudAuthoringProvider(provider, endpoint),
      expectedCloud,
      `${provider.id} at ${endpoint} cloud classification`,
    );
  }

  const pages = [
    "docs/cli-reference.md",
    "docs/security-and-privacy.md",
    "docs/workflows/ai-authoring.md",
    "docs/configuration.md",
    "docs/troubleshooting.md",
  ];
  for (const page of pages) {
    const text = await readFile(join(repoRoot, ...page.split("/")), "utf8");
    assert.match(text, /Gemini always requires `--allow-cloud`/, `${page} must state Gemini consent rule`);
    assert.match(
      text,
      /A local Ollama endpoint on `localhost`, `127\.0\.0\.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL\./,
      `${page} must state local Ollama consent exception`,
    );
    assert.match(
      text,
      /non-default Gemini host\/address/,
      `${page} must describe Gemini warning classification by host/address`,
    );
  }

  const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /`--preview` is optional/);
  assert.doesNotMatch(changelog, /Cloud authoring requires `--preview`/);
  assert.doesNotMatch(changelog, /requires? `--preview`/i);

  const aiAuthoring = await readFile(
    join(repoRoot, "docs", "workflows", "ai-authoring.md"),
    "utf8",
  );
  assert.match(aiAuthoring, /`--preview` is optional/);
  assert.doesNotMatch(aiAuthoring, /requires? `--preview`/i);
});

test("authoring context privacy documentation matches generated context", async () => {
  const requirement = {
    id: "REQ-001",
    description: "The login page is visible.",
    acceptanceCriteria: ["The login page is visible."],
    classification: "explicit",
    priority: "high",
    verificationApproach: "Inspect the page.",
    ambiguity: null,
    missingInformation: null,
    source: {
      type: "original-prompt",
      promptId: "prompt-1",
      followUpIndex: null,
      quote: "Build the page.",
    },
    assumptions: [],
  };
  const snapshot = {
    version: 1,
    requirements: [requirement],
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
  };
  const plan = {
    requirements: [
      {
        requirementId: "REQ-001",
        description: requirement.description,
        method: "manual-review",
        reason: "Needs review.",
        criteria: [
          {
            index: 0,
            criterion: requirement.acceptanceCriteria[0],
            method: "manual-review",
            reason: "Needs review.",
            checks: [],
          },
        ],
      },
    ],
    testCatalog: [
      {
        id: "TEST-0001",
        method: "project-tests",
        kind: "package-script",
        label: "npm run test",
        testFile: "test/login.test.js",
        script: "test",
        packageManager: "npm",
        command: {
          executable: "/secret/bin/npm",
          args: ["run", "test", "--ignore-scripts"],
          cwd: ".",
          workingDirectory: ".",
          timeoutMs: 60000,
          env: { SECRET_ENV_VALUE: "secret-test-value" },
          additionalEnv: ["SECRET_ENV_VALUE"],
        },
      },
    ],
  };
  const built = buildAuthoringContext({
    run: { id: "run-docs", taskId: "task-docs" },
    plan,
    snapshot,
    task: { agentName: "Claude Code" },
    config: {
      project: {
        name: "docs-project",
        setup: {
          languages: ["JavaScript"],
          manifests: ["package.json"],
          packageManager: "npm",
          scripts: { test: "node --test" },
        },
      },
    },
    includedFileEntries: [],
  });
  assert.equal(built.context.testCatalog.length, 1);
  const catalogEntry = built.context.testCatalog[0];
  assert.equal(catalogEntry.label, "npm run test");
  assert.equal(catalogEntry.testFile, "test/login.test.js");
  assert.equal(catalogEntry.script, "test");
  assert.equal(catalogEntry.timeoutMs, 60000);
  for (const field of ["command", "executable", "args", "env", "additionalEnv"]) {
    assert.equal(
      Object.hasOwn(catalogEntry, field),
      false,
      `the generated context must not include ${field}`,
    );
  }
  assert.equal(built.text.includes("/secret/bin/npm"), false);
  assert.equal(built.text.includes("secret-test-value"), false);

  const pages = [
    "docs/cli-reference.md",
    "docs/security-and-privacy.md",
    "docs/workflows/ai-authoring.md",
  ];
  for (const page of pages) {
    const text = await readFile(join(repoRoot, ...page.split("/")), "utf8");
    assert.match(
      text,
      /Labels can include command text, such as `npm run test`\./,
      `${page} must describe test label command text`,
    );
    assert.match(
      text,
      /Structured executable paths, arguments, and environment values are not sent\./,
      `${page} must describe excluded structured command fields`,
    );
  }
});

test("project-test environment redaction documentation matches redaction behavior", async () => {
  const env = {
    API_TOKEN: "sensitive-value-123",
    PLAIN_VALUE: "plain-value-456",
    DEMO_MODE: "demo-mode-789",
  };
  const secrets = collectSensitiveEnvironmentValues(env, ["DEMO_MODE"]);
  assert.equal(secrets.includes("sensitive-value-123"), true);
  assert.equal(secrets.includes("demo-mode-789"), true);
  assert.equal(secrets.includes("plain-value-456"), false);

  const redacted = redactCapturedText(
    "sensitive-value-123 plain-value-456 demo-mode-789",
    { env, additionalEnv: ["DEMO_MODE"] },
  );
  assert.equal(redacted.includes("sensitive-value-123"), false);
  assert.equal(redacted.includes("demo-mode-789"), false);
  assert.equal(redacted.includes("plain-value-456"), true);
  assert.match(redacted, /\[REDACTED\]/);

  const projectTests = await readFile(
    join(repoRoot, "docs", "workflows", "project-tests.md"),
    "utf8",
  );
  assert.match(projectTests, /sensitive-named parent environment variables/);
  assert.match(projectTests, /values of explicitly approved `--env` variables/);
  assert.match(projectTests, /Redaction does not cover every parent environment variable/);

  const security = await readFile(join(repoRoot, "docs", "security-and-privacy.md"), "utf8");
  assert.match(security, /sensitive-named parent environment variables/);
  assert.match(security, /explicitly approved `--env` variables/);
  assert.match(security, /It does not redact every parent environment variable/);
});

test("server script suggestion documentation matches detection behavior", async () => {
  const scripts = {
    dev: "node a.js",
    "dev:web": "node b.js",
    development: "node c.js",
    "preview:api": "node d.js",
    start: "node e.js",
    test: "node f.js",
    "Start:Server": "node g.js",
    "dev-web": "node h.js",
  };
  const commands = serverCommandsFromScripts(scripts, "npm");
  for (const expected of [
    "npm run dev",
    "npm run dev:web",
    "npm run preview:api",
    "npm run start",
    "npm run Start:Server",
  ]) {
    assert.equal(commands.includes(expected), true, `expected suggestion ${expected}`);
  }
  for (const excluded of ["npm run development", "npm run test", "npm run dev-web"]) {
    assert.equal(commands.includes(excluded), false, `unexpected suggestion ${excluded}`);
  }

  const configuration = await readFile(join(repoRoot, "docs", "configuration.md"), "utf8");
  assert.match(configuration, /names that equal `dev`, `develop`, `serve`, `server`, `start`, or `preview`/);
  assert.match(configuration, /followed by a colon/);
  assert.match(configuration, /Matching is case-insensitive/);
  assert.doesNotMatch(configuration, /with or without a suffix/);
});

test("installation, malformed settings, and platform examples stay consistent", async () => {
  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  const quickstart = await readFile(join(repoRoot, "docs", "quickstart.md"), "utf8");
  const upgrading = await readFile(join(repoRoot, "docs", "upgrading.md"), "utf8");
  for (const [label, text] of [
    ["README.md", readme],
    ["docs/quickstart.md", quickstart],
    ["docs/upgrading.md", upgrading],
  ]) {
    assert.match(
      text,
      /If you did not install globally, replace `veriqo` with `npx veriqo` in each command\./,
      `${label} must explain how to continue with npx`,
    );
    assert.match(text, /npm install --global veriqo/, `${label} must show global install`);
    assert.match(text, /npx veriqo init|npx veriqo --version/, `${label} must show npx usage`);
    assert.match(
      text,
      /not yet published on npm/i,
      `${label} must state that Veriqo 0.1.0 is not yet published on npm`,
    );
  }

  const integrations = await readFile(join(repoRoot, "docs", "integrations.md"), "utf8");
  const cliReference = await readFile(join(repoRoot, "docs", "cli-reference.md"), "utf8");
  for (const [label, text] of [
    ["docs/integrations.md", integrations],
    ["docs/cli-reference.md", cliReference],
  ]) {
    assert.match(text, /`invalid-settings` and exits `0`/, `${label} must document status success`);
    assert.match(
      text,
      /`integrations install` and `integrations remove` fail/,
      `${label} must document install/remove failure`,
    );
  }
  assert.doesNotMatch(integrations, /malformed, JSON, install, and remove/);

  const manualAgent = await readFile(
    join(repoRoot, "docs", "workflows", "manual-agent.md"),
    "utf8",
  );
  assert.match(
    manualAgent,
    /```sh\r?\nveriqo tasks add --agent "My Custom Agent" --session manual-demo < prompt\.txt\r?\n```/,
  );
  assert.match(
    manualAgent,
    /```powershell\r?\n\(Get-Content prompt\.txt -Raw\)\.TrimEnd\(\) \| veriqo tasks add --agent "My Custom Agent" --session manual-demo\r?\n```/,
  );
  assert.match(manualAgent, /<` is not a redirection operator/);
});

test("package version, lockfile, changelog, and release status stay aligned", async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(join(repoRoot, "package-lock.json"), "utf8"));
  const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");

  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);

  const versionPattern = pkg.version.replaceAll(".", "\\.");
  assert.match(
    changelog,
    new RegExp(`^## ${versionPattern} - (?:Unreleased|\\d{4}-\\d{2}-\\d{2})$`, "m"),
    "CHANGELOG.md must have a version heading for the package version",
  );
  const versionHeadings = [
    ...changelog.matchAll(/^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) - .+$/gm),
  ];
  assert.equal(
    versionHeadings.filter((match) => match[1] === pkg.version).length,
    1,
    "CHANGELOG.md must have exactly one heading for the current package version",
  );
  assert.match(
    changelog,
    /not yet[^.\n]*published on npm/i,
    "CHANGELOG.md must not imply that the current version is published on npm",
  );
});

test("documentation pages do not contain known contradictory or stale claims", async () => {
  const forbidden = [
    /fails with `REQUIREMENT_SET_NOT_FOUND` or `TASK_NOT_FOUND` when related records are missing/,
    /Replaces existing checks on that criterion with the project-test check/,
    /An invalid plan, missing prerequisite, or unsafe check fails before evidence or reports are written/,
    /run the check again or create a new run/i,
    /Cloud providers and non-default or custom endpoints require `--allow-cloud`/,
    /Allow sending context to Gemini or a non-default or custom endpoint/,
    /Cloud providers, including Gemini, always print a warning/,
    /non-default Gemini endpoints?/,
    /Test commands and executable paths are not sent/,
    /Test catalog metadata without commands or executable paths/,
    /for values of parent environment variables and approved additional variables/,
    /Malformed or non-object settings JSON stops install and remove/,
    /malformed, JSON, install, and remove/,
    /Cloud authoring requires `--preview`/,
    /Requirement and provider identifiers are case-sensitive/,
    /with or without a suffix/,
    /Then run the check again/,
  ];
  const markdownFiles = await collectMarkdownFiles();
  for (const file of markdownFiles) {
    const text = await readFile(file, "utf8");
    const name = toRepoPath(file);
    for (const pattern of forbidden) {
      assert.doesNotMatch(text, pattern, `${name} contains a stale or contradictory claim: ${pattern}`);
    }
  }
});
