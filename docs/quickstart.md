# Quickstart

This guide takes you from an empty setup to a first verification result. It uses a local project that has a `README.md` file.

## Requirements

- Node.js 24 or newer. CI tests Node.js 24 and Node.js 26 on GitHub-hosted Ubuntu, Windows, and macOS runners.
- npm.
- Optional: Git for change context.
- One AI provider for requirement extraction:
  - Local Ollama at `http://localhost:11434`.
  - Google Gemini with `GEMINI_API_KEY` in your environment.
- Optional: Playwright and Chromium for browser checks.
- Optional: a supported coding agent. You can use manual prompt capture without one.

## 1. Install Veriqo

**Release status:** `veriqo@0.1.0` is not yet published on npm. The install and `npx` commands below apply after the first npm release. Until then, run from a source checkout with `npm run veriqo -- --help` (see [Contributing](../CONTRIBUTING.md#development-setup)).

After the npm release, install the package globally, then continue with `veriqo` commands:

```sh
npm install --global veriqo
veriqo --version
```

Or use `npx veriqo` without a global install. Continue to use `npx veriqo` for every command in this guide:

```sh
npx veriqo init
```

The steps below use `veriqo`. If you did not install globally, replace `veriqo` with `npx veriqo` in each command. For example, run `npx veriqo setup --agent "Claude Code" --enable-prompt-capture` in step 2.

From a local source checkout, run:

```sh
npm run veriqo -- --help
```

## 2. Set up the project

Use one step to initialize the project, save an agent, install its hooks, and enable local prompt capture:

```sh
veriqo setup --agent "Claude Code" --enable-prompt-capture
```

Prompt capture stays off unless you pass `--enable-prompt-capture`. To use a custom agent with no hooks, run:

```sh
veriqo setup --agent "My Custom Agent"
```

You can also use interactive setup:

```sh
veriqo init
```

Setup creates `.agent-qa/config.json` and these folders under `.agent-qa/`:

```text
tasks/
requirements/
verification-runs/
evidence/
reports/
```

It also creates `.agent-qa/.gitignore`. Keep that file under version control. Leave all other local state untracked.

## 3. Add a task

With a supported agent, trust the project hooks in the agent, start the agent from the project root, and send a prompt. Then check for the task:

```sh
veriqo tasks status
veriqo tasks list
```

Without an agent, add the prompt manually:

```sh
veriqo tasks add --agent "My Custom Agent" --session demo-session "Build a login page with an email field and a password field."
```

Copy the task ID from the command output. In the commands below, `<task-id>` is that ID. Use `veriqo tasks show <task-id>` to see the saved prompt and any follow-ups. Tasks are stored only in `.agent-qa/tasks/` on your machine.

## 4. Configure requirement extraction

For local Ollama, start Ollama, pull a model, and configure Veriqo:

```sh
ollama pull qwen2.5-coder:7b
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
```

For Google Gemini, set the key in your environment and configure the provider:

```sh
export GEMINI_API_KEY="your-api-key"
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
```

In PowerShell:

```powershell
$env:GEMINI_API_KEY = "your-api-key"
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
```

Do not put API keys in `.agent-qa/config.json`, source files, or command options. Veriqo reads `GEMINI_API_KEY` from the process environment. With Gemini, task prompts and follow-up instructions go to Google when you generate requirements. See [Security and privacy](security-and-privacy.md).

## 5. Generate and approve requirements

Run:

```sh
veriqo requirements generate <task-id>
```

Review `.agent-qa/requirements/<task-id>.v1.json`. Edit it if the wording or acceptance criteria are wrong. Then run:

```sh
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
veriqo requirements status <task-id>
```

A generated set is always a draft. Approval is a separate human step. Any edit after approval, including a whitespace change, breaks the approval hash. Approve the set again before you verify it.

## 6. Plan and run verification

Create a plan:

```sh
veriqo verify plan <task-id>
```

Copy the run ID from the command output. In the commands below, `<run-id>` is that ID. Review the plan file named in the output:

```text
.agent-qa/verification-runs/<run-id>/plan.json
```

Run the plan:

```sh
veriqo verify run <run-id>
```

Show the result and reports:

```sh
veriqo verify show <run-id>
```

Open the JSON and Markdown reports in `.agent-qa/reports/`. The command prints their paths.

Plain file facts can get `PASS`. A manual-review check gives `NEEDS REVIEW`. Project tests and browser recipes need explicit mapping and permission.

## 7. Check completion

Run:

```sh
veriqo verify completion <task-id>
```

The result is `COMPLETE` only when every approved requirement passed, all evidence is valid, and the workspace is unchanged since the run. The command exits `0` only for `COMPLETE`.

## Next steps

- Follow the [end-to-end workflow](workflows/end-to-end.md) with the demo app.
- Learn how to [map project tests](workflows/project-tests.md).
- Set up [browser checks](workflows/browser-verification.md).
- Refresh stale results with [completion and re-verification](workflows/completion-and-reverification.md).
- Run `veriqo doctor` or read [Troubleshooting](troubleshooting.md) when a step fails.
