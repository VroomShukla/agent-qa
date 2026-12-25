# CLI reference

The `veriqo` command runs from an initialized project folder unless noted. Help is available for every command and subcommand:

```sh
veriqo --help
veriqo verify --help
veriqo verify proposal --help
veriqo integrations --help
veriqo tasks --help
```

Help prints to stdout, exits `0`, and changes no files. `-h` and `--help` are interchangeable. `veriqo --version` and `veriqo -v` print the package version. Running `veriqo` with no arguments prints the top-level help.

## Conventions

- Value options accept `--option value` and `--option=value`.
- Flag options do not take a value. `--json=true` is an argument error.
- `--` ends option parsing for prompt text that starts with a dash.
- Exit codes are `0` for success and `1` for command errors or valid negative results. Usage errors do not use exit code `2`.
- Command errors go to stderr. In JSON mode, errors are on stderr as:

```json
{
  "ok": false,
  "error": {
    "code": "INVALID_ARGUMENTS",
    "hint": "Review the usage and options.",
    "usage": "veriqo verify run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server] [--json]",
    "message": "Missing required arguments."
  }
}
```

Text errors use `Error:`, `Code:`, and optional `Hint:` and `Usage:` lines. Error messages do not print configuration contents or secrets.

- Most commands accept `--json`. JSON success output goes to stdout. Interactive prompts and `verify propose` progress or preview context go to stderr in JSON mode so stdout remains valid JSON.
- Valid negative results print their normal result on stdout and exit `1`. Examples: invalid requirement validation, non-`COMPLETE` completion, missing cloud consent, and an unhealthy setup integration.
- Provider identifiers are case-insensitive: Veriqo trims and lowercases `ollama` and `gemini`. Other identifiers, such as task, requirement, criterion, and check IDs, are case-sensitive where shown.

## Quick usage index

```text
veriqo init
veriqo setup [options]
veriqo doctor [--agent <name>] [--json]
veriqo integrations <command>
veriqo integrations list [--json]
veriqo integrations status [agent] [--json]
veriqo integrations doctor [agent] [--json]
veriqo integrations install [agent] [--json]
veriqo integrations remove [agent] [--json]
veriqo tasks <command>
veriqo tasks enable [--json]
veriqo tasks disable [--json]
veriqo tasks status [--json]
veriqo tasks list [--json]
veriqo tasks show <id> [--json]
veriqo tasks add [--session <id>] [--agent <name>] [--json] <prompt>
veriqo requirements <command>
veriqo requirements configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]
veriqo requirements generate <task-id> [--json]
veriqo requirements list [--json]
veriqo requirements show <task-id> [--json]
veriqo requirements validate <task-id> [--json]
veriqo requirements approve <task-id> [--json]
veriqo requirements status <task-id> [--json]
veriqo verify <command>
veriqo verify plan <task-id> [--from <run-id>] [--json]
veriqo verify map <run-id> <requirement-id> <criterion-number> <test-id> [--timeout <ms>] [--env <NAME>] [--json]
veriqo verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [--timeout <ms>] [--json]
veriqo verify run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server] [--json]
veriqo verify show <run-id> [--json]
veriqo verify completion <task-id> [--json]
veriqo verify discover [--json]
veriqo verify author <command>
veriqo verify author configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]
veriqo verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud] [--json]
veriqo verify proposals <run-id> [--json]
veriqo verify proposal <show|accept|reject> ...
veriqo verify proposal show <run-id> <proposal-id> [--json]
veriqo verify proposal accept <run-id> <proposal-id> [--json]
veriqo verify proposal reject <run-id> <proposal-id> --reason <text> [--json]
veriqo verify coverage <run-id> [--json]
```

## Project commands

### `veriqo init`

Interactive setup. It detects the project name, manifests, package manager, scripts, and agent marker hints, asks for an agent and development server command, saves `.agent-qa/config.json`, creates the managed folders, and writes `.agent-qa/.gitignore`.

