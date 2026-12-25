# Contributing to Veriqo

Veriqo is a native JavaScript project for Node.js 24 or newer. It has no runtime or development dependencies. Use Node's built-in modules and test runner.

## Community and support

- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).
- Read [Support](SUPPORT.md) for help routes, issue templates, and support scope.
- Read the [Security policy](SECURITY.md) before reporting a vulnerability. Do not open a public issue for security reports.
- Use the issue templates for bug reports, feature requests, and questions.

## Supported Node.js and platforms

- Minimum supported Node.js: 24. `package.json` declares `engines.node` as `>=24`.
- CI tests Node.js 24 and Node.js 26. Node.js 26 is an LTS release. Node.js 27 Alpha is not in the required matrix.
- Required CI platforms: GitHub-hosted Ubuntu, Windows, and macOS runners.
- CI logs and job summaries record `process.platform` and `process.arch` for each CI job.
- Tested scope is limited to those runners and Node.js versions. Alpine Linux, musl libc, and architectures not used by the required runners are not tested and are not claimed as supported.

Known platform limits:

- Windows does not have POSIX mode bits. Permission-bit tests skip on Windows with a clear reason.
- Windows junction tests are required and must execute. File symlinks can fail without Developer Mode or symlink privilege; only file-link tests skip, with the error code and platform reason. Hard-link tests are required.
- Windows does not provide POSIX `O_NOFOLLOW` behavior. Safe storage uses file-type, hard-link count, and real-path checks, with a documented race window.
- macOS temporary paths can use `/var` aliases, and the default volume is case-insensitive. Lock keys use filesystem identity when the project root exists, so case variants share one key on case-insensitive volumes and distinct directories keep distinct keys on case-sensitive volumes. Tests detect actual filesystem case behavior. If a filesystem does not report usable identity, lock keys fall back to canonical paths; on macOS, case variants can then use different keys.
- Linux and macOS tests cover POSIX permission bits, `O_NOFOLLOW`, and process-group cleanup. Windows uses `taskkill /T` for managed server cleanup.
- Process cleanup and server readiness depend on platform tools and can fail. A failed cleanup produces a non-passing result.

## Development setup

```sh
git clone https://github.com/VroomShukla/veriqo.git
cd veriqo
npm ci
npm run build
npm test
```

`npm run build` checks JavaScript syntax under `bin/`, `src/`, and `scripts/`. It does not bundle or transpile.

Run the CLI from source:

```sh
npm run veriqo -- --help
npm run veriqo -- --version
```

## Project layout

| Path | Contents |
| --- | --- |
| `bin/agent-qa.js` | Package executable exposed as `veriqo`. The file name is kept for compatibility. |
| `src/cli.js` | Command router, options parsing, and error formatting. |
| `src/cli/help.js` | Help text and canonical usage strings. |
| `src/init.js` | Interactive setup and project detection. |
| `src/integrations/` | Agent adapters, shared hook runtime, setup, status, doctor, install, and remove. |
| `src/tasks/` | Task store, event storage, and task commands. |
| `src/requirements/` | Requirement schema validation, extraction, providers, approval, and commands. |
| `src/verification/` | Planning, mapping, project tests, browser checks, evidence, verdicts, completion, re-verification, and authoring. |
| `src/storage/` | Safe storage reads, writes, atomic replacement, and locks. |
| `src/diagnostics/` | Read-only doctor checks. |
| `scripts/check-syntax.js` | Syntax check used by `npm run build`. |
| `scripts/suite-groups.mjs` | Test file classification for the four test groups. |
| `scripts/run-tests.mjs` | Cross-platform test group runner. It spawns Node with explicit file paths. |
| `.github/workflows/ci.yml` | Required quality, offline matrix, package, and browser checks. |
| `.github/workflows/optional-integrations.yml` | Manual and scheduled optional checks. |
| `.github/ISSUE_TEMPLATE/` | Issue forms for bug reports, feature requests, and questions. |
| `.github/pull_request_template.md` | Pull request checklist and test summary template. |
| `.github/CODEOWNERS` | Default review owner for the repository. |
| `.github/release.yml` | Release note categories for generated drafts. |
| `.github/dependabot.yml` | Weekly npm and GitHub Actions update checks. |
| `test/` | Built-in Node test suite. |
| `docs/` | User documentation. |
| `examples/` | Runnable example projects and recipes. |
| `README.md` | Short project overview. |
| `CHANGELOG.md` | User-facing change history. |
| `SECURITY.md` | Supported versions and private vulnerability reporting steps. |
| `SUPPORT.md` | Help routes and support scope. |
| `CODE_OF_CONDUCT.md` | Community expectations and enforcement. |
| `RELEASING.md` | Maintainer versioning, release, and npm steps. |

