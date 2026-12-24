# Project-test workflow

Project tests let Veriqo use results from explicit project test files or safe test scripts as evidence. Veriqo never maps an entire suite to a requirement automatically. You map one test candidate to one acceptance criterion.

## 1. Discover test candidates

Run from the initialized project folder:

```sh
veriqo verify discover
veriqo verify discover --json
```

Discovery is read-only. It detects npm, pnpm, yarn, and bun. It lists test-named package scripts such as `test`, `test:unit`, and `integration`. It also lists JavaScript test files that can run with Node's built-in test runner.

Example output lines:

```text
Project test discovery (read-only)
Package manager: npm (default for Node.js projects)

Test candidates:
  [TEST-0001] npm run test
  [TEST-0002] node --test test/login.test.js
```

Candidate IDs depend on the project and its scripts. Use the IDs from your output.

Discovery does not run commands. It reads `package.json`, lockfiles, and test file names. Test files with `.js`, `.mjs`, or `.cjs` can run directly. TypeScript and other runtimes need a package test script.

## 2. Create a plan

Create a plan from an approved requirement set:

```sh
veriqo verify plan <task-id>
```

The plan includes `testCatalog` with discovered candidates. Each candidate has an ID, a command, arguments, working directory, and timeout. Criteria start as file inspection or manual review. The planner does not assign project tests automatically.

## 3. Map a test

Use:

```sh
veriqo verify map <run-id> REQ-001 1 TEST-0001
```

- `<run-id>` is the planned run.
- `REQ-001` is the requirement ID in `plan.json`.
- `1` is the acceptance criterion number. It starts at 1.
- `TEST-0001` is a discovered candidate ID.

Mapping adds a project-test check to the criterion. You can map more than one test to one criterion: if the criterion already uses `project-tests`, Veriqo appends another check to the criterion and keeps the existing project-test checks. Mapping the same test ID to the same criterion twice fails with `TEST_ALREADY_MAPPED`. If the criterion uses file inspection, manual review, or browser checks, Veriqo replaces those checks with the project-test mapping for that criterion.

Options:

```text
--timeout <ms>   Set the check timeout. Valid range: 1000 to 600000.
--env <NAME>     Pass one additional parent environment variable by name. Repeat for more names.
--json           Print JSON.
```

Example:

```sh
veriqo verify map <run-id> REQ-002 1 TEST-0002 --timeout 60000 --env DEMO_MODE
```

You can also edit `plan.json` directly. Use a `testCatalog` entry ID and this check shape:

```json
{
  "id": "CHK-001",
  "method": "project-tests",
  "type": "project-test",
  "testId": "TEST-0002"
}
```

Keep the criterion method as `project-tests` and the requirement method consistent with its criteria. `veriqo verify show <run-id>` validates and prints the plan details.

## 4. Understand safe commands

Plan validation accepts only these candidate types:

- **Node test file**: executable is the current Node.js executable; arguments are exactly `--test`, `--test-reporter=tap`, and one safe relative `.js`, `.mjs`, or `.cjs` file. The file must be outside secret paths and symlinks.
- **Package script**: a safe test-named script from `package.json`. npm uses `run <script> --ignore-scripts` so `pre` and `post` hooks do not run. pnpm, yarn, and bun use `run <script>`. Scripts with pre/post hooks are not offered for those managers.

Working directory must be `.`, the initialized project folder. Arbitrary executables, arbitrary arguments, unknown test IDs, unsafe paths, symlinks, unknown methods, a missing requirement, and invalid timeouts make the plan invalid. An invalid plan runs no check and writes no evidence or report.

## 5. Grant permission and run

Review the plan:

```sh
veriqo verify show <run-id>
```

Run:

```sh
veriqo verify run <run-id>
```

Before each test command, Veriqo shows the test, criterion, executable, arguments, working directory, timeout, and additional environment variable names. Answer `y` or `yes` to grant permission. Any other answer denies the check. A denied check does not start a process. The requirement gets `NOT TESTED`.

For automation, allow one check:

```sh
veriqo verify run <run-id> --allow-test CHK-001
```

Repeat `--allow-test` for more checks. Permission is not saved to configuration, the plan, or earlier runs. Each new run needs permission again.

Execution rules:

- Commands run only from the initialized project directory.
- Direct Node tests and package managers on macOS and Linux use `shell: false`. On Windows, `.cmd` package manager shims use `cmd.exe /d /s /c` with `shell: false` and validated arguments.
- Default timeouts are 60 seconds for direct Node test files and 120 seconds for package scripts.
- Each output stream is limited to 512 KiB. A timeout or output limit stops the process tree.
- Veriqo does not run installs, builds, or unrelated commands.
- A timeout, crash, output limit, or missing result is `NEEDS REVIEW`, not `FAIL`.
- Permission denial or a missing prerequisite is `NOT TESTED`.

## 6. Environment and redaction

Test processes do not inherit the full environment. Veriqo passes basic variables such as `PATH`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `PATHEXT`, locale, timezone, and `NODE_ENV` when present. API keys, tokens, passwords, and secret-looking variables are not passed.

`--env <NAME>` adds one parent variable. The variable name appears in the permission prompt. The value is not written to the plan, evidence, or reports. Configuring `--env` does not skip permission.

Captured output and test names are redacted for common secret patterns, values of sensitive-named parent environment variables, and values of explicitly approved `--env` variables. Redaction does not cover every parent environment variable. Parent variable names such as `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, and `CREDENTIAL` are sensitive-named.

## 7. Read test results

Project-test evidence records:

- The command and working directory.
- Permission decision and how it was granted.
- Start and end times, duration, exit code, signal, timeout, output limit, spawn error, and whether the process tree was stopped.
- Redacted standard output and standard error, with truncation flags.
- Parsed test names and results.
- Requirement-level coverage information.

Parsers support TAP and Node's default spec reporter. Other runners such as Jest or Vitest can run as package scripts, but their output is unsupported unless their output matches a supported format.

Verdict rules:

- `PASS`: all mapped tests in the test scope passed, with no failures, skips, todos, or cancellations, and no blocking scope question remains. Exit code 0 alone is not enough. An empty test file or output with no parsed tests gives `NEEDS REVIEW`.
- `FAIL`: a mapped test reported a failing assertion.
- `NEEDS REVIEW`: skipped, todo, cancelled, unparsed, timed out, crashed, or incomplete results, or a blocking scope question.
- `NOT TESTED`: permission was denied, a prerequisite was missing, the test file or script is missing, or an unsafe script was refused.

The overall result uses `FAIL`, then `NEEDS REVIEW`, then `NOT TESTED`, then `PASS`.

## 8. Limits

- Direct Node test files must be JavaScript files.
- Package scripts run in the project root only. Monorepo packages and other working directories are not supported.
- Test commands run with your operating system permissions. This is not a security sandbox.
- Test coverage depends on your explicit mapping. A passing test does not prove unrelated requirements.
- Only TAP and Node spec output are parsed.
- Project tests do not start development servers or browsers. Use browser checks for that.

## 9. Run the demo workflow

In a disposable copy of `examples/demo-login-app`, map the `node --test test/login.test.js` candidate and run:

```sh
veriqo verify plan <task-id>
veriqo verify map <run-id> REQ-002 1 <test-id>
veriqo verify show <run-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

The demo test file has four passing tests. See the [end-to-end workflow](end-to-end.md) for the full sequence.
