import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoPackage = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
const binSourcePath = "bin/agent-qa.js";

// Keep these rules in sync with test/privacy.test.js. Personal markers use split
// pieces so this test file does not match its own scanner.
const PRIVACY_PERSONAL_MARKERS = [
  ["c:", "\\", "users"].join(""),
  ["c:", "/", "users"].join(""),
  ["qa-", "integration-", "tests"].join(""),
  ["raj", "an"].join(""),
];
const PRIVACY_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
];

function findPackagedPrivacyHits(text) {
  const hits = [];
  const lower = text.toLowerCase();
  for (const marker of PRIVACY_PERSONAL_MARKERS) {
    if (lower.includes(marker)) hits.push("personal marker");
  }
  for (const pattern of PRIVACY_SECRET_PATTERNS) {
    if (pattern.test(text)) hits.push(`secret pattern ${pattern}`);
  }
  return hits;
}

function readNulTerminated(buffer, start, length) {
  const data = buffer.subarray(start, start + length);
  const end = data.indexOf(0);
  return data.subarray(0, end === -1 ? data.length : end).toString("utf8");
}

function parseTarOctal(buffer, start, length) {
  const text = buffer
    .subarray(start, start + length)
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid tar octal field: ${text}`);
  }
  return parseInt(text, 8);
}

function parsePaxHeader(data) {
  const fields = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw new Error("Malformed PAX header: missing length separator.");
    const length = Number(data.subarray(offset, space).toString("ascii"));
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) {
      throw new Error("Malformed PAX header: invalid record length.");
    }
    if (data[offset + length - 1] !== 0x0a) {
      throw new Error("Malformed PAX header: missing record newline.");
    }
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals < 0) throw new Error("Malformed PAX header: missing value separator.");
    fields[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return fields;
}

function readTarGzEntries(archiveBuffer) {
  const tar = gunzipSync(archiveBuffer);
  const entries = [];
  let offset = 0;
  let pendingPath = null;
  let pendingSize = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readNulTerminated(header, 0, 100);
    const prefix = readNulTerminated(header, 345, 155);
    const headerSize = parseTarOctal(header, 124, 12);
    const size = pendingSize ?? headerSize;
    if (pendingSize !== null) pendingSize = null;
    const typeByte = header[156];
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const dataStart = offset + 512;
    if (dataStart + size > tar.length) throw new Error("Truncated tar archive.");
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === "x") {
      const fields = parsePaxHeader(data);
      if (fields.path !== undefined) pendingPath = fields.path;
      if (fields.size !== undefined) pendingSize = Number(fields.size);
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      pendingPath = readNulTerminated(data, 0, data.length);
      continue;
    }
    const entryPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
    pendingPath = null;
    if (type === "0" || type === "7") {
      entries.push({ path: entryPath, data });
    }
  }
  return entries;
}

test("packed archive privacy scanner detects sensitive values and allows placeholders", () => {
  const secretSamples = [
    `-----BEGIN ${"RSA PRIVATE KEY"}-----`,
    `AKIA${"ABCDEFGHIJKLMNOP"}`,
    `AIza${"A".repeat(35)}`,
    `ghp_${"A".repeat(24)}`,
    `github_pat_${"A".repeat(24)}`,
  ];
  for (const sample of secretSamples) {
    assert.notEqual(
      findPackagedPrivacyHits(`value=${sample}`).length,
      0,
      `The privacy scanner must detect ${sample.slice(0, 12)}`,
    );
  }
  assert.notEqual(
    findPackagedPrivacyHits(`path=${"c:"}${ "/"}${"users"}/demo`).length,
    0,
    "The privacy scanner must detect personal markers",
  );
  const placeholders = 'GEMINI_API_KEY="your-api-key"\nhttp://localhost:11434\nhttps://example.test/\n';
  assert.deepEqual(findPackagedPrivacyHits(placeholders), []);
});

function quoteWindowsArgument(value) {
  if (typeof value !== "string" || /[\r\n"]/.test(value)) {
    throw new Error("Unsafe argument for the Windows npm command wrapper.");
  }
  if (/^[A-Za-z0-9:._/=-]+$/.test(value)) return value;
  if (/[&|<>^%!()]/.test(value)) {
    throw new Error("Unsafe argument for the Windows npm command wrapper.");
  }
  return `"${value}"`;
}

function runNpm(args, cwd = repoRoot) {
  const options = { cwd, encoding: "utf8" };
  if (process.env.npm_execpath) {
    return spawnSync(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    const commandLine = ["npm.cmd", ...args.map(quoteWindowsArgument)].join(" ");
    return spawnSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync("npm", args, options);
}

function runDirectShim(projectDir, args) {
  const binDir = join(projectDir, "node_modules", ".bin");
  if (process.platform === "win32") {
    const shim = join(binDir, "veriqo.cmd");
    const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    const quote = (value) => `"${value}"`;
    const commandLine = [quote(shim), ...args.map(quote)].join(" ");
    return spawnSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd: projectDir,
      encoding: "utf8",
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(join(binDir, "veriqo"), args, {
    cwd: projectDir,
    encoding: "utf8",
  });
}

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

test("package metadata and public files use Veriqo branding", async () => {
  assert.equal(repoPackage.name, "veriqo");
  assert.deepEqual(repoPackage.bin, { veriqo: `./${binSourcePath}` });
  assert.equal(repoPackage.scripts["agent-qa"], undefined);
  assert.equal(typeof repoPackage.scripts.veriqo, "string");
  for (const script of ["test", "test:offline", "test:package", "test:browser", "test:real-agents"]) {
    assert.equal(typeof repoPackage.scripts[script], "string", `package script ${script} is required`);
  }
  for (const required of [
    "bin/",
    "src/",
    "scripts/",
    "docs/",
    "examples/",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "SUPPORT.md",
    "CODE_OF_CONDUCT.md",
    "RELEASING.md",
  ]) {
    assert.equal(repoPackage.files.includes(required), true, `files must include ${required}`);
  }
  assert.equal(repoPackage.engines.node, ">=24");
  assert.equal(repoPackage.license, "MIT");
  assert.equal(repoPackage.repository.url, "git+https://github.com/VroomShukla/veriqo.git");
  assert.equal(repoPackage.homepage, "https://github.com/VroomShukla/veriqo#readme");
  assert.equal(repoPackage.bugs.url, "https://github.com/VroomShukla/veriqo/issues");
  assert.equal(repoPackage.keywords.includes("veriqo"), true);

  const lock = JSON.parse(await readFile(join(repoRoot, "package-lock.json"), "utf8"));
  assert.equal(lock.name, "veriqo");
  assert.equal(lock.version, repoPackage.version);
  assert.equal(lock.packages[""].name, "veriqo");
  assert.equal(lock.packages[""].version, repoPackage.version);
  assert.equal(lock.packages[""].engines.node, ">=24");
  assert.deepEqual(lock.packages[""].bin, { veriqo: binSourcePath });

  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  assert.match(readme, /^# Veriqo\n/);
  assert.match(readme, /Node\.js 24 or newer/);
  assert.match(readme, /npm install --global veriqo/);
  assert.match(readme, /npx veriqo init/);
  assert.match(readme, /\.agent-qa\//);
  assert.doesNotMatch(readme, /\bAgent QA\b/);
  assert.doesNotMatch(readme, /\bagent-qa\s+(?:init|setup|integrations|tasks|requirements|verify|--help|--version)\b/);
  assert.doesNotMatch(readme, /npm (?:run|exec|install)[^\n]*\bagent-qa\b/);

  for (const file of ["AGENTS.md", "LICENSE"]) {
    const text = await readFile(join(repoRoot, file), "utf8");
    assert.doesNotMatch(text, /\bAgent QA\b/, `${file} must use Veriqo branding`);
  }
});

test("user-facing source files contain no stale Agent QA branding or commands", async () => {
  const files = [
    join(repoRoot, "package.json"),
    join(repoRoot, "README.md"),
    ...(await collectFiles(join(repoRoot, "bin"))),
    ...(await collectFiles(join(repoRoot, "src"))),
    ...(await collectFiles(join(repoRoot, "scripts"))),
  ];

  for (const path of files) {
    const name = relative(repoRoot, path).replaceAll("\\", "/");
    const text = await readFile(path, "utf8");
    assert.doesNotMatch(text, /\bAgent QA\b/, `${name} contains stale Agent QA branding`);
    assert.doesNotMatch(
      text,
      /\bagent-qa\s+(?:init|setup|integrations|tasks|requirements|verify|--help|--version)\b/,
      `${name} contains a legacy agent-qa command example`,
    );
    assert.doesNotMatch(
      text,
      /(?:npx|npm (?:run|exec))[^\n]*\bagent-qa\b/,
      `${name} contains a legacy agent-qa package command`,
    );
  }
});

test("packed archive validates contents and installs in a clean project prefix", async (t) => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "veriqo-package-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const packDir = join(tempRoot, "pack");
  const projectDir = join(tempRoot, "clean install prefix caf\u00e9 \u5de5\u4f5c");
  await mkdir(packDir);
  await mkdir(projectDir);
  await writeFile(
    join(projectDir, "package.json"),
    `${JSON.stringify({ name: "veriqo-package-check", version: "1.0.0", private: true }, null, 2)}\n`,
  );

  const pack = runNpm(["pack", "--json", "--pack-destination", packDir]);
  assert.equal(pack.status, 0, `${pack.stdout}\n${pack.stderr}`);
  const start = pack.stdout.indexOf("[");
  const end = pack.stdout.lastIndexOf("]");
  assert.ok(start >= 0 && end > start, `npm pack did not return JSON: ${pack.stdout}`);
  const [packed] = JSON.parse(pack.stdout.slice(start, end + 1));
  assert.equal(packed.name, "veriqo");
  assert.equal(packed.version, repoPackage.version);

  const packedPaths = packed.files.map((file) => file.path);
  const repoDocs = (await collectFiles(join(repoRoot, "docs"))).map((file) =>
    relative(repoRoot, file).replaceAll("\\", "/"),
  );
  const repoExamples = (await collectFiles(join(repoRoot, "examples"))).map((file) =>
    relative(repoRoot, file).replaceAll("\\", "/"),
  );
  const requiredPackedFiles = [
    "LICENSE",
    "README.md",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "SUPPORT.md",
    "CODE_OF_CONDUCT.md",
    "RELEASING.md",
    "package.json",
    binSourcePath,
    "scripts/check-syntax.js",
    "scripts/run-tests.mjs",
    "scripts/suite-groups.mjs",
    "src/cli.js",
    ...repoDocs,
    ...repoExamples,
  ];
  for (const required of new Set(requiredPackedFiles)) {
    assert.equal(packedPaths.includes(required), true, `The archive must include ${required}`);
  }
  assert.ok(repoDocs.includes("docs/index.md"));
  assert.ok(repoExamples.includes("examples/demo-login-app/test/login.test.js"));

  const allowedTopLevel = new Set([
    "bin",
    "src",
    "scripts",
    "docs",
    "examples",
    "package.json",
    "README.md",
    "LICENSE",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "SUPPORT.md",
    "CODE_OF_CONDUCT.md",
    "RELEASING.md",
  ]);
  const forbiddenPrefixes = [
    "test/",
    ".github/",
    ".agent-qa/",
    "sources/",
    "node_modules/",
    ".git/",
    "coverage/",
    "dist/",
    ".freebuff/",
    ".claude/",
    ".codex/",
    ".cursor/",
    ".gemini/",
    ".agents/",
  ];
  for (const packedPath of packedPaths) {
    const topLevel = packedPath.split("/")[0];
    assert.equal(
      allowedTopLevel.has(topLevel),
      true,
      `The archive must not include an unexpected top-level entry: ${packedPath}`,
    );
    for (const prefix of forbiddenPrefixes) {
      assert.equal(
        packedPath.startsWith(prefix),
        false,
        `The archive must exclude ${prefix}: ${packedPath}`,
      );
    }
    assert.equal(packedPath.includes(".env"), false, `The archive must exclude env files: ${packedPath}`);
    assert.equal(packedPath.endsWith(".tgz"), false, `The archive must not include tarballs: ${packedPath}`);
    assert.equal(packedPath.endsWith(".tmp"), false, `The archive must not include temp files: ${packedPath}`);
    assert.equal(packedPath.includes("package-lock.json"), false, "The archive must exclude lockfiles");
  }

  const readmeText = await readFile(join(repoRoot, "README.md"), "utf8");
  for (const match of readmeText.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1];
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
    const targetPath = target.split("#")[0];
    if (!targetPath) continue;
    assert.equal(
      packedPaths.includes(targetPath),
      true,
      `README link target must be in the package: ${target}`,
    );
  }

  const binEntry = packed.files.find((file) => file.path === binSourcePath);
  if (process.platform !== "win32") {
    assert.notEqual(binEntry.mode & 0o111, 0, "The packed CLI entry point must be executable.");
  }
  const gitMode = spawnSync("git", ["ls-files", "-s", "--", binSourcePath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (gitMode.status === 0 && gitMode.stdout.trim()) {
    assert.match(gitMode.stdout, /^100755 /m, "Git must track the CLI entry point as executable.");
  } else if (process.platform !== "win32") {
    const mode = (await stat(join(repoRoot, binSourcePath))).mode;
    assert.notEqual(mode & 0o111, 0, "The CLI entry point must be executable.");
  }

  const tarball = join(packDir, packed.filename);
  const archiveEntries = readTarGzEntries(await readFile(tarball)).map((entry) => ({
    path: entry.path.replace(/^package\//, ""),
    data: entry.data,
  }));
  assert.deepEqual(
    archiveEntries.map((entry) => entry.path).sort(),
    [...packedPaths].sort(),
    "The scanned archive entries must match npm pack metadata.",
  );
  const archivePrivacyHits = [];
  const scannedArchivePaths = [];
  for (const entry of archiveEntries) {
    if (entry.data.includes(0)) continue;
    const text = entry.data.toString("utf8");
    const hits = findPackagedPrivacyHits(text);
    if (hits.length > 0) {
      archivePrivacyHits.push(`${entry.path}: ${hits.join(", ")}`);
    }
    scannedArchivePaths.push(entry.path);
  }
  assert.deepEqual(
    archivePrivacyHits,
    [],
    `Packed archive contains sensitive content:\n${archivePrivacyHits.join("\n")}`,
  );
  for (const required of [
    "README.md",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "SUPPORT.md",
    "CODE_OF_CONDUCT.md",
    "RELEASING.md",
    "package.json",
  ]) {
    assert.equal(
      scannedArchivePaths.includes(required),
      true,
      `Packed archive privacy scan must include ${required}`,
    );
  }
  assert.equal(
    scannedArchivePaths.some((path) => path.startsWith("docs/") && path.endsWith(".md")),
    true,
    "Packed archive privacy scan must include documentation",
  );
  assert.equal(
    scannedArchivePaths.some((path) => path.startsWith("examples/")),
    true,
    "Packed archive privacy scan must include examples",
  );
  assert.equal(
    scannedArchivePaths.some((path) => path.startsWith("examples/") && path.endsWith(".json")),
    true,
    "Packed archive privacy scan must include example configuration samples",
  );
  assert.equal(
    scannedArchivePaths.some((path) => path.startsWith("scripts/")),
    true,
    "Packed archive privacy scan must include packaged scripts",
  );

  const install = runNpm(
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--offline", tarball],
    projectDir,
  );
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);

  const installedDir = join(projectDir, "node_modules", "veriqo");
  const installedPackage = JSON.parse(await readFile(join(installedDir, "package.json"), "utf8"));
  assert.equal(installedPackage.name, "veriqo");
  assert.equal(installedPackage.version, repoPackage.version);
  assert.equal(installedPackage.license, "MIT");
  assert.equal(installedPackage.engines.node, ">=24");
  assert.deepEqual(installedPackage.bin, { veriqo: `./${binSourcePath}` });
  assert.equal(installedPackage.repository.url, repoPackage.repository.url);

  for (const relativePath of new Set(requiredPackedFiles)) {
    assert.equal(
      (await stat(join(installedDir, ...relativePath.split("/")))).isFile(),
      true,
      `The installed package must contain ${relativePath}`,
    );
  }

  const demoTest = spawnSync(process.execPath, ["--test", "test/login.test.js"], {
    cwd: join(installedDir, "examples", "demo-login-app"),
    encoding: "utf8",
  });
  assert.equal(demoTest.status, 0, `${demoTest.stdout}\n${demoTest.stderr}`);

  const directVersion = runDirectShim(projectDir, ["--version"]);
  assert.equal(directVersion.status, 0, `${directVersion.stdout}\n${directVersion.stderr}`);
  assert.equal(directVersion.stdout.trim(), repoPackage.version);

  const directHelp = runDirectShim(projectDir, ["--help"]);
  assert.equal(directHelp.status, 0, `${directHelp.stdout}\n${directHelp.stderr}`);
  assert.match(directHelp.stdout, /^Usage: veriqo \[options\]/);
  assert.doesNotMatch(directHelp.stdout, /Usage: agent-qa/);

  const directExecutable = spawnSync(
    process.execPath,
    [join(installedDir, "bin", "agent-qa.js"), "--version"],
    { cwd: projectDir, encoding: "utf8" },
  );
  assert.equal(directExecutable.status, 0, `${directExecutable.stdout}\n${directExecutable.stderr}`);
  assert.equal(directExecutable.stdout.trim(), repoPackage.version);

  const version = runNpm(["exec", "--offline", "--", "veriqo", "--version"], projectDir);
  assert.equal(version.status, 0, `${version.stdout}\n${version.stderr}`);
  assert.equal(version.stdout.trim(), repoPackage.version);

  const help = runNpm(["exec", "--offline", "--", "veriqo", "--help"], projectDir);
  assert.equal(help.status, 0, `${help.stdout}\n${help.stderr}`);
  assert.match(help.stdout, /^Usage: veriqo \[options\]/);
  assert.match(help.stdout, /--version/);
  assert.doesNotMatch(help.stdout, /Usage: agent-qa/);

  const build = runNpm(["run", "build"], installedDir);
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
  assert.match(build.stdout, /Syntax checked \d+ files\./);

  const script = runNpm(["run", "veriqo", "--", "--version"], installedDir);
  assert.equal(script.status, 0, `${script.stdout}\n${script.stderr}`);
  assert.equal(script.stdout.includes(repoPackage.version), true);
});
