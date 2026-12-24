# Troubleshooting

Start with the read-only doctor:

```sh
veriqo doctor
veriqo doctor --json
```

The doctor exits `0` when there are no error-level checks and `1` when an error exists. Warnings do not fail the command. It checks runtime, configuration, storage, integration health, providers, Git, and Playwright. It never edits files, calls providers, or prints secrets.

For integration details:

```sh
veriqo integrations doctor
veriqo integrations doctor --json
```

## Setup and storage

### `NOT_INITIALIZED`

Run setup in the project folder:

```sh
veriqo setup --agent "Claude Code" --enable-prompt-capture
```

Use `veriqo init` for the interactive wizard. For a custom agent, run `veriqo setup --agent "My Custom Agent"`.

### `CONFIG_READ_FAILED`

`.agent-qa/config.json` is malformed, unsafe, or unreadable. The error does not print file contents. Inspect the file locally, fix the JSON, or restore a valid configuration. If `.agent-qa` or `config.json` is a symbolic link, junction, or hard link, Veriqo rejects it. Replace it with a real file or folder inside the project. Keep existing state if you need it for later recovery.

### `Storage directory is missing` or `.agent-qa/.gitignore is missing.`

Run:

```sh
veriqo init
veriqo setup
```

Existing configuration is preserved and missing folders are created. If `.agent-qa` is a symbolic link or junction, remove the link first and create a real directory inside the project.

### Storage path or link errors

`STORAGE_SYMLINK_BLOCKED`, `STORAGE_HARDLINK_BLOCKED`, `STORAGE_PATH_ESCAPE`, and related codes mean a managed path failed safe-storage checks. Use real directories and regular single-link files inside the project. Do not use linked `.agent-qa` folders, shared config files, or agent settings files linked outside the project.

### `STORAGE_LOCK_TIMEOUT`

Another Veriqo command or hook holds a lock, or a lock file is stale in the operating system temporary folder. Wait and run the command again. Check for leftover lock files only if no Veriqo process is running.

### Doctor warnings about temporary files or malformed JSON

- `.tmp` files under `.agent-qa` are leftovers from interrupted writes. Check the related command result before you remove them.
- Malformed JSON under `.agent-qa` can come from manual edits or an interrupted process. Restore from a backup or create a new plan and run. Do not edit evidence by hand; integrity checks will report it.

## Agents and prompt capture

### No tasks after sending a prompt

1. Check capture status:

   ```sh
   veriqo tasks status
   veriqo tasks list
   ```

2. Enable capture if it is off:

   ```sh
   veriqo tasks enable
   ```

   Or rerun setup with `--enable-prompt-capture`.

