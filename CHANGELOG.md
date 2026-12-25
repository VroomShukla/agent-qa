# Changelog

All notable changes to Veriqo are recorded here. The format follows Keep a Changelog.

Veriqo 0.1.0 is the planned first public release. It is not yet tagged, released, or published on npm.

## 0.1.0 - Unreleased

### Added

- Veriqo CLI with stderr command errors, stable error codes, JSON output for non-interactive commands, and exit codes `0` and `1`.
- Project initialization with `veriqo init` and one-step setup with `veriqo setup`.
- Local `.agent-qa/` storage with `.agent-qa/.gitignore`, atomic writes, safe reads, link checks, and locks.
- Optional prompt capture integrations for Claude Code, OpenAI Codex, Cursor, Gemini CLI, and Google Antigravity.
- Manual task capture with `veriqo tasks add` for custom and unknown agents.
- Requirement extraction with Ollama and Google Gemini, draft review, validation, versioned storage, and human approval records.
- Deterministic verification planning with file inspection, manual review, explicit project-test mapping, and validated browser recipe mapping.
- Project-test discovery and execution with per-check permission, minimal environment, output limits, redaction, and TAP and Node spec parsing.
- Browser verification with Playwright Chromium, semantic locators, local-only origins, screenshots, evidence hashes, and existing or managed local server modes.
- Evidence indexes, JSON and Markdown reports, requirement verdicts, overall results, and read-only task completion checks with workspace freshness.
- Re-verification planning with `--from` mapping reuse and change context.
- AI verification authoring with redacted context preview, cloud consent, proposal review, acceptance, rejection, staleness, and coverage.
- Read-only project doctor and integration doctor with storage, configuration, provider, hook, Git, and Playwright checks.
- User documentation covering quickstart, concepts, verification, integrations, CLI reference, configuration, security and privacy, troubleshooting, upgrading, and workflows.
- Runnable Node-only `examples/demo-login-app` project with tests, browser recipes, and a complete workflow guide.
- Automated tests for documentation links, anchors, JSON examples, CLI references, privacy, npm packaging, and the demo workflow.
- Cross-platform tests for Windows junctions and links, POSIX permissions and `O_NOFOLLOW`, hard-link detection, paths with spaces and Unicode, Windows path normalization, macOS real-path aliases and case behavior, process-tree cleanup, Windows `.cmd` and `.bat` execution, all five hook integrations, and installed CLI shims.
- Required CI workflow for quality, the Node.js 24 and 26 cross-platform offline matrix, package validation, and required browser tests.
- Optional integration workflow for manual and scheduled checks. It does not run on pull requests.
- Stronger package validation for archive exclusions, metadata, all docs and examples, clean temporary install, direct CLI shims, npm execution, version, help, build, and demo tests.
- Community and release readiness files: security policy, support guide, code of conduct, issue forms, pull request template, release guide, code owners, Dependabot configuration, and release note categories.

### Changed

- Raised the minimum supported Node.js version to 24. CI tests Node.js 24 and Node.js 26 on GitHub-hosted Ubuntu, Windows, and macOS runners and records `process.platform` and `process.arch`.
- Added explicit test groups and commands: `test:offline`, `test:package`, `test:browser`, and `test:real-agents`. `npm test` keeps the full suite behavior.
- Browser tests support required mode. Required mode fails when Playwright or Chromium is missing and verifies both tests run without skips.
- Real-agent smoke tests require explicit agent selection and configured commands. Cursor and Google Antigravity remain manual-only.
- Updated repository references to `https://github.com/VroomShukla/veriqo` and documented that 0.1.0 is not yet published on npm.

### Security

- Prompt capture is disabled by default.
- API keys are read only from `GEMINI_API_KEY` and never stored in project files.
- Agent settings and hook files are read and removed with safe-storage checks.
- Browser recipes and managed server commands are restricted to validated local operations with explicit permission.
- Cloud authoring requires `--allow-cloud` consent before project context is sent to Gemini or a non-local Ollama endpoint. `--preview` is optional and shows redacted context without sending it.
- CI checkout steps no longer persist GitHub credentials in the Git configuration.