Internal legacy names remain for compatibility: the package executable is `bin/agent-qa.js`, local state lives under `.agent-qa/`, and hook scripts are named `agent-qa-*.mjs`. User-facing commands, output, and current documentation use Veriqo.

## Test commands

Run everything:

```sh
npm test
```

`npm test` runs every classified test file with `scripts/run-tests.mjs`. It includes the offline suite, package validation, optional browser tests, and optional real-agent tests. Optional tests skip with a reason when their tools are unavailable, which preserves the full local test behavior.

Run a single group:

```sh
npm run test:offline
npm run test:package
npm run test:browser
npm run test:real-agents
```

| Group | Command | Contents and behavior |
| --- | --- | --- |
| `offline` | `npm run test:offline` | Required default suite. Runs all unit, integration, docs, privacy, storage, server, hook, and demo app tests with local mocks. No internet, provider calls, real agents, or Playwright. |
| `package` | `npm run test:package` | Packs the archive, checks metadata and contents, installs it in a clean temporary prefix, and runs installed CLI shims, npm execution, version, help, build, and demo tests. Does not publish. |
| `browser` | `npm run test:browser` | Optional real Playwright and Chromium tests. Skips with a reason when tools are missing. Required mode fails when tools are missing. |
| `real-agents` | `npm run test:real-agents` | Optional live agent smoke tests. Skips by default. Requires explicit selected agents and configured commands. |

Every test file must belong to exactly one group in `scripts/suite-groups.mjs`. The runner runs a classification guard before every invocation and fails when a test file is missing from the classification, listed twice, or listed but not on disk. The guard scans all JavaScript files under test directories and test-named files.

The runner uses `process.execPath` and explicit file paths. It never uses shell-dependent glob patterns. It prints the Node.js version, `process.platform`, and `process.arch` before each run.

Run one test file:

```sh
node --test test/cli-consistency.test.js
```

Run tests with a name filter:

```sh
node --test --test-name-pattern "help works" test/cli-consistency.test.js
```

Run the demo app tests independently:

```sh
npm test --prefix examples/demo-login-app
```

Status: `npm test` runs all four groups through `scripts/run-tests.mjs`. The offline group includes `examples/demo-login-app/test/login.test.js`. The full suite is offline by default; optional browser and real-agent tests skip when their tools or configuration are absent.

## Offline test rules

Offline tests must not:

- Call the external internet, Gemini, or any real coding agent.
- Need API keys, Ollama, or a real Playwright install.
- Depend on the developer's home paths or machine-specific files.

Use local mock HTTP servers on `127.0.0.1` for provider tests. Use temporary folders for project state. Use synthetic prompts and data.

Optional real-browser tests live in `test/browser-real.test.js` and are in the `browser` group. By default they skip when Playwright or Chromium is unavailable, and Node reports the skip reason. Browser feature tests use fake Playwright objects and run in the offline group without Playwright.

The demo app and its tests use only Node built-ins. Browser recipes are static JSON files validated by tests and used by optional live browser checks.

## Optional browser testing

Run the browser group with optional skips:

```sh
npm run test:browser
```

Run it in required mode:

```sh
npm run test:browser -- --require-browser
```

Setting `AGENT_QA_REQUIRE_BROWSER=1` in the environment has the same effect. Required mode fails when Playwright or Chromium is missing. The runner also reads the test summary and fails unless both browser tests execute and pass with zero skipped tests. Required CI installs a pinned Playwright version and Chromium without changing `package.json` or `package-lock.json`, then runs this group with required mode.

## Optional real-agent testing

