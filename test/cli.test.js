import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../bin/agent-qa.js", import.meta.url));

function execute(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
  });
}

test("shows help with --help", () => {
  const result = execute(["--help"]);

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: veriqo/);
  assert.match(result.stdout, /--version/);
  assert.doesNotMatch(result.stdout, /Usage: agent-qa/);
});

test("shows the package version with --version", () => {
  const result = execute(["--version"]);

  assert.equal(result.status, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("reports unknown options", () => {
  const result = execute(["--unknown"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command or option: --unknown/);
});