- In an interactive terminal, use arrow keys and Enter. Detected choices start selected. Choose "Other" for a custom value.
- In a non-interactive environment, it reads answer lines from standard input and uses defaults for empty lines.
- Running it again keeps an existing configuration and restores missing folders.
- It accepts no options other than help. It does not accept `--json`.

### `veriqo setup [options]`

Initialize, configure an agent, install hooks, enable prompt capture, and run the hook self-test in one step. It preserves existing configuration fields except for fields that the supplied options change.

| Option | Effect |
| --- | --- |
| `--agent <name>` | Required in an uninitialized project. Saves the agent name or alias. A matched integration also saves its ID. A custom name saves no ID and skips hook installation. |
| `--server-command <command>` | Sets `developmentServer.command` and marks its source as `user`. It is not executed by setup. |
| `--enable-prompt-capture` | Turns prompt capture on. Without it, capture stays off. There is no disable flag here; use `veriqo tasks disable`. |
| `--json` | Prints JSON. |
| `-h`, `--help` | Prints help. |

When an integration exists, setup installs or repairs it, checks its status, and reports activation and trust notes. JSON includes `ok`, `created`, `configPath`, `agent`, `integration`, `promptCaptureEnabled`, `note`, and optional `error`. Exit code is `1` if the integration is not installed, working, and current. A custom agent exits `0` with `integration: null`.

Uninitialized projects without `--agent` fail with `NOT_INITIALIZED`.

### `veriqo doctor [--agent <name>] [--json]`

Read-only diagnostics for the current project.

- Checks: `runtime`, `storage-root`, `configuration`, `config-schema`, `config-structure`, `config-root`, `storage-tasks`, `storage-requirements`, `storage-verification-runs`, `storage-evidence`, `storage-reports`, `storage-gitignore`, `storage-links`, `storage-hard-links`, `storage-json`, `storage-temp-files`, `prompt-capture`, `requirements-provider`, `authoring-provider`, `git`, `playwright`, and integration checks prefixed with `integration-`. The `storage-scan` check appears only when some storage entries cannot be scanned.
- `--agent <name>` selects an integration to check instead of the saved agent.
- It never modifies files, repairs problems, calls AI providers, or prints secrets.
- JSON shape: `{ ok, version, nodeVersion, platform, checkedAt, project, summary, checks }`. Each check has `id`, `ok`, `level` (`info`, `warning`, or `error`), and `message`, with optional `hint` and `details`. `summary` has `total`, `passed`, `warnings`, and `errors`.
- Exit code is `1` when any error-level check fails. Warnings do not fail it.

## Integration commands

`veriqo integrations <command>` groups agent integration commands. `veriqo integrations` or `--help` prints the group help. All subcommands accept `--json`.

### `veriqo integrations list [--json]`

Lists bundled adapters with `id`, `name`, `implemented`, `description`, and `aliases`. Read-only and works without initialization.

### `veriqo integrations status [agent] [--json]`

Checks whether the selected or saved integration is installed, working, and current.

- Pass an agent name, ID, or alias as the optional positional, or omit it to use the saved agent.
- Unknown or custom agents print a valid message and exit `0`.
- Status fields include `installed`, `working`, `current`, `state`, `activation`, `trustNote`, `capabilities`, `promptCaptureEnabled`, `configuredAgent`, `matchesConfiguredAgent`, and `message`.
- States: `not-installed`, `installed`, `not-working`, `outdated`, `partial`, `disabled`, `invalid-settings`, and `not-implemented`.
- Malformed or non-object settings JSON reports state `invalid-settings` and exits `0`. `integrations install` and `integrations remove` fail when malformed settings prevent a safe change.
- Running status read-only does not repair files, but it can run the hook self-test in a temporary folder.

### `veriqo integrations doctor [agent] [--json]`

Checks configuration, the dedicated integration, saved agent match, hook registration, hook runtime version, self-test, and prompt capture. It prints activation and trust notes. Exit code is `1` when a required check fails. Disabled prompt capture is a warning.

