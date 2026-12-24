# Completion and re-verification workflow

A completed verification run reports what the checks found when they ran. Completion adds a separate question: does the current project still match the verified workspace, and can the evidence be trusted now?

## 1. Check completion

Run:

```sh
veriqo verify completion <task-id>
veriqo verify completion <task-id> --json
```

This command is read-only. It does not run tests, browsers, servers, or project commands. It inspects:

- The latest completed verification run for the task.
- The latest approved requirement set and the run's requirement snapshot.
- Run, plan, snapshot, verdicts, evidence index, evidence payloads, and screenshot hashes.
- Requirement verdicts, criterion outcomes, unresolved material scope items, and manual-review items.
- Workspace fingerprints before and after verification and the current workspace fingerprint.
- Optional Git change context captured when verification started.

## 2. Read the result

| Result | Meaning |
| --- | --- |
| `COMPLETE` | Every approved requirement passed, every criterion has direct passing evidence, no blocking scope question or manual review remains, all evidence and integrity hashes are valid, and the workspace is complete and unchanged. |
| `INCOMPLETE` | The latest completed run has a failing requirement. |
| `NEEDS REVIEW` | The latest completed run needs review, or completion cannot be confirmed because records, evidence, requirements, plans, snapshots, verdicts, or workspace state are invalid, missing, changed, or incomplete. |
| `NOT TESTED` | There is no completed run for the task, or the latest run did not test every requirement. |

The command exits `0` only for `COMPLETE` and `1` for the other results. Text output explains each non-`COMPLETE` result in a `Reasons` section. JSON output includes the result, explanation, reasons, latest run, evidence integrity, workspace freshness, and trace data.

Only the latest completed run counts. An older passing run never overrides a newer failing or incomplete run.

## 3. Understand workspace freshness

At the start of a run, Veriqo captures a workspace fingerprint. It captures another after all checks and server cleanup. The fingerprint is a deterministic SHA-256 value over included relative paths, sizes, and file hashes.

The state also stores metadata-only file inventory: paths, sizes, and hashes. It never stores source file contents in this inventory.

The scan excludes:

- `.agent-qa` and `.git`.
- Dependencies and build outputs such as `node_modules`, `vendor`, `dist`, `build`, `out`, and target folders.
- Caches and virtual environments.
- Secret paths, `.env` files, credential files, private keys, and symlinks.

Limits are `maxFiles: 5000`, `maxDepth: 12`, `maxFileBytes: 2 MiB`, and `maxTotalBytes: 64 MiB`. A scan that reaches a limit is incomplete and cannot support `COMPLETE`.

If you edit a project file after verification, the fingerprint changes and completion returns `NEEDS REVIEW`. Excluded files, secret paths, symlinks, dependencies, build outputs, and caches can change without changing the fingerprint.

## 4. Read Git change context

If the project is in a Git work tree, each run records the commit, branch, and paths for changed, added, deleted, renamed, and untracked files.

- Only statuses and paths are stored. Veriqo does not store diff contents.
- `.agent-qa` and sensitive paths are omitted.
- Large change sets can be truncated.
- If Git is missing or the folder is not a Git repository, the context says it is unavailable. This does not fail a verification run.

## 5. Create a fresh plan after a change

After you change the project, create a new plan from the earlier valid run:

```sh
veriqo verify plan <task-id> --from <run-id>
```

The source run must:

- Belong to the same task.
- Use the latest approved requirement set, with the same version and content hash.
- Have a valid plan, requirement snapshot, and task.
- Not have an invalid plan, invalid browser recipe, or tampered completed plan.

If validation fails, no new run is created. Approve a new requirement set and create a normal plan when the requirements changed.

The new run gets a new ID. It can reuse:

- File-inspection checks and manual-review assignments.
- Project-test mappings after fresh discovery. Tests match by test identity and command, not by old catalog IDs.
- Browser recipes, check timeouts, base URL, browser timeout, server mode, and readiness timeout.
- Project-test timeouts and additional environment variable names. Values are never stored or reused.

The old run is not changed.

## 6. Review changes and reused mappings

`verify plan --from` records file-level changes since the source run. It reports added, modified, and removed files. Each list shows up to 100 paths, while counts include all detected paths.

The plan also records:

- Source run ID and source plan hash.
- Preserved mappings with a reason.
- Dropped mappings with a reason and fallback method when all tests for a criterion are dropped.

A project-test mapping is dropped when no newly discovered test matches its identity and command, or when the match is ambiguous. If all tests for a criterion are dropped, the criterion falls back to the normal planner method: file inspection or manual review.

Older runs without a file inventory report file-level changes as `unavailable`. Their valid plans can still be reused.

Review the new plan:

```sh
veriqo verify show <new-run-id>
```

Change information is advisory. Veriqo does not skip checks or reuse old evidence.

## 7. Run with fresh permission and evidence

Run the new plan:

```sh
veriqo verify run <new-run-id>
```

Every project test, browser check, and managed server needs fresh permission. Permissions are never stored in plans or run records. Every check creates fresh evidence, verdicts, and reports.

Then check completion again:

```sh
veriqo verify completion <task-id>
```

## 8. Limits

- Completion checks recorded evidence. It cannot prove behavior that was never tested.
- Fingerprints and hashes detect accidental or simple tampering with local records. They are not digital signatures against an attacker who can rewrite every Veriqo file.
- Workspace fingerprints cover only included files within the limits.
- Older completed runs without a workspace fingerprint and context hash stay readable in `verify show`, but they never get `COMPLETE`. Create a new plan and run.
- Only the latest completed run is assessed.
