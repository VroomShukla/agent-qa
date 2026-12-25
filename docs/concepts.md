# Core concepts

Veriqo connects a developer request to independent verification records. It does not mark code as correct on its own. It records the request, the approved requirements, the checks, the evidence, and the result.

## The workflow

1. **Task**: The original request and later follow-up instructions from a coding session.
2. **Requirements**: Testable requirements and acceptance criteria extracted from the task, reviewed and approved by a person.
3. **Plan**: A frozen snapshot of the approved requirements plus a check for each acceptance criterion.
4. **Run**: One execution of a plan. It writes evidence, verdicts, and reports.
5. **Completion**: A read-only check of the latest completed run, evidence integrity, and workspace freshness.
6. **Re-verification**: A new plan made from an older valid plan after code changes.
7. **Authoring**: AI-drafted check proposals that a person must review and accept.

## Terms

| Term | Meaning |
| --- | --- |
| Task | A local record of the original developer prompt and follow-up prompts for one session. |
| Requirement set | A versioned JSON file with requirements, sources, criteria, ambiguities, and conflicts. |
| Approval | A separate record with a SHA-256 hash of the exact approved requirement file. |
| Verification plan | JSON that maps each approved acceptance criterion to a method and one or more checks. |
| Verification run | One folder for a planned execution, with a snapshot, plan, verdicts, evidence, and reports. |
| Evidence | A JSON record or binary screenshot that supports a check result. |
| Evidence index | A list of evidence files with sizes and SHA-256 hashes. |
| Verdict | `PASS`, `FAIL`, `NEEDS REVIEW`, or `NOT TESTED` for one requirement. |
| Completion result | `COMPLETE`, `INCOMPLETE`, `NEEDS REVIEW`, or `NOT TESTED` for a task. |
| Proposal | An untrusted drafted check for a manual-review criterion. It does not run until accepted. |
| Coverage | A report of executable criteria, proposals, manual-review items, and gaps. |

## Task capture

Prompt capture is disabled by default. You can enable it with `veriqo tasks enable`, `veriqo setup --enable-prompt-capture`, or an integration install after capture is already enabled.

- The first prompt in a session becomes the original request. The original request is never overwritten.
- Later prompts in the same session become follow-up instructions.
- Repeated hook events are deduplicated when the payload has an event, prompt, or turn ID. Gemini CLI and Antigravity have no prompt ID. Veriqo suppresses an identical consecutive prompt while the task is not session-ended.
- Task status is `active`, `waiting`, or `session-ended`. A turn end does not mark the work complete.
- Automatic hook capture stores only user prompts. It does not store assistant responses or full transcripts.
- Manual capture with `veriqo tasks add` works for any agent. It stores the same local task format.

Tasks are saved in `.agent-qa/tasks/`. Task events are saved in `.agent-qa/events/`. See [Integrations](integrations.md) for hook events and trust steps.

## Requirements and approval

Each extraction creates a draft version such as `.agent-qa/requirements/<task-id>.v1.json`. A new extraction creates `v2`, `v3`, and so on. Earlier versions are never overwritten.

A requirement includes:

- `id` and `description`.
- `source` with the prompt ID, follow-up index, and a quote.
- `classification`: `explicit` or `inferred`. Inferred requirements need at least one assumption.
- `acceptanceCriteria`: a non-empty list of checks.
- `verificationApproach` and `priority`.
- Optional ambiguity and missing-information notes with an impact of `blocking` or `non-blocking`.

A `blocking` scope item can change required behavior, data, flow, destination, validation, or whether the feature is fulfilled. Veriqo does not let the planner resolve a blocking item with an assumption. The planner keeps the affected criteria in manual review, and the requirement cannot get `PASS`. Non-blocking details, such as an optional style choice, are recorded separately and do not block other passing criteria.

Approval validates the set first. It writes the file with `status: "approved"` and creates `<task-id>.v<version>.approval.json` with the exact file hash. A plan or run refuses an unapproved set, a changed approved set, or an older approval without a valid record.

## Verification methods