### `veriqo integrations install [agent] [--json]`

Installs or repairs the integration for the selected or saved agent. It validates and preserves unrelated settings and hooks, writes the current hook script, and records the runtime version. JSON includes `ok`, `agentName`, `integration`, `installed`, paths, `events`, and optional notes. Requires initialization when no agent is passed.

### `veriqo integrations remove [agent] [--json]`

Removes only Veriqo hook handlers, the Veriqo entry in settings or hooks, and the Veriqo hook script. It preserves other settings, hooks, and all `.agent-qa/` state. JSON shape: `{ ok, removed, agentName, integration }`. Malformed or linked settings files stop the command without overwriting them.

## Task commands

`veriqo tasks <command>` manages local prompts. All subcommands accept `--json` and require initialization.

### `veriqo tasks enable [--json]`

Sets `promptCapture.enabled` to `true`. Existing tasks are kept. JSON: `{ ok, promptCaptureEnabled, tasksFolder }`.

### `veriqo tasks disable [--json]`

Sets `promptCapture.enabled` to `false`. Existing tasks are kept. JSON: `{ ok, promptCaptureEnabled, tasksFolder, tasksKept }`.

### `veriqo tasks status [--json]`

Shows capture state and task count. JSON: `{ promptCaptureEnabled, tasksCount, tasksFolder }`.

### `veriqo tasks list [--json]`

Lists tasks with ID, agent, status, timestamps, and prompt previews. JSON includes `promptCaptureEnabled` and a `tasks` array.

### `veriqo tasks show <id> [--json]`

Shows the original request, follow-ups, status, source, and associated events. JSON: `{ task }`. Missing tasks fail with `TASK_NOT_FOUND`.

### `veriqo tasks add [--session <id>] [--agent <name>] [--json] <prompt>`

Adds a manual prompt.

- Pass prompt words as positionals. They are joined with spaces. Use `--` before text that starts with a dash.
- Omit the prompt to read it from standard input. The final newline is removed. An interactive terminal with no prompt fails with `INVALID_ARGUMENTS`.
- `--session <id>` groups prompts into one task. The first prompt creates the task; later prompts with the same session become follow-ups.
- `--agent <name>` selects the agent. Without it, the saved agent is used, then `"manual"`.
- Duplicate prompts in the same active session are not added again. Text and JSON report the duplicate and the existing task.
- JSON: `{ added, duplicate, original, task }`.

## Requirement commands

`veriqo requirements <command>` manages requirement extraction and approval. All subcommands accept `--json` and require initialization.

### `veriqo requirements configure [options]`

Shows or updates requirement extraction settings. With no provider options, it shows the current setting and never calls a provider.

| Option | Effect |
| --- | --- |
| `--provider <name>` | `ollama` or `gemini`. |
| `--model <model>` | Model name. Required unless a current or default model is available. |
| `--endpoint <url>` | HTTP or HTTPS endpoint. Defaults depend on provider. |
| `--json` | Prints JSON. |

Settings are stored under `requirementsExtraction`. Each provider keeps its own endpoint. `--api-key` is rejected. Invalid credentials, query strings, and fragments in endpoints fail with `INVALID_ENDPOINT` without printing secrets. A non-local Ollama endpoint or a non-default Gemini host/address prints a warning. JSON for configuration includes `ok`, `configured`, `provider`, `model`, `endpoint`, `apiKey` status (`{ envVar, set }` or null), and `warning`. Showing the current setting omits `ok`.

### `veriqo requirements generate <task-id> [--json]`

Calls the configured provider with the task prompt and follow-ups, validates the extracted response, and saves a new draft version `.agent-qa/requirements/<task-id>.v<version>.json`. It never overwrites an older version and never approves the set. JSON includes `taskId`, `version`, `status`, `counts`, `provider`, `path`, and the validated `set`. Provider errors fail with stable error codes such as `MISSING_API_KEY`, `MODEL_NOT_INSTALLED`, `RATE_LIMITED`, `PROVIDER_TIMEOUT`, and `INVALID_AI_RESPONSE`.

