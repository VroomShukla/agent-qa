# Security and privacy

Veriqo runs locally and keeps its records in `.agent-qa/` inside your project. It does not require an account or a hosted service. Some optional features send data to AI providers or run project code. This page describes what data goes where, what protection exists, and the limits.

## Data locations

| Data | Where it goes | Control |
| --- | --- | --- |
| Tasks and prompts | `.agent-qa/tasks/` and `.agent-qa/events/` | Prompt capture is off by default. Hooks store only prompt fields, not assistant output. |
| Requirement sets | `.agent-qa/requirements/` | Created by AI extraction. Contain task quotes and source IDs. |
| Verification plans and runs | `.agent-qa/verification-runs/` | Local only. |
| Evidence and screenshots | `.agent-qa/evidence/` | Local ignored files. Browser checks may capture page text and masked screenshots. |
| Reports | `.agent-qa/reports/` | Local JSON and Markdown files. |
| Provider settings | `.agent-qa/config.json` | Provider ID, model, and endpoint only. No API keys. |
| Agent hooks | Agent project files and hook scripts | Installed only for the selected integration. Manual mode creates none. |

`.agent-qa/.gitignore` ignores all files in `.agent-qa/` except itself. Keep `.agent-qa/.gitignore` tracked and leave the rest untracked. Veriqo does not edit your root `.gitignore` and does not manage `.env` files.

## AI providers

Requirement extraction sends the captured task prompt and follow-up instructions to the configured provider. It also sends the output schema and instructions.

| Provider | Endpoint | Data path | Credential |
| --- | --- | --- | --- |
| Ollama | Default `http://localhost:11434` | Stays on the local machine by default | None |
| Gemini | Default `https://generativelanguage.googleapis.com/v1beta` | Sent to Google | `GEMINI_API_KEY` from the process environment |

Gemini requests set `store: false` in the request body. Review Google's terms for how the API handles data. Veriqo cannot guarantee provider-side retention or logging.

- A custom endpoint can send data to another host. Veriqo warns about a non-local Ollama endpoint or a non-default Gemini host/address.
- Veriqo does not read `.env` files. Set `GEMINI_API_KEY` in your environment.
- Veriqo never stores API keys in configuration, plans, proposals, evidence, reports, or command options. `--api-key` is rejected.
- Malformed endpoints and endpoint credentials are not printed in command output.
- API errors can include provider messages. Veriqo redacts secret-looking values before writing output.
- Prompts may contain secrets. Do not include credentials, private keys, or personal data in prompts unless your provider policy allows it.

### Verification authoring

Authoring sends a separate context to its configured provider:

- Approved requirement descriptions, criteria, approaches, classifications, priorities, and scope items.
- Safe project metadata and task metadata.
- Test catalog metadata: IDs, kinds, labels, test file paths, script names, package manager, and timeouts. Labels can include command text, such as `npm run test`. Structured executable paths, arguments, and environment values are not sent.
- Optional files included with `--include`.

Before sending, Veriqo filters context for secret paths and patterns. File text, metadata, and requirement text are redacted and truncated. Use `--preview` to inspect the exact redacted context before any network call.

