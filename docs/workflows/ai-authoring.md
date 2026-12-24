# AI verification authoring workflow

Verification authoring drafts checks for criteria that are still in `manual-review`. Model output is untrusted draft data. A proposal never runs and never changes `plan.json` until a person explicitly accepts it.

## 1. Configure the authoring provider

Authoring uses its own `verificationAuthoring` section in `.agent-qa/config.json`. It does not reuse requirement extraction settings.

Local Ollama:

```sh
veriqo verify author configure --provider ollama --model qwen2.5-coder:7b
```

Google Gemini:

```sh
veriqo verify author configure --provider gemini --model gemini-3.5-flash-lite
```

With Gemini, set `GEMINI_API_KEY` in your environment first. Keys are read only from the environment for each request. They are never stored in project configuration, proposal records, or command options.

Show the current setting:

```sh
veriqo verify author configure
veriqo verify author configure --json
```

Ollama is local by default. A non-local Ollama endpoint or a non-default Gemini host/address prints a warning because project context will go to that server. Gemini requires `--allow-cloud` for every request, even when you use a custom endpoint.

## 2. Prepare a planned run

Create a plan whose requirements still have manual-review criteria:

```sh
veriqo verify plan <task-id>
veriqo verify show <run-id>
```

Proposals target only criteria in `manual-review` whose requirement has no blocking scope question. Requirements with blocking ambiguity or missing information must stay in manual review. The model cannot propose a check for them.

## 3. Preview the context

Preview the exact redacted and truncated context without calling the provider:

```sh
veriqo verify propose <run-id> --preview
veriqo verify propose <run-id> --preview --include package.json
```

Add project files with repeated `--include <path>` options. Up to 10 files are included.

The context contains:

- Approved requirement descriptions, criteria, approaches, classifications, priorities, and scope items.
- Test catalog metadata: IDs, kinds, labels, test file paths, script names, package manager, and timeouts. Labels can include command text, such as `npm run test`. Structured executable paths, arguments, and environment values are not sent.
- Safe project metadata: name, languages, manifests, package manager, and script names.
- Task metadata: task ID and agent name.
- Current plan method summaries.
- Included files after path, policy, size, and secret checks.

Path rules reject `.env` files, credential files, private keys, secret directories, `.git`, `.agent-qa`, absolute paths, `..`, and symlinks. Binary files are recorded as metadata only, without content. Files are filtered for secret patterns. Requirement text, metadata, and the final context also pass deep secret redaction.

Limits:

- Each included file is truncated to 12,000 characters.
- All included files together are truncated to 20,000 characters.
- Requirement text is limited to 4,000 characters.
- Verification approaches are limited to 2,000 characters.
- The test catalog is limited to 300 entries.

`--preview` prints the context preview and SHA-256 hash. It sends no provider request and writes no proposal file. In `--json` mode, the preview and warnings go to stderr so stdout stays valid JSON.

## 4. Generate proposals locally

Use a local Ollama endpoint:

```sh
veriqo verify propose <run-id> --include package.json
```

Veriqo checks the context, sends it to the provider with a prompt that marks it as untrusted data, validates the response, and saves valid proposals as `pending`.

The model can propose only:

- `project-tests`: an existing `testCatalog` ID. The model cannot provide commands, arguments, executables, or environment variables.
- `browser`: a recipe with supported actions, semantic locators, and at least one direct assertion. CSS, XPath, scripts, external URLs, uploads, downloads, and secret-like values are rejected.
- `file-inspection`: `file-exists` or `file-contains` for an existing safe project-relative regular file.

Veriqo never writes test files, edits application code, or creates arbitrary commands. Invalid or unsafe model output is saved as a rejected proposal with a reason. Provider errors, invalid JSON, or an invalid response envelope stop the command and leave the existing proposal file unchanged.

## 5. Cloud consent