`npm run test:real-agents` runs `test/real-agents.test.js`. It skips by default and stays out of the default required matrix. To enable it, set `AGENT_QA_REAL_AGENT_SMOKE=1` and list selected agent IDs explicitly in `AGENT_QA_REAL_AGENT_SMOKE_AGENTS`, for example `claude-code,openai-codex`. Configure each selected agent with its matching `AGENT_QA_REAL_SMOKE_<AGENT>_COMMAND` JSON array variable, such as `AGENT_QA_REAL_SMOKE_CLAUDE_CODE_COMMAND`.

Rules for real-agent mode:

- Selection must be explicit. Enabled mode without a selected agent fails.
- Unknown agent IDs fail.
- Cursor and Google Antigravity are manual-only because they have no reliable noninteractive command. Selecting them fails.
- A selected agent without its configured command fails. Missing commands do not skip.
- Live provider calls stay out of the default test suite.
- `.github/workflows/optional-integrations.yml` runs only on manual dispatch or schedule. It has no pull request trigger, so untrusted pull requests do not receive agent credentials.

## Package validation

Use the automated package group before release or when package metadata, `files`, scripts, docs, or examples change:

```sh
npm run test:package
```

It packs with `npm pack --json` and checks:

- Metadata: package name, version, license, Node.js engine, executable, repository, homepage, bugs, and test scripts.
- Required files: README, license, contributing guide, changelog, package metadata, CLI, build and test scripts, all docs, and all examples.
- Excluded files: `test/`, `.github/`, `.agent-qa/`, `sources/`, `node_modules/`, `.git/`, coverage, dist, agent settings, env files, lockfiles, tarballs, and temporary files.
- Packed archive privacy scan: extracts text files from the actual tarball and scans README, documentation, examples, configuration samples, and package metadata for personal markers and high-confidence secret patterns.
- Clean install: installs the tarball in a temporary prefix path that contains spaces and Unicode.
- Installed CLI: runs the direct installed `.bin` shim, the direct package executable, and `npm exec`, and checks version, help, build, and demo tests.

For manual inspection, run `npm pack --json`, read the file list, and install the tarball in a temporary folder. Package validation never publishes the package.

## Continuous integration

`.github/workflows/ci.yml` runs on pull requests, pushes to `main`, and manual dispatch. It uses explicit read-only permissions, concurrency cancellation, timeouts, and action versions pinned to full commit SHAs.

- **Quality**: Ubuntu with Node.js 24. Records `process.platform` and `process.arch` in the log and job summary. Runs the build and `git diff --check` against the correct base commit for pull requests, pushes, and manual runs.
- **Offline tests**: matrix of Ubuntu, Windows, and macOS with Node.js 24 and Node.js 26. Each job records `process.platform` and `process.arch` in the log and job summary. Runs `npm run test:offline` with `fail-fast: false`.
- **Package validation**: matrix of Ubuntu, Windows, and macOS with Node.js 24. Each job records `process.platform` and `process.arch` in the log and job summary. Runs the build and package validation, then creates the npm archive. It does not publish.
- **Required browser tests**: Ubuntu with Node.js 24 for pull requests and `main`. Records `process.platform` and `process.arch` in the log and job summary. Installs pinned Playwright and Chromium without changing `package.json` or `package-lock.json`, runs required browser mode, and verifies both browser tests execute with no skips.

Repository admins should configure branch protection so these checks are required: `Quality`, all six `Offline tests` matrix jobs, all three `Package validation` matrix jobs, and `Required browser tests`. The workflow file documents the checks but cannot configure repository branch protection.

`.github/workflows/optional-integrations.yml` runs optional checks on manual dispatch or a weekly schedule. Each job records `process.platform` and `process.arch` in the log and job summary. It runs an optional browser check on schedule and dispatch. Real-agent smoke tests run only on manual dispatch with explicit selected agents and configured secrets. It never runs on pull requests.

## Documentation checks

Documentation tests automatically check:

- Relative links and heading anchors in Markdown.
- That fenced JSON and example JSON files parse.
- That documented CLI commands exist in the CLI help and that help output stays consistent.
- That copyable commands in example guides match supported options.
- Privacy scans across documentation, examples, tests, and source.
- Package contents and packed archive smoke tests, including documentation and examples.

When you change a CLI command, option, JSON shape, error code, or default, update `src/cli/help.js`, the relevant docs page, and the tests together.

When you add a doc page under `docs/`, link it from [docs/index.md](docs/index.md) or another linked page. Every relative link target must be inside the repository and included in the npm package when it is user documentation.

