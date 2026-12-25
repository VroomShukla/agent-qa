# Upgrading

Veriqo keeps its local storage paths, task format, requirement format, plan format, run layout, and reports stable within schema version 1. Upgrading replaces the package and, when needed, refreshes generated agent hooks.

**Release status:** `veriqo@0.1.0` is not yet published on npm. The update commands below apply after the first npm release. Until then, update from a source checkout (`git pull`, `npm ci`) or install a local package archive. See [Contributing](../CONTRIBUTING.md#development-setup).

## 1. Update the package

Global install:

```sh
npm install --global veriqo
veriqo --version
```

Or use the current version without a global install. Continue to use `npx veriqo` for every command:

```sh
npx veriqo --version
```

The steps below use `veriqo`. If you did not install globally, replace `veriqo` with `npx veriqo` in each command.

## 2. Run the doctors

From each initialized project:

```sh
veriqo doctor
veriqo integrations doctor
```

`doctor` is read-only. It checks runtime, configuration, storage safety, provider settings, integration health, Git, and Playwright. It exits `1` when an error-level check remains.

## 3. Refresh generated hooks

Generated hook scripts are self-contained and do not update when the npm package updates. Check their state:

```sh
veriqo integrations status
veriqo integrations status --json
```

Current hooks use runtime version `4`. If status shows `outdated`, or if the doctor reports a hook runtime error or failed self-test, refresh the hooks:

```sh
veriqo integrations install
```

To select an agent and refresh in one command:

```sh
veriqo setup --agent "Claude Code"
```

The install and setup commands replace only the Veriqo hook script and handlers with the bundled runtime. They preserve:

- Existing configuration fields and notes.
- Custom hooks and unrelated settings in agent hook files.
- Tasks and events in `.agent-qa/tasks/` and `.agent-qa/events/`.
- Requirement sets and approval records.
- Verification plans, runs, evidence, and reports.
- Provider settings and development server command.

After refreshing, review any trust or activation notes in the output. Trusted agents can still require you to approve a changed project hook.

## 4. Check old state

- Existing tasks, requirement sets, and runs remain readable.
- Existing run plans and evidence are not rewritten.
- Older completed runs without a workspace fingerprint, context hash, or complete evidence never get `COMPLETE`. Create a new plan and run when you need completion.
- Approval records still require an unchanged requirement file hash. Editing a requirement set after upgrade invalidates approval until you approve it again.
- Configuration schema version must be `1`. The doctor reports `Unsupported configuration schema version` for others.

## 5. Refresh providers and optional tools

Provider settings stay in `.agent-qa/config.json`. Check them:

```sh
veriqo requirements configure
veriqo verify author configure
```

API keys are not stored. Set `GEMINI_API_KEY` again in the new environment if you use Gemini. Veriqo never reads `.env` files.

Browser checks need Playwright and Chromium installed in the project. Check availability:

```sh
veriqo doctor --json
```

Install if needed:

```sh
npm install --save-dev playwright
npx playwright install chromium
```

## Compatibility notes

- The package name and command are `veriqo`.
- The package executable path and some internal hook filenames keep the legacy `agent-qa` name for compatibility.
- Project state remains in `.agent-qa/`. Existing `.agent-qa/.gitignore` files continue to protect local state.
- Integration settings paths and hook event names are stable. Hook runtime version changes are refreshed with `veriqo integrations install`.
- CLI command names, JSON success shapes, error codes, and exit codes follow the [CLI reference](cli-reference.md).

## Verify after upgrade

Run the read-only checks, then a fresh verification in a disposable copy or a real project:

```sh
veriqo doctor
veriqo verify plan <task-id> --from <run-id>
veriqo verify show <new-run-id>
veriqo verify run <new-run-id>
veriqo verify completion <task-id>
```

`verify plan --from` reuses compatible mappings but never evidence or permissions. Review the new plan before running it.

## Development checkouts

Veriqo requires Node.js 24 or newer. CI tests Node.js 24 and Node.js 26 on GitHub-hosted Ubuntu, Windows, and macOS runners. From a Git checkout, update and verify with:

```sh
npm ci
npm run build
npm test
```

Run `npm run test:offline` for the required offline suite. The project has no runtime or development dependencies. See [Contributing](../CONTRIBUTING.md) for test groups, CI checks, and platform limits, and see the [changelog](../CHANGELOG.md).