### `veriqo requirements list [--json]`

Lists saved requirement sets with task ID, version, status, counts, and provider.

### `veriqo requirements show <task-id> [--json]`

Shows the latest requirement set. JSON: `{ set }`.

### `veriqo requirements validate <task-id> [--json]`

Validates the latest requirement set against schema version 1, task traceability, criterion, classification, priority, scope, assumption, and approval field rules. JSON includes `taskId`, `valid`, `status`, `errors`, and version details. Invalid content prints the valid result to stdout and exits `1`. It does not modify the set.

### `veriqo requirements approve <task-id> [--json]`

Validates and approves the latest requirement set. It updates `status` to `"approved"`, sets `approvedAt`, and writes `<task-id>.v<version>.approval.json` with the exact file hash. Approving an already approved set with the same hash is idempotent and reports `alreadyApproved: true`. Invalid content prints `approved: false` with `errors` on stdout and exits `1`.

### `veriqo requirements status <task-id> [--json]`

Shows the latest set status, counts, provider, latest approved version, and requirements folder. For an existing task with no generated requirement set, it prints `Requirement set: none` and `Status: not-generated`, exits `0`, and returns `requirementSet: null` and `status: "not-generated"` in JSON. A task ID that does not exist fails with `TASK_NOT_FOUND`.

## Verification commands

`veriqo verify <command>` plans, runs, and reviews verification. Every command requires initialization.

### `veriqo verify plan <task-id> [--from <run-id>] [--json]`

Creates a new planned run from the latest approved requirement set.

- `--from <run-id>` reuses compatible mappings from an older valid run for the same task and latest approved requirement set. See [Completion and re-verification](workflows/completion-and-reverification.md).
- It runs read-only test discovery and writes a snapshot, `run.json`, and `plan.json` under `.agent-qa/verification-runs/<run-id>/`.
- It never runs tests, browsers, servers, or providers, and never grants permission.
- JSON includes `runId`, `taskId`, `requirementSet` version and hash, `requirements` count, `plan`, `planPath`, and `snapshotPath`. Re-verification also includes change and mapping reuse details.
- Draft sets, changed approved sets, missing approval records, and stale sources are refused with no new run.

### `veriqo verify discover [--json]`

Read-only project test discovery. It detects package managers, test-named package scripts, JavaScript test files, warnings, and candidate IDs. JSON includes `packageManager`, `scripts`, `testFiles`, `warnings`, and `candidates`. It does not run commands or modify files.

### `veriqo verify map <run-id> <requirement-id> <criterion-number> <test-id> [options]`

Maps one discovered project test to one criterion.

- `<criterion-number>` starts at 1 and must be a positive integer.
- `<test-id>` must exist in the plan's `testCatalog`.
- `--timeout <ms>` sets the check timeout. Valid integer range: 1000 to 600000.
- `--env <NAME>` adds one parent environment variable name to the allowlist. Repeat for more names. Values are never stored.
- Mapping adds a project-test check. If the criterion already uses `project-tests`, Veriqo appends another check to the criterion and keeps the existing project-test checks. Mapping over `file-inspection`, `manual-review`, or `browser` replaces those checks and sets the criterion method to `project-tests`. Mapping the same test ID to the same criterion again fails with `TEST_ALREADY_MAPPED`. A requirement with material unresolved ambiguity or missing information cannot get `PASS`, even when a check is mapped.
- Does not run the test or grant permission.
- JSON includes `runId`, `requirementId`, `criterionNumber`, `check`, `checkId`, `test`, and `planPath`. Missing tests, bad IDs, or unsafe commands are rejected.

### `veriqo verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [--timeout <ms>] [--json]`

Maps a validated JSON browser recipe to one criterion.