## Help and CLI conventions

- Every command and subcommand supports `--help` and `-h`.
- Help prints to stdout, exits `0`, and creates no files.
- `USAGES` in `src/cli/help.js` is the canonical usage list. Keep top-level summaries, subcommand help, and docs in sync.
- Command errors go to stderr with a stable code, message, optional hint, and optional usage. JSON errors go to stderr as `{ "ok": false, "error": { ... } }`.
- Success JSON goes to stdout. Interactive prompts and propose progress go to stderr in JSON mode.
- Valid negative results such as invalid requirement validation, non-`COMPLETE` completion, and missing cloud consent print their result to stdout and exit `1`.
- Exit codes are `0` and `1` only.
- Preserve existing JSON property names and output text unless a documented change requires it.

## Code and safety conventions

- Use ES modules and Node built-ins. Do not add dependencies without a clear need and prior discussion.
- Use safe-storage helpers for project state and agent settings or hook files. Do not use direct `readFile`, `writeFile`, or `rm` on managed paths in new code.
- Do not follow symbolic links or hard links for managed state. Keep path, file-type, hard-link, and real-path checks.
- Keep writes atomic and locks host-local. Do not claim cross-host locking or sandbox guarantees.
- Keep browser and managed server execution behind explicit per-check permission. Never persist permissions.
- Keep authoring proposals untrusted until explicit human acceptance.
- Keep prompts, API keys, and private values out of logs, errors, evidence, and reports. Use the shared redaction helpers.
- Do not weaken existing privacy tests or skip checks to make a change pass.
- Preserve hook compatibility versioning. If the shared runtime changes in a way that requires generated hooks to refresh, increment `HOOK_RUNTIME_VERSION` in `src/integrations/hook-runtime.js` and update the docs and tests.
- Do not edit generated files under `sources/` if that folder is present. It is read-only synced reference material.

## Cross-platform regression coverage

The offline suite covers platform behavior that CI must protect:

- Windows junctions, hard links, drive-letter case, mixed separators, and verbatim paths. Junction tests fail instead of skipping; file-symlink tests skip only when Windows lacks Developer Mode or symlink privilege.
- POSIX permission bits and `O_NOFOLLOW` behavior on Linux and macOS.
- Paths that contain spaces and Unicode across setup, storage, locks, hooks, and package installation.
- macOS real-path aliases and case-variant behavior. Lock keys use filesystem identity when available; tests detect actual volume case behavior and exercise both shared-key and distinct-key paths across CI volumes.
- Managed server process-tree cleanup, including servers that spawn child processes, and Windows `.cmd` and `.bat` wrapper execution.
- Hook installation, upgrade, and removal for all five agents in paths with spaces and Unicode.
- Direct installed CLI shims and clean package installation on every required platform.

Do not weaken these checks to make a failing platform pass. Fix the defect or make the unavailable capability explicit with a clear reason.

## Adding a dependency or service

The project currently has no dependencies and no hosted services. Prefer built-in Node modules and local behavior. If a feature truly needs an external package or service, explain why, keep it optional where possible, and update the privacy and packaging docs.

## Pull requests and releases

- Keep changes focused, link the related issue, and include tests for changed behavior. Use the pull request template.
- Run `npm run build`, `npm test`, `npm run test:package`, and `git diff --check` before you propose a change. `npm test` includes optional groups that skip unavailable tools; use `npm run test:offline` for the required offline result.
- All required CI checks must pass before merge. A maintainer reviews contributions. Keep an open pull request up to date with `main`, and answer review comments before merge.
- Check packaging with `npm pack --json` or `npm run test:package` when `files` or package metadata changes. Inspect the packed file list and test a clean install.
- Do not commit `.agent-qa/` state, generated packs, logs, or local configuration.
- Do not include real prompts, keys, screenshots from private apps, or machine-specific paths.
- Changes that affect users belong in [CHANGELOG.md](CHANGELOG.md). Follow the rules in [RELEASING.md](RELEASING.md) for versions and releases.
- Veriqo 0.1.0 is not yet published on npm. Maintainers follow [RELEASING.md](RELEASING.md) when they prepare the first release. Contributors do not create tags, GitHub Releases, or npm publications.

## License

By contributing, you agree that your contributions are licensed under the MIT License in [LICENSE](LICENSE).