3. Start the coding agent from the project root.
4. Trust the project hooks in the agent. See the trust notes in [Integrations](integrations.md#supported-integrations):
   - Codex: open `/hooks` and trust the Veriqo hooks.
   - Cursor and Antigravity: trust the workspace and leave Restricted Mode.
   - Gemini CLI: review the first-run hook warning and allow the hook.
5. Check the integration:

   ```sh
   veriqo integrations status
   veriqo integrations doctor
   ```

6. Use manual capture if hooks remain blocked:

   ```sh
   veriqo tasks add --agent "Claude Code" --session demo-session "Your prompt text."
   ```

Hooks ignore malformed or oversized input, and oversized prompts over 100,000 characters are not saved. They also ignore events when the hook script path does not resolve to the project root. Reinstall to repair the script:

```sh
veriqo integrations install
```

### Integration state is `not-working`, `partial`, or `outdated`

Reinstall or repair:

```sh
veriqo integrations install
```

If the agent reports a malformed settings file, fix the JSON error first. Veriqo does not overwrite invalid settings. A settings or hook file that is a symbolic link or hard link is rejected; replace it with a regular local file inside the project.

### Custom agent says no dedicated integration exists

This is normal. Veriqo supports custom and unknown agents through manual tasks. Use `veriqo tasks add` or the [manual agent workflow](workflows/manual-agent.md).

## AI providers

### `UNKNOWN_PROVIDER` or `MODEL_REQUIRED`

Configure a supported provider and a model:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
veriqo verify author configure --provider ollama --model qwen2.5-coder:7b
```

Gemini model example:

```sh
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
```

### `MISSING_API_KEY` or `INVALID_API_KEY`

Set `GEMINI_API_KEY` in the process environment before the command:

```sh
export GEMINI_API_KEY="your-api-key"
```

In PowerShell:

```powershell
$env:GEMINI_API_KEY = "your-api-key"
```

Veriqo does not read `.env` files. Check that the variable is non-empty in the same terminal that runs the command. Get a key from Google AI Studio if you do not have one.

### `MODEL_NOT_INSTALLED` or `MODEL_NOT_AVAILABLE`

For Ollama, confirm the server is running and the model is pulled:

```sh
ollama list
ollama pull qwen2.5-coder:7b
```

Use the exact model name in `requirements configure` or `verify author configure`. For Gemini, check the model name and your project's access to it.

### `PROVIDER_TIMEOUT`, `PROVIDER_UNAVAILABLE`, `RATE_LIMITED`, or `PROVIDER_REQUEST_FAILED`

- Confirm the provider endpoint and network access.
- For Ollama, confirm the local server is running at the configured endpoint.
- For Gemini, wait and retry after a rate limit.
- Check proxy and firewall settings.
- Run `veriqo doctor` to check provider configuration.

### Custom endpoint warning

A warning means prompts or authoring context will go to a non-local Ollama server or a non-default Gemini host/address. Review the endpoint before you continue. Endpoint credentials and query strings are rejected.

## Requirements

### Validation errors

Run:

```sh
veriqo requirements validate <task-id>
```

Fix the listed fields in `.agent-qa/requirements/<task-id>.v1.json`. Common causes are a missing source prompt ID, empty `acceptanceCriteria`, an inferred requirement without assumptions, or an invalid classification, priority, or impact value. Then validate and approve again:

```sh
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
```

### Approval is missing or stale

An approved set must match its exact file hash. Any edit, including whitespace, invalidates approval. Approve again:

```sh
veriqo requirements approve <task-id>
```

If the requirement set structure changed, run `requirements validate` first. Older versions are kept; create a new version by extracting again or edit the current draft before approval.

### `The latest requirement set is not approved`

Open the requirement status:

```sh
veriqo requirements status <task-id>
veriqo requirements show <task-id>
```

Validate and approve the latest set. A verification plan never uses a draft or an older approval for modified content.

## Verification planning and mapping

### Blocking ambiguity keeps a requirement in review

A blocking ambiguity or missing-information item prevents `PASS`, even if a test or recipe is mapped to the criterion. Resolve the wording in the requirement set, remove the blocking classification only after review, validate, and approve again. Then create a new plan:

```sh
veriqo verify plan <task-id>
```

Non-blocking details do not block passing criteria, but they are still shown in the plan and reports.

### `Test candidate not found` or mapping fails

Run discovery again and use a candidate ID from the plan:

```sh
veriqo verify discover
veriqo verify plan <task-id>
veriqo verify show <run-id>
```

Old candidate IDs belong to an older plan. Create a new plan if the scripts or test files changed. Test commands must use safe relative paths and existing project files.

### Browser mapping fails

Check that:

- `browser.baseUrl` is set to a local root URL such as `http://127.0.0.1:4173/`.
- The recipe is valid JSON, 64 KiB or smaller, starts with `goto`, and has at least one assertion.
- Every locator uses one allowed semantic kind.
- Paths start with `/` and have no scheme or host.
- Every assertion is supported. See the [browser workflow](workflows/browser-verification.md#4-write-and-validate-recipes).

### Browser base URL errors

Use only `http://` or `https://`, host `localhost`, `127.0.0.1`, or `::1`, and path `/`. Do not add a query string, hash, credentials, or a subpath. Correct the URL in `plan.json` and validate the plan again.

## Verification runs

### The run stops with an invalid plan

Run:

```sh
veriqo verify show <run-id>
```

Fix the reported fields. A plan can fail validation when a requirement ID, criterion number, method, check ID, timeout, command, browser setting, test catalog entry, or requirement hash is wrong. Invalid plans produce no evidence or reports. For browser recipes, remap the corrected recipe with `verify browser map` or create a new plan.

### Permission prompt appears or check is `NOT TESTED`

Interactively answer `y` or `yes` to each prompt. For automation, pass the documented flags:

```sh
veriqo verify run <run-id> --allow-test CHK-001 --allow-browser CHK-002 --allow-server
```

Use only the flags and check IDs in your plan. Permission is not saved between runs.

### Project tests fail or need review

- `FAIL` means a test assertion failed. Run the project test locally to see the full failure and fix the cause.
- `NEEDS REVIEW` means a test was skipped, todo, cancelled, timed out, crashed, printed unsupported output, or produced no parsed tests. Use a supported Node test file or TAP-compatible output, or raise the timeout with:

  ```sh
  veriqo verify map <run-id> REQ-002 1 <test-id> --timeout 60000
  ```

- Check that the test does not depend on API keys or variables that are not on the allowlist. Add a variable name with `--env` if needed.
- Package scripts run in the project root only. TypeScript tests need a package script that you map instead of a direct Node test file.

### Browser check is `NOT TESTED`

Install the optional tools in the project folder:

```sh
npm install --save-dev playwright
npx playwright install chromium
```

Completed runs cannot be rerun. A second `veriqo verify run` on a completed run fails with `RUN_ALREADY_COMPLETED`. Create a new plan from the task and run it:

```sh
veriqo verify plan <task-id>
veriqo verify run <new-run-id>
```

To reuse compatible mappings from the old run, run `veriqo verify plan <task-id> --from <run-id>` instead. Check the new plan has a valid local `browser.baseUrl`.

For managed server mode:

- Set `developmentServer.command` with setup or in configuration.
- Set `browser.server.mode` to `"managed"`.
- Check the plan includes `readinessTimeoutMs`.
- Make sure the base URL is free. If another process already listens there, managed mode refuses to start and gives `NOT TESTED`.

### Browser check fails or needs review

- Confirm the app is running in existing mode or starts cleanly in managed mode.
- Check the URL path, page title, labels, roles, and visible text against the recipe.
- Use semantic locators and avoid duplicate or ambiguous text.
- Fix blocked external requests so the page loads only from the local origin.
- Increase the browser or check timeout if the page is slow.
- Review `.agent-qa/evidence/<run-id>/` and the Markdown report. Do not edit evidence files after a run.

### Managed server fails to start or stop

- Use a simple executable and arguments without shell operators. Shells such as `cmd`, `sh`, `bash`, `powershell`, and `pwsh` are rejected.
- Keep the command at 30 arguments or fewer and 500 characters or fewer.
- Confirm the project root has the package script or server file.
- On Windows, `.cmd` and `.bat` shims run through `cmd.exe /d /s /c` without a shell.
- If cleanup reports failure, check for a leftover child process before starting a new run. Managed cleanup failure gives `NEEDS REVIEW`.

### A failed run blocks `COMPLETE`

Inspect the latest completed run and completion reasons:

```sh
veriqo verify show <run-id>
veriqo verify completion <task-id>
veriqo verify completion <task-id> --json
```

Fix the application or checks, create a new plan, run it, and check completion again. If requirements changed, approve the new set before planning.

## Completion and re-verification

### Completion says `NEEDS REVIEW` because the workspace changed

The project changed after the run. Create a fresh plan from the last valid run:

```sh
veriqo verify plan <task-id> --from <run-id>
veriqo verify run <new-run-id>
veriqo verify completion <task-id>
```

New permissions are required. See [Completion and re-verification](workflows/completion-and-reverification.md).

### `verify plan --from` refuses the source run

Common causes:

- The source run belongs to another task.
- The approved requirement set is newer or has a different content hash.
- The source plan or snapshot is invalid or tampered with.
- Browser recipes or checks in the source plan are invalid.

Approve the changed requirements and create a normal plan:

```sh
veriqo verify plan <task-id>
```

### An older run never gets `COMPLETE`

A run without a workspace fingerprint, context hash, or complete evidence cannot be `COMPLETE`. Create a new plan and run it with the current Veriqo version.

### Workspace fingerprint is incomplete

The project exceeds workspace scan limits: 5000 files, depth 12, file size 2 MiB, or total bytes 64 MiB. Move large dependencies, build outputs, caches, or generated files to excluded locations, or use a smaller project folder. Do not rely on `COMPLETE` for an incomplete workspace scan.

## Authoring proposals

### Proposal requires cloud consent

Preview first:

```sh
veriqo verify propose <run-id> --preview
```

Review the context, then allow the request if appropriate:

```sh
veriqo verify propose <run-id> --allow-cloud
```

Without `--allow-cloud`, the command exits `1`, prints a valid consent-required result, and sends nothing. This is expected. Gemini always requires `--allow-cloud`. A local Ollama endpoint on `localhost`, `127.0.0.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL. A non-local Ollama endpoint requires it.

### No proposals were generated

- Proposed checks target only `manual-review` criteria without blocking scope questions.
- If the model returns no valid proposals for a criterion, coverage shows `no-safe-proposal` or stays in manual review.
- Run `veriqo verify coverage <run-id>` to see gaps.
- Ensure the authoring provider is configured with `veriqo verify author configure`.

### Proposal acceptance fails validation

Acceptance rechecks the latest plan, requirement snapshot, test catalog, and file or browser settings. Pending proposals can become stale after a new generation, completion, requirement change, or mapping change. Run:

```sh
veriqo verify proposals <run-id>
veriqo verify proposal show <run-id> <proposal-id>
veriqo verify coverage <run-id>
```

For browser proposals, set a valid local `browser.baseUrl` in `plan.json` before acceptance. For file checks, make sure the file exists and is a safe project file. Generate new proposals if the old ones are stale.

## Platform notes

### Tested platform scope

- Required CI tests Node.js 24 and Node.js 26 on GitHub-hosted Ubuntu, Windows, and macOS runners.
- CI logs and job summaries record `process.platform` and `process.arch` for each CI job.
- Alpine Linux, musl libc, and architectures not used by the required runners are not tested. Do not assume support for them.
- Test scripts and CI run on the operating system test runner. They use explicit file paths and `process.execPath`, not shell-dependent glob patterns.

### Windows

- POSIX file permission tests are skipped on Windows with an explicit reason.
- Directory junction tests are required and must run. File symlink tests skip only when the Windows environment lacks Developer Mode or symlink privilege, and the skip includes the error code. Hard-link tests run.
- Node.js does not provide `O_NOFOLLOW` equivalent behavior on Windows. Storage safety uses file-type, hard-link count, and realpath checks, with a remaining local race risk.
- Shell examples use Git Bash syntax. In PowerShell, use PowerShell copy and environment commands shown in the guides.
- Project tests and managed servers run package manager `.cmd` and `.bat` shims through `cmd.exe` without `shell: true`. Direct Node test paths still use the Node executable directly.
- Managed server cleanup uses `taskkill /T` and tests that server child processes also stop.
- Use forward slashes in documented relative paths. Veriqo stores relative paths with `/`.

### macOS and Linux

- Storage reads and writes use the platform's POSIX link and permission behavior where available. Tests cover mode bits. The POSIX test swaps a validated storage file with a symlink before the actual read open and verifies that `O_NOFOLLOW` produces `STORAGE_SYMLINK_BLOCKED` without returning external content.
- Lock keys use filesystem identity when the project root exists. On macOS, `/var` real-path aliases and case variants on case-insensitive volumes share one lock key. On case-sensitive volumes, directories that differ only by case keep distinct keys. If the filesystem does not report usable identity, lock keys fall back to canonical paths. The fallback preserves case on macOS and Linux and lowercases names on Windows.
- Process tree cleanup uses process groups for managed servers and project tests. Tests cover servers that spawn child processes.

### Playwright unavailable

Browser checks are unavailable. Optional real-browser tests skip by default when Playwright or Chromium is missing, and Node reports the reason. All other features work, and the default offline suite includes mocked browser tests that run without Playwright. The required CI browser job installs a pinned Playwright version and Chromium, runs required mode, and fails if either is missing or if either browser test is skipped.

### Optional real-agent tests

Real-agent smoke tests are skipped by default. They require `AGENT_QA_REAL_AGENT_SMOKE=1`, explicit agent selection in `AGENT_QA_REAL_AGENT_SMOKE_AGENTS`, and a configured command for each selected agent. Cursor and Google Antigravity are manual-only. The optional workflow runs these checks only on manual dispatch, never on pull requests.

## Where to look next

- [Core concepts](concepts.md)
- [Verification reference](verification.md)
- [Security and privacy](security-and-privacy.md)
- [CLI reference](cli-reference.md)