- Set `browser.baseUrl` to a valid local URL in `plan.json` first. A missing URL fails with `BROWSER_BASE_URL_REQUIRED` and an invalid URL fails with `BROWSER_BASE_URL_INVALID`.
- The recipe path is project-relative and must be a safe regular file of 64 KiB or less.
- `--timeout <ms>` is an integer from 1000 to 120000.
- Mapping sets the criterion method to `browser`. A second recipe for the same criterion appends a check. Mapping over another method replaces existing checks. A requirement with material unresolved scope items cannot get `PASS`, even when a recipe is mapped.
- JSON includes `runId`, `requirementId`, `criterionNumber`, `check`, `checkId`, `baseUrl`, and `planPath`.
- Invalid recipes fail with `INVALID_BROWSER_RECIPE` and do not change the plan.

### `veriqo verify run <run-id> [options]`

Validates the plan, records the pre-run workspace fingerprint and optional Git context, runs checks with explicit permission, cleans up, records the post-run workspace fingerprint, and writes evidence and reports.

| Option | Effect |
| --- | --- |
| `--allow-test <check-id>` | Approve one project-test check. Repeatable. |
| `--allow-browser <check-id>` | Approve one browser check. Repeatable. |
| `--allow-server` | Approve the configured managed development server for this run. |
| `--json` | Prints JSON and sends permission prompts to stderr. |

- Interactive prompts require `y` or `yes`; any other answer denies the check. A denied check does not start a process and gives `NOT TESTED`.
- In normal mode, prompts and progress go to the terminal. In JSON mode prompts go to stderr and stdout stays valid JSON.
- A completed run exits `0` even when verdicts are `FAIL`, `NEEDS REVIEW`, or `NOT TESTED`. Check the overall result.
- Veriqo validates the plan before any check runs. An invalid plan, including an unsafe command or unsafe check, fails before evidence or reports are written.
- A valid plan can complete with `NOT TESTED` when an optional verification method or prerequisite is unavailable at runtime. Examples are missing Playwright or Chromium, denied permission, a missing test file or package script, or an unavailable managed server prerequisite. Veriqo still writes `NOT TESTED` evidence and reports, and the command exits `0`. Check the overall result and verdicts.
- JSON includes `runId`, `status`, `overallResult`, `run`, `verdicts`, `summary`, `reportPaths` (`json`, `markdown`), `evidenceIndexPath`, and `report`.

### `veriqo verify show <run-id> [--json]`

Shows a planned or completed run. Includes the plan, verdicts, evidence references, evidence integrity, workspace state, Git change context, and coverage gaps. JSON keys vary between planned and completed runs and include `runId`, `run`, `plan` or `verdicts`, `evidenceIntegrity`, `context`, `coverage`, and `paths`.

### `veriqo verify completion <task-id> [--json]`

Read-only completion check for the latest completed run. It validates requirement snapshots, verdicts, evidence hashes, workspace freshness, and blocking or manual-review items. It never runs project code.

- Result values: `COMPLETE`, `INCOMPLETE`, `NEEDS REVIEW`, `NOT TESTED`.
- Exits `0` only for `COMPLETE` and `1` for other valid results.
- JSON includes `taskId`, `result`, `reasons`, and check details. Non-`COMPLETE` results stay on stdout with exit `1`.

### `veriqo verify author configure [options]`

Shows or updates the separate `verificationAuthoring` provider setting. Same options and validation as `requirements configure`:

- `--provider ollama` or `gemini`.
- `--model <model>`.
- `--endpoint <url>`.
- `--json`.

With no provider options it shows the current setting without calling a provider. API keys come only from `GEMINI_API_KEY`; `--api-key` is rejected.

### `veriqo verify propose <run-id> [options]`

Drafts validation-checked proposals for manual-review criteria that have no blocking scope questions.