| Method | What it checks | Who or what runs it |
| --- | --- | --- |
| `file-inspection` | Explicit static facts about project files, such as a file exists or contains exact text. | Veriqo, read-only. |
| `manual-review` | Criteria that need a person or another method. It never gives `PASS`. | A person reviews the evidence and criteria. |
| `project-tests` | Explicitly mapped project test files or safe test-named package scripts. | The mapped test command after permission. |
| `browser` | Explicit JSON recipes against a local web app with Playwright and Chromium. | Browser checks after permission. |

The planner is deterministic. It assigns file inspection only to criteria written like these:

```text
The file `README.md` exists.
The file `package.json` contains "veriqo-demo-login-app".
```

Other criteria start as manual review. A criterion with a blocking scope item starts in manual review and cannot get `PASS`. You can map a project test or browser recipe to a criterion, or accept an authored proposal, but mapping does not resolve a material scope question.

## Verdicts

Each requirement gets one verdict:

- `PASS`: direct evidence satisfies every criterion and no material scope question is unresolved.
- `FAIL`: direct evidence contradicts a criterion.
- `NEEDS REVIEW`: evidence is missing, unclear, manual, timed out, or a material scope question remains.
- `NOT TESTED`: a check was blocked or skipped, such as denied permission or a missing tool.

The overall run result uses this order:

```text
FAIL > NEEDS REVIEW > NOT TESTED > PASS
```

Every verdict references at least one evidence item. A screenshot or a zero exit code alone does not prove a requirement passed. See [Verification reference](verification.md) for the exact rules.

## Completion

`veriqo verify completion <task-id>` is read-only. It checks the latest completed run for the task. Current workspace state is compared with the workspace state recorded during that run. The result is:

- `COMPLETE`: every approved requirement passed, every criterion has direct passing evidence, no material ambiguity or manual review remains, all evidence and integrity hashes are valid, and the workspace fingerprint is complete and unchanged.
- `INCOMPLETE`: the latest completed run has a failing requirement.
- `NEEDS REVIEW`: the latest run needs review, or records, evidence, requirements, plans, snapshots, verdicts, or workspace freshness are missing, invalid, or changed.
- `NOT TESTED`: no completed run exists, or the latest run did not test every requirement.

The command exits `0` only for `COMPLETE`.

## Re-verification

`veriqo verify plan <task-id> --from <run-id>` creates a new run that reuses compatible mappings from an older valid run. The source run must use the latest approved requirement set.

The new plan shows:

- Added, modified, and removed project files.
- Preserved and dropped mappings.
- Why each mapping was kept or dropped.

The command never reuses evidence, verdicts, reports, completion results, or permissions. Each new test, browser check, and managed server needs fresh permission.

## Authoring and coverage

Verification authoring uses a separate `verificationAuthoring` configuration. It can propose checks only for criteria in `manual-review` that have no blocking scope item. A proposal can be a project test from the discovered catalog, a valid browser recipe, or a safe file-inspection check.

Proposals are saved as `pending` in `.agent-qa/verification-runs/<run-id>/proposals.json`. Only an explicit human acceptance adds a check to `plan.json`. Pending, rejected, and stale proposals never run. Acceptance does not grant permission or create evidence.

`veriqo verify coverage <run-id>` reports every accepted, pending, rejected, manual, and missing check.

## Local files

Veriqo stores state inside the project:

```text
.agent-qa/config.json
.agent-qa/.gitignore
.agent-qa/tasks/<task-id>.json
.agent-qa/events/<event-file>.json
.agent-qa/requirements/<task-id>.v<version>.json
.agent-qa/requirements/<task-id>.v<version>.approval.json
.agent-qa/verification-runs/<run-id>/run.json
.agent-qa/verification-runs/<run-id>/requirements.snapshot.json
.agent-qa/verification-runs/<run-id>/plan.json
.agent-qa/verification-runs/<run-id>/verdicts.json
.agent-qa/verification-runs/<run-id>/context.json
.agent-qa/verification-runs/<run-id>/proposals.json
.agent-qa/evidence/<run-id>/index.json
.agent-qa/evidence/<run-id>/ev-0001.json
.agent-qa/evidence/<run-id>/<screenshots>
.agent-qa/reports/<run-id>.json
.agent-qa/reports/<run-id>.md
```

Some files exist only after the related step runs. `.agent-qa/.gitignore` ignores all local state except itself. Veriqo does not edit your root `.gitignore` and does not manage `.env` files.
