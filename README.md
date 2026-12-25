# Veriqo

Veriqo is an independent QA and verification system for AI coding agents. It captures developer requests, turns them into reviewed requirements, plans checks, records evidence, and reports whether a task is complete.

Veriqo runs locally from the command line. It has no runtime dependencies and does not require an account.

## Requirements

- Node.js 24 or newer
- npm
- Optional: Git for change context
- Optional: Ollama or Google Gemini for requirement extraction and check authoring
- Optional: Playwright and Chromium for browser checks

Veriqo is tested in CI with Node.js 24 and Node.js 26 on GitHub-hosted Ubuntu, Windows, and macOS runners. Each CI run records `process.platform` and `process.arch`. Alpine Linux with musl libc and architectures not used by these runners are not tested. See [Contributing](CONTRIBUTING.md) for the support policy and known platform limits.

## Install

**Release status:** `veriqo@0.1.0` is not yet published on npm. The install commands below apply after the first npm release. Until then, run from a source checkout with `npm run veriqo -- --help` (see [Contributing](CONTRIBUTING.md#development-setup)).

After the npm release, install the package globally, then run `veriqo` commands:

```sh
npm install --global veriqo
veriqo --version
```

Or use `npx veriqo` without a global install. Continue to use `npx veriqo` for every command:

```sh
npx veriqo init
```

## Quick start

The commands below use `veriqo` after a global install. If you did not install globally, replace `veriqo` with `npx veriqo` in each command. For example, run `npx veriqo setup --agent "Claude Code" --enable-prompt-capture` instead of `veriqo setup --agent "Claude Code" --enable-prompt-capture`.

Initialize the project, install an agent integration, and turn on local prompt capture:

```sh
veriqo setup --agent "Claude Code" --enable-prompt-capture
```

Prompt capture is off by default. Trust the project hooks in your coding agent, start the agent from the project root, and send a request. Then check for the task:

```sh
veriqo tasks status
veriqo tasks list
```

You can skip hooks and capture prompts manually with any agent:

```sh
veriqo setup --agent "My Custom Agent"
veriqo tasks add --agent "My Custom Agent" --session demo "Build a login page with email and password fields."
```

Configure a provider for requirement extraction:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
veriqo requirements generate <task-id>
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
```

Review `.agent-qa/requirements/<task-id>.v1.json` before approval. The generated set is always a draft. Approval is a separate human step.

Plan, run, and check completion:

```sh
veriqo verify plan <task-id>
veriqo verify show <run-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

See the [quickstart](docs/quickstart.md) for a complete first run.

## What Veriqo does

- Captures original prompts and follow-up instructions from supported coding agents, or manually with `veriqo tasks add`.
- Extracts explicit and inferred requirements with source quotes, criteria, assumptions, and scope notes.
- Requires human validation and approval with content hashes before verification.
- Plans checks with file inspection, manual review, explicit project tests, and browser recipes.
- Requires permission for every project test, browser check, and managed server command.
- Records evidence, screenshots, verdicts, JSON reports, and Markdown reports under `.agent-qa/`.
- Checks completion against verdicts, evidence hashes, and workspace freshness.
- Drafts reviewable verification proposals with AI, and accepts them only after human review.

Veriqo does not edit your application code, generate test files, or mark work complete on its own. A manual-review item never gets `PASS`.

## Supported agents

| Agent | Integration ID | Prompt capture |
| --- | --- | --- |
| Claude Code | `claude-code` | Hooks after project settings load |
| OpenAI Codex | `openai-codex` | Hooks after project trust |
| Cursor | `cursor` | Hooks after workspace trust |
| Gemini CLI | `gemini-cli` | Hooks after the first-run warning |
| Google Antigravity | `google-antigravity` | Hooks after workspace trust |
| Any other agent | Manual | `veriqo tasks add` |

Trust steps, hook paths, and removal details are in [Agent integrations](docs/integrations.md).

## Privacy and local state

Veriqo stores prompts, requirements, runs, evidence, and reports locally in `.agent-qa/`. Setup writes `.agent-qa/.gitignore` to keep that state untracked. Keep `.agent-qa/.gitignore` in version control. Veriqo does not edit your root `.gitignore` and does not manage `.env` files.

- API keys come from `GEMINI_API_KEY` in the process environment and are never stored in project files.
- Gemini sends task prompts when you generate requirements. Authoring asks for `--allow-cloud` before sending reviewed context.
- Hooks store only user prompt fields, not assistant responses or full transcripts.
- Project tests and browsers run local code only after explicit per-check permission. They are not security sandboxes.
- Safe storage rejects links and paths outside the project, with documented platform limits.

Read [Security and privacy](docs/security-and-privacy.md) for data flow, safe-storage limits, and evidence content.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Documentation index](docs/index.md) | Full map of guides and workflows |
| [Quickstart](docs/quickstart.md) | Install, set up, and verify a first task |
| [Core concepts](docs/concepts.md) | Tasks, requirements, plans, runs, verdicts, completion, and local files |
| [End-to-end workflow](docs/workflows/end-to-end.md) | Verify the demo app from prompt to completion |
| [Manual agent workflow](docs/workflows/manual-agent.md) | Use Veriqo with custom agents and no hooks |
| [Project tests](docs/workflows/project-tests.md) | Discover, map, permit, and run project tests |
| [Browser verification](docs/workflows/browser-verification.md) | Recipes, Playwright, existing or managed server mode |
| [Completion and re-verification](docs/workflows/completion-and-reverification.md) | Freshness checks and mapping reuse |
| [AI verification authoring](docs/workflows/ai-authoring.md) | Context preview, proposals, review, and coverage |
| [Verification reference](docs/verification.md) | Methods, rules, evidence, and limits |
| [Agent integrations](docs/integrations.md) | Supported agents, hooks, trust, install, and remove |
| [CLI reference](docs/cli-reference.md) | Commands, options, JSON shapes, exit codes, and error codes |
| [Configuration](docs/configuration.md) | `.agent-qa/config.json`, providers, and local state |
| [Security and privacy](docs/security-and-privacy.md) | Data locations, provider flow, safe storage, and limits |
| [Troubleshooting](docs/troubleshooting.md) | Diagnosis and fixes for common problems |
| [Upgrading](docs/upgrading.md) | Update packages and refresh generated hooks |
| [Examples](examples/README.md) | Example index and the runnable demo login app |
| [Demo login app](examples/demo-login-app/README.md) | Runnable Node-only example app |
| [Contributing](CONTRIBUTING.md) | Development setup, tests, and conventions |
| [Changelog](CHANGELOG.md) | Release and feature history |

## Example app

The [demo login app](examples/demo-login-app/README.md) uses only Node built-in modules. Run it and its tests:

```sh
npm start --prefix examples/demo-login-app
npm test --prefix examples/demo-login-app
```

It includes Node tests and browser recipes for the [end-to-end workflow](docs/workflows/end-to-end.md).

## Development

Run from a source checkout:

```sh
npm ci
npm run build
npm test
npm run veriqo -- --help
```

`npm test` runs every classified test group. Run each group separately when needed:

```sh
npm run test:offline
npm run test:package
npm run test:browser
npm run test:real-agents
```

The build checks JavaScript syntax. The offline suite uses Node's built-in test runner and local mocks. It needs no internet access, Gemini API calls, real coding agents, or Playwright. Optional browser tests skip by default when Playwright or Chromium is unavailable; CI runs them in required mode. Optional real-agent tests need explicit selected agents and stay out of the default required suite. Package validation checks archive contents and installs the package in a clean temporary prefix. See [Contributing](CONTRIBUTING.md) for test groups, CI checks, and platform limits.

## Support, security, and contributing

- [Support](SUPPORT.md) lists documentation, troubleshooting, issue templates, and support scope.
- [Security policy](SECURITY.md) explains private vulnerability reporting and supported versions. Do not open a public issue for vulnerabilities.
- [Code of conduct](CODE_OF_CONDUCT.md) describes community expectations.
- [Contributing](CONTRIBUTING.md) covers development setup, tests, and pull request expectations.
- [Releasing](RELEASING.md) documents versioning, tags, GitHub Releases, and npm publication steps.

## License

MIT. See [LICENSE](LICENSE).