Gemini always requires `--allow-cloud` before project context is sent. A local Ollama endpoint on `localhost`, `127.0.0.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL. A non-local Ollama endpoint requires `--allow-cloud`. Cloud requests print a warning first.

`--preview` is optional. Use it to inspect the redacted context without sending it:

```sh
veriqo verify propose <run-id> --preview
```

After you review the preview, send the request locally:

```sh
veriqo verify propose <run-id>
```

For Gemini or a non-local Ollama endpoint, add explicit consent:

```sh
veriqo verify propose <run-id> --allow-cloud
```

Without `--allow-cloud`, a request to Gemini or a non-local Ollama endpoint does not call the provider and saves no proposal. The command exits `1` with `consentRequired: true` in JSON mode and a normal message on stdout. This is a valid negative result, not a command error.

## 6. Review proposals

List proposals and history:

```sh
veriqo verify proposals <run-id>
veriqo verify proposals <run-id> --json
```

Inspect one proposal:

```sh
veriqo verify proposal show <run-id> <proposal-id>
veriqo verify proposal show <run-id> <proposal-id> --json
```

A proposal record shows its status, requirement and criterion, proposed check, rationale, validation, stale or rejection reason, and history.

Statuses are `pending`, `accepted`, `rejected`, and `stale`.

## 7. Accept or reject

Accept a pending proposal:

```sh
veriqo verify proposal accept <run-id> <proposal-id>
```

Before it writes the plan, Veriqo revalidates the proposal against the latest approved requirement snapshot and the current plan.

- Browser proposals need a valid local `browser.baseUrl` in `plan.json` before acceptance.
- File-inspection proposals need the checked file to exist as a safe regular project file.
- Project-test proposals need the referenced catalog test.
- A failed acceptance records a `validation-failed` history entry, leaves the plan unchanged, and exits `1`.

Acceptance adds only that proposal's check to the target criterion, updates the requirement method summary, marks the proposal `accepted`, and records the applied check ID and a human history entry.

Reject a pending proposal with a required reason:

```sh
veriqo verify proposal reject <run-id> <proposal-id> --reason "The check does not match the criterion."
```

The reason is redacted and saved. The plan does not change. A rejected proposal cannot be accepted later. Using `--json` prints JSON.

## 8. Check coverage

Run:

```sh
veriqo verify coverage <run-id>
veriqo verify coverage <run-id> --json
```

Coverage classifies every criterion as:

- `executable`: the plan has an executable check.
- `accepted-proposal`: the executable check came from an accepted proposal.
- `pending-proposal`: a pending proposal needs review.
- `rejected-proposal`: proposals for the criterion were rejected.
- `manual-review`: the requirement has blocking scope questions.
- `no-safe-proposal`: no executable check, pending proposal, or safe proposal exists.

Every non-executable criterion has a gap with an explanation. Coverage is also included in `verify show` and in the JSON and Markdown reports. Completed runs mark remaining pending proposals stale.

## 9. Stale proposals

A pending proposal becomes stale when:

- A new generation replaces it.
- The run is completed.
- The approved requirement set version or hash changes.
- The target criterion is missing or changed.
- A referenced project test identity or command changes.

An accepted proposal becomes stale if its applied check is removed or changed in the plan. Stale proposals cannot be accepted or rejected.

## 10. Run accepted checks

Accepted proposals become ordinary checks in `plan.json`. They still require fresh permission and fresh evidence in `verify run`:

```sh
veriqo verify show <run-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

Pending, rejected, stale, and tampered proposal metadata never affect verdicts, evidence, or completion. Completion never reads proposal metadata. Coverage is advisory and can be complete while checks still fail or need review.

## 11. Limits

- Authoring covers only manual-review criteria without blocking scope questions.
- Context redaction uses pattern-based filters. It reduces accidental secret exposure but cannot detect every sensitive value. Always review the preview before sending files to a cloud provider.
- Local validators enforce safe paths, recipes, test IDs, and methods. Omitted criteria stay in manual review with a coverage gap.
- Authoring never edits application code, writes project test files, runs proposed checks, or resolves requirement ambiguity.
- Browser proposals need a valid local `browser.baseUrl` before acceptance.