| Option | Effect |
| --- | --- |
| `--include <path>` | Include one safe project file in context. Repeatable up to 10 files. |
| `--preview` | Print the redacted context and hash without calling the provider or writing proposals. |
| `--allow-cloud` | Allow sending context to Gemini or a non-local Ollama endpoint. |
| `--json` | Print JSON on stdout. Context preview, warnings, and progress go to stderr. |

- Context is limited and redacted. Files are checked for safe paths, size, type, and secret patterns. Test catalog metadata includes IDs, kinds, labels, test file paths, script names, package manager, and timeouts. Labels can include command text, such as `npm run test`. Structured executable paths, arguments, and environment values are not sent.
- Gemini always requires `--allow-cloud`. A local Ollama endpoint on `localhost`, `127.0.0.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL. A non-local Ollama endpoint requires `--allow-cloud`.
- With `--preview`, exits `0`. JSON includes `runId`, `preview`, `provider`, `context`, `requirements`, `testCandidates`, `cloud`, and `cloudWarning`.
- For Gemini or a non-local Ollama endpoint without `--allow-cloud`, prints a valid consent result on stdout and exits `1`. No provider call is made and no proposal file is written. JSON includes `consentRequired: true`.
- With consent or a local Ollama endpoint, calls the provider, validates the response, and saves valid proposals as pending in `proposals.json`. Invalid model items are saved as rejected records. Provider or envelope errors leave the existing proposal file unchanged.
- JSON success includes `runId`, `total`, `pending`, `rejected`, `context`, `provider`, `requirements`, `testCandidates`, `proposalsPath`, `pendingProposalIds`, and `document`.

### `veriqo verify proposals <run-id> [--json]`

Lists proposals, status counts, validation, pagination-safe summaries, and recent history for a run. JSON returns the proposal document with `taskId`, `runId`, `context`, `proposals`, and `history`.

### `veriqo verify proposal show <run-id> <proposal-id> [--json]`

Inspects one proposal, its proposed check, validation, context, and history. JSON includes `runId`, `proposal`, `context`, and `history`. Missing proposals fail with `PROPOSAL_NOT_FOUND`.

### `veriqo verify proposal accept <run-id> <proposal-id> [--json]`

Revalidates and accepts one pending proposal into `plan.json`.

- Only a planned run can accept proposals.
- Rejected, already accepted, or stale proposals cannot be accepted.
- Browser proposals need a valid local `browser.baseUrl`; file checks need a safe existing file; project-test proposals need a current catalog entry.
- On success, adds the check, updates the requirement method, marks the proposal accepted, records the applied check ID and human history, and prints JSON with `runId`, `proposalId`, `proposal`, `checkId`, and `planPath`.
- On validation failure, records a `validation-failed` history entry, leaves the plan unchanged, and exits `1`. The proposal remains pending for review.

### `veriqo verify proposal reject <run-id> <proposal-id> --reason <text> [--json]`

Rejects one pending proposal with a required non-empty reason. The reason is redacted and saved. The plan does not change. JSON includes `runId`, `proposalId`, `proposal`, and `reason`. Missing reasons fail with `INVALID_ARGUMENTS`. Rejected, accepted, or stale proposals cannot be rejected again.

### `veriqo verify coverage <run-id> [--json]`

Reports each criterion as `executable`, `accepted-proposal`, `pending-proposal`, `rejected-proposal`, `manual-review`, or `no-safe-proposal`, with reasons and every coverage gap. JSON is the redacted coverage document. Coverage is advisory; it does not run checks or block verdicts.

## Common error codes

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENTS` | Missing, extra, unknown, or invalid option or positional. |
| `UNKNOWN_COMMAND` | Unknown command or subcommand. |
| `NOT_INITIALIZED` | `.agent-qa/config.json` is missing. |
| `CONFIG_READ_FAILED` | Configuration is invalid JSON or unsafe to read. |
| `AGENT_NOT_CONFIGURED` | A command needs a saved agent. |
| `INTEGRATION_NOT_FOUND` | No dedicated integration matches the agent. |
| `INTEGRATION_NOT_IMPLEMENTED` | The adapter exists but is not implemented. |
| `TASK_NOT_FOUND` | Task file does not exist. |
| `TASK_READ_FAILED` | Task could not be read or validated. |
| `INVALID_TASK_ID` | Task ID has an unsafe or invalid form. |
| `REQUIREMENT_SET_NOT_FOUND` | No requirement set exists for the task or version. |
| `UNKNOWN_PROVIDER` | Provider is not `ollama` or `gemini`. |
| `MODEL_REQUIRED` | No model was supplied or stored. |
| `INVALID_ENDPOINT` | Endpoint is invalid, has credentials/query/fragment, or is unsupported. |
| `BROWSER_BASE_URL_REQUIRED` | `browser.baseUrl` is missing for a browser mapping or check. |
| `INVALID_BASE_URL` | Base URL is not a local root URL. |
| `BROWSER_BASE_URL_INVALID` | Plan browser base URL is invalid during browser mapping. |
| `INVALID_BROWSER_RECIPE` | Recipe JSON or schema is invalid. |
| `SPAWN_ERROR` | A test, browser, or server process could not start. |
| `SCREENSHOT_FAILED` | Browser screenshot could not be saved. |
| `SERVER_NOT_CONFIGURED` | Managed server mode has no server command. |
| `SERVER_PERMISSION_DENIED` | Managed server permission was denied. |
| `SERVER_EXITED_UNEXPECTEDLY` | Managed server stopped before readiness or check completion. |
| `SERVER_CLEANUP_FAILED` | Managed server process tree could not be stopped. |
| `GIT_ERROR` | Optional Git context command failed. |

