# Verification reference

Verification compares approved acceptance criteria with direct evidence. It uses four methods: `file-inspection`, `manual-review`, `project-tests`, and `browser`. This page covers the shared rules. Detailed steps are in the [workflow guides](index.md#verification-workflows).

## Planning

Run:

```sh
veriqo verify plan <task-id>
veriqo verify plan <task-id> --from <run-id>
veriqo verify show <run-id>
```

The planner needs the latest approved requirement set. It validates the approval record and the exact file content hash. A draft set, an edited approved set, or a missing or mismatched approval record is refused.

The plan is deterministic and contains:

- Run ID, task ID, requirement set version and hash, and generation time.
- A `browser` section with engine `playwright`, browser `chromium`, default server mode `existing`, `baseUrl: null`, and `timeoutMs: 30000`.
- Read-only test discovery data and a test catalog with candidate IDs.
- One requirement entry for each approved requirement.
- For each requirement, unresolved scope items and blocking reasons.
- For each acceptance criterion, a method, reason, and checks.

The planner assigns `file-inspection` only when a criterion matches a supported static file sentence. Other criteria get `manual-review` with an empty check list. For requirements with material unresolved ambiguity or missing information, the planner keeps every criterion in manual review, and the requirement cannot get `PASS` even if a check is mapped later.

`verify plan --from <run-id>` reuses compatible mappings from an older valid plan for the same task and latest approved requirement set. It records file changes, kept mappings, dropped mappings, and fallback methods. It never reuses evidence, verdicts, reports, completion results, or permissions. See [Completion and re-verification](workflows/completion-and-reverification.md).

## File inspection

The planner recognizes sentences in these forms:

```text
The file `README.md` exists.
The file `package.json` contains "veriqo-demo-login-app".
```

The path must be a safe project-relative path. The check runs read-only during `verify run` and creates direct evidence. `file-exists` passes with evidence result `exists`. `file-contains` passes with `found` when the exact text is present. A missing file or missing text gives `FAIL` for that file check.

Policy limits:

- Reject absolute paths, drive paths, empty segments, `.` or `..`, trailing dots or spaces, and null bytes.
- Reject paths inside `.agent-qa`, `.git`, secret directories, `.env` files, private keys, credential files, secrets files, and service-account files.
- Do not follow symbolic links.
- Reject files larger than 2 MiB.
- Reject paths outside the project after resolving the real path.
- Redact evidence snippets.

A blocked path or policy refusal is not a pass. It produces `NEEDS REVIEW` or `NOT TESTED` as recorded in the verdict explanation.

## Manual review

`manual-review` is a checklist for a person. It never gives `PASS`. A requirement stays in manual review when:

- A criterion does not match file inspection.
- A criterion has no mapped project test or browser recipe.
- The requirement has unresolved ambiguity or missing information with blocking impact.
- An accepted authoring proposal has not been added to the criterion.

You can replace a manual-review criterion with a project test using `verify map`, a browser recipe using `verify browser map`, or an accepted authoring proposal.

## Project tests

Use `verify discover` to list read-only candidates, then `verify map` to assign a candidate to one criterion. Accepted commands are direct Node test files and safe test-named package scripts. Each check needs permission before it runs.

The runner parses TAP and Node spec output and requires every mapped test to pass with no skips, todos, or cancellations. Exit code 0 alone does not pass. See the [project-test workflow](workflows/project-tests.md) for discovery, permission, environment, redaction, verdict, and limit details.

## Browser checks

Browser checks run Chromium through Playwright against a local URL. They use validated JSON recipes with safe actions and semantic locators. Each check needs permission. Managed server mode starts one configured command after server permission and stops the process tree it started.

Only local origins `localhost`, `127.0.0.1`, and `::1` are allowed. The app must be on the root path of the base URL. Recipes cannot navigate to other origins, use raw selectors, run scripts, upload, or download. Evidence includes assertion outcomes, a page snippet, errors, network events, and masked screenshots. See the [browser workflow](workflows/browser-verification.md) for recipe schema, server rules, and security limits.

## Evidence

Each run writes `evidence/<run-id>/index.json` with an entry for every evidence item. An index entry has an ID, kind, method, requirement and criterion link, result, timestamps, a safe relative path, size, and SHA-256 hash. Screenshots are stored as files with hashes.

At the start and end of verification, Veriqo records a workspace fingerprint. It also captures optional Git change context with paths and statuses only.

Reports are written to:

```text
.agent-qa/reports/<run-id>.json
.agent-qa/reports/<run-id>.md
```

Reports include the plan summary, verdicts, evidence references, workspace state, Git context, and coverage gaps. Results and output are redacted and size-limited.

## Verdict rules

Every requirement gets exactly one verdict:

| Verdict | Rule |
| --- | --- |
| `PASS` | Every criterion has direct passing evidence from file inspection, project tests, or browser checks. No blocking scope item remains. No manual review remains. |
| `FAIL` | Direct evidence shows a missing file, missing required text, failed test, or failed browser assertion. A blocking scope item is not needed to record a direct fail. |
| `NEEDS REVIEW` | Evidence is missing, uncertain, timed out, crashed, unparsed, or incomplete. Manual review applies. A blocking ambiguity or missing-information item applies. A browser or server check records review-level errors. |
| `NOT TESTED` | A check did not run because permission was denied, a tool was missing, a prerequisite was unavailable, or another precondition blocked execution. |

The overall run result uses this order:

```text
FAIL > NEEDS REVIEW > NOT TESTED > PASS
```

A single failing requirement makes the overall result `FAIL`. A single review item makes it `NEEDS REVIEW` when there is no `FAIL`. A single untested requirement makes it `NOT TESTED` when all tested requirements passed and nothing needs review.

## Completion

`veriqo verify completion <task-id>` is read-only. It returns `COMPLETE` only when:

- The latest completed run belongs to the task.
- Every approved requirement received `PASS`.
- Every criterion has direct passing evidence from a supported method.
- No blocking ambiguity, missing information, or manual-review item remains.
- Evidence files, sizes, and hashes match the evidence index.
- The requirement snapshot, plan, run records, verdicts, and hashes are consistent.
- The workspace was complete and unchanged before, after, and since the run.

Other results are `INCOMPLETE`, `NEEDS REVIEW`, or `NOT TESTED`. The command exits `0` only for `COMPLETE`.

Workspace scanning limits:

- `maxFiles: 5000`
- `maxDepth: 12`
- `maxFileBytes: 2 MiB`
- `maxTotalBytes: 64 MiB`

Workspace scans exclude `.agent-qa`, `.git`, dependencies, build outputs, caches, virtual environments, secret paths, `.env` files, credential files, and symlinks. A scan that exceeds a limit is incomplete and cannot support `COMPLETE`.

## Authoring and coverage

`verify propose` targets only manual-review criteria without blocking scope items. It proposes project tests from the catalog, safe browser recipes, or safe file-inspection checks. Proposals are untrusted drafts saved as `pending`. Only `verify proposal accept` changes `plan.json`. Pending, rejected, and stale proposals never run and never affect verdicts or completion.

`verify coverage <run-id>` reports executable, accepted-proposal, pending-proposal, rejected-proposal, manual-review, and no-safe-proposal criteria with a reason for each gap. See the [AI authoring workflow](workflows/ai-authoring.md).

## Shared limits

- Veriqo does not write application code or test files.
- Project tests, browsers, and managed servers run local code with your user permissions. This is not a sandbox.
- Permission is per check and per run. It is never reused.
- Output, page text, errors, screenshots, logs, and context have size limits and are truncated.
- Redaction is pattern-based and cannot catch every secret or transformed value.
- Hash checks detect accidental changes and simple local tampering. They are not signatures against an attacker who can rewrite all local files.
- Verification proves only the mapped criteria. Untested behavior is not covered.