Gemini always requires `--allow-cloud`. A local Ollama endpoint on `localhost`, `127.0.0.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL. A non-local Ollama endpoint requires `--allow-cloud`. Without consent, Veriqo does not call the provider and creates no proposal file. Redaction is pattern-based. It reduces accidental exposure but cannot find every secret. Never include sensitive files unless you have reviewed the preview and accepted the risk.

## Prompt capture privacy

Prompt capture is disabled by default. You must opt in with `--enable-prompt-capture`, `veriqo tasks enable`, or setup after capture is enabled.

- Hooks read event input from standard input, capped at 1 MiB.
- Prompts over 100,000 characters are ignored.
- Hooks extract only allowlisted fields: event name, session ID, prompt ID, turn ID, prompt text, and project directory or workspace root.
- Hooks do not store raw payloads, tool calls, assistant responses, or transcripts.
- Malformed or oversized input is ignored without blocking the agent.
- Manual tasks via `veriqo tasks add` store prompt text locally. Standard input is used when no prompt argument is given.
- Uninstalling an integration removes its hooks and script but does not delete tasks, events, requirements, runs, evidence, or reports.

Coding agents and model providers may keep their own logs or histories. Veriqo cannot control that.

## Safe storage

Veriqo uses shared safe-storage functions for its state and for reading and removing agent hook files. Checks include:

- The storage root must be an absolute directory inside the project.
- `.agent-qa` and its managed folders must be real directories, not symbolic links or junctions.
- Resolved paths must stay inside the project root.
- Reads use `lstat`, reject symbolic links, reject hard-linked files (`nlink` greater than 1), verify regular-file type, and resolve the real path before reading.
- Writes use safe targets, temporary files, exclusive creation where needed, and atomic replacement or linking where the platform supports it.
- Unsupported file types, path escapes, links, and path changes fail with stable storage error codes:
  - `STORAGE_ROOT_INVALID`
  - `STORAGE_ROOT_UNAVAILABLE`
  - `STORAGE_PATH_ESCAPE`
  - `STORAGE_PATH_INVALID`
  - `STORAGE_UNSAFE_TARGET`
  - `STORAGE_PATH_CHANGED`
  - `STORAGE_SYMLINK_BLOCKED`
  - `STORAGE_HARDLINK_BLOCKED`
  - `STORAGE_INVALID_DATA`
  - `STORAGE_DURABILITY_WARNING`
  - `STORAGE_READ_FAILED`
- Lock files are placed in the operating system temporary folder and include a host and project identity. A stale or busy lock can fail with `STORAGE_LOCK_TIMEOUT`.

`veriqo doctor` inspects storage state without changing files. It checks the root, managed folders, `.gitignore`, symlinks, hard links, malformed JSON, leftover temporary files, and scan limits. It scans up to 2,000 files, skips JSON files over 5 MiB, and lists at most 10 problems per finding.

### Limits of safe storage

Safe storage is designed for a cooperative local-user model. It is not a defense against another process with the same user permissions.

- A time-of-check to time-of-use race window remains between path inspection and file access.
- On Windows, Node.js does not expose `O_NOFOLLOW` behavior equivalent to POSIX. Veriqo relies on `lstat`, file type, hard-link count, and `realpath` checks. A local attacker can still race path replacement.
- On Windows, directory junctions and hard links are tested. File symlinks can be unavailable without Developer Mode or symlink privilege; tests skip only file-link cases explicitly and keep junction and hard-link checks active.
- On macOS, `/var` real-path aliases and case-variant paths are covered by tests. Lock keys use filesystem identity (device and inode) when the project root exists. Case variants share one key on case-insensitive volumes, and distinct directories keep separate keys on case-sensitive volumes. If the filesystem does not report usable identity, lock keys fall back to canonical paths. On macOS and Linux, the fallback preserves case, so case variants can then get different keys on case-insensitive macOS volumes. On Windows, the fallback lowercases names, so case-only variants could share a key on a case-sensitive volume without usable identity. On all platforms, a process with the same user permissions can modify or replace files after checks complete.
- Tested platforms are GitHub-hosted Ubuntu, Windows, and macOS runners with Node.js 24 and Node.js 26. Every CI job records `process.platform` and `process.arch` in its log and job summary. Alpine Linux, musl libc, and other architectures are not tested.
- Hard-link detection relies on `nlink`. Some file systems or virtual file systems do not report link counts reliably.
- Storage checks protect Veriqo-managed state and agent hook/settings access. They do not sandbox project tests, browsers, development servers, or other tools.
- Temporary lock files are host-local and do not coordinate across network shares or separate machines.

## Project tests and managed servers

Project tests and browser checks run only after explicit permission for each check.

- Permission shows the command, working directory, timeout, and extra environment variable names before execution.
- Permission is not saved and is needed again for each run.
- Test commands run with your operating system permissions. This is not a security sandbox. A test can read, write, or delete files your user can access.
- Unsupported commands, executables, arguments, symlinks, and unsafe scripts are rejected before execution.
- npm scripts run with `--ignore-scripts` so lifecycle hooks do not run. pnpm, yarn, and bun scripts with pre/post hooks are not offered.
- Test processes get a minimal environment allowlist, not your full environment. API keys are excluded. `--env` adds a named variable; its value is not stored.
- Output is bounded and redacted. Redaction covers common secret patterns, values of sensitive-named parent environment variables, and values of explicitly approved `--env` variables. It does not redact every parent environment variable. Redaction is pattern-based and cannot catch every secret. Tests can still print sensitive values in transformed forms.
- Managed servers use a minimal environment and a validated simple command. They run from the project root and stop only the process tree Veriqo started. They are not sandboxed.
- Server readiness checks only confirm that the URL returned an HTTP response. They do not prove the server is safe or healthy.
- Process tree stopping uses platform tools and can fail. A failed cleanup gives `NEEDS REVIEW`.

## Browser checks

Browser checks use Playwright and Chromium when installed in the project. Veriqo does not install them.

- Only `localhost`, `127.0.0.1`, and `::1` origins are allowed.
- Navigation and requests must stay on the approved local origin. External navigation, requests, and redirects are blocked and recorded.
- File URLs, uploads, downloads, popups, new tabs, and disallowed schemes are blocked.
- Each check uses a fresh browser context and blocks service workers.
- Only semantic locators and safe recipe actions are allowed. Recipes cannot run JavaScript.
- Use synthetic test data only.
- Fields marked `"sensitive": true` are redacted in saved evidence. The permission prompt still shows recipe values so you can review them. Do not put real secrets in recipes.
- Password-like inputs are masked in screenshots. Veriqo does not save cookies or storage contents.
- Page text, errors, logs, and network events are truncated and redacted.
- A screenshot or page text can still contain private data visible on the page. Store `.agent-qa/` locally and do not commit it.
- The app and browser run with your user permissions. Browser isolation is not an operating-system security boundary for a malicious local site.

## Privacy in reports and evidence

Reports and evidence can contain:

- Requirement text, criterion wording, and source quotes from the task.
- File paths and short file-text snippets for file inspection.
- Test names, redacted output, exit codes, and timings.
- Browser actions, assertion values, page text snippets, screenshots, errors, and server logs.
- Workspace hashes and metadata-only path inventory.
- Optional Git paths and statuses, without diff text.

Veriqo tries to omit secret paths from workspace and Git inventory and redact secret-looking values. This is best-effort protection, not a guarantee. Treat `.agent-qa/` as private local data.

## Integrity and completion limits

Evidence files have sizes and SHA-256 hashes in an evidence index. Approval and plan records use SHA-256 content hashes. Completion verifies that records and evidence match their recorded hashes and that the workspace fingerprint is unchanged.

These hashes detect accidental changes and simple tampering with local records. They are not digital signatures. Anyone who can write all files under `.agent-qa/` can rewrite records consistently. Completion also cannot prove behavior that was never checked, and workspace fingerprints skip excluded paths, secret paths, symlinks, dependencies, caches, and files outside the configured scan limits.

## Network use

Normal CLI commands do not require the internet, with these exceptions:

- `veriqo requirements generate` calls the configured Ollama or Gemini provider.
- `veriqo verify propose` calls the configured authoring provider unless you use `--preview`.
- Browser checks connect only to the configured local app and block non-local requests.
- Managed servers run whatever local command you configured; that command may use the network.
- Project tests run project code; those tests may use the network.

The default test suite does not call external networks, Gemini, or real coding agents. It uses local mock servers on loopback addresses.

## Reporting a security issue

Do not open a public issue with exploit details or private data. Follow the [Security policy](../SECURITY.md) for supported versions and reporting steps. Use GitHub's [private vulnerability reporting form](https://github.com/VroomShukla/veriqo/security/advisories/new). Keep reports free of real prompts, keys, and `.agent-qa/` files.