Storage safety errors such as `STORAGE_SYMLINK_BLOCKED`, `STORAGE_HARDLINK_BLOCKED`, `STORAGE_PATH_ESCAPE`, and `STORAGE_LOCK_TIMEOUT` are listed in [Security and privacy](security-and-privacy.md). Provider errors such as `MISSING_API_KEY`, `INVALID_API_KEY`, `MODEL_NOT_INSTALLED`, `MODEL_NOT_AVAILABLE`, `RATE_LIMITED`, `PROVIDER_TIMEOUT`, `PROVIDER_UNAVAILABLE`, `PROVIDER_REQUEST_FAILED`, and `INVALID_AI_RESPONSE` are returned by generation and authoring commands. Proposal errors include `PROPOSAL_NOT_FOUND`, `PROPOSAL_REJECTED`, `PROPOSAL_ALREADY_ACCEPTED`, `PROPOSAL_ALREADY_REJECTED`, `PROPOSAL_STALE`, `PROPOSAL_INVALID`, `PROPOSALS_INVALID`, `UNSUPPORTED_PROPOSAL_METHOD`, and `INVALID_FILE_CHECK`.

## Code examples

Show help and version:

```sh
veriqo --help
veriqo --version
veriqo verify --help
```

Set up with a dedicated agent:

```sh
veriqo setup --agent "Claude Code" --server-command "npm start" --enable-prompt-capture
```

Set up with a custom agent and add a prompt:

```sh
veriqo setup --agent "My Custom Agent"
veriqo tasks add --agent "My Custom Agent" --session demo "Build a login page with an email field."
```

Configure Ollama and generate requirements:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
veriqo requirements generate <task-id>
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
```

Plan, map, and run:

```sh
veriqo verify plan <task-id>
veriqo verify discover
veriqo verify map <run-id> REQ-002 1 <test-id>
veriqo verify show <run-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

Author and review proposals:

```sh
veriqo verify author configure --provider ollama --model qwen2.5-coder:7b
veriqo verify propose <run-id> --preview
veriqo verify propose <run-id>
veriqo verify proposals <run-id>
veriqo verify proposal show <run-id> <proposal-id>
veriqo verify proposal accept <run-id> <proposal-id>
veriqo verify coverage <run-id>
```
