# Agent QA

Agent QA is an independent QA system for AI coding agents. This repository is the lightweight starting point for its npm-installable command line interface.

## Requirements

- Node.js 20 or newer
- npm

## Run locally

```sh
npm install
npm start -- --help
npm start -- --version
```

After installing Agent QA globally or as a dependency, run the CLI from the target project's folder:

```sh
npm exec -- agent-qa init
```

The initializer detects the project name, package setup, coding agent markers, and common development scripts. In an interactive terminal, use the arrow keys and Enter to choose an agent and server command. Detected choices start selected; choose “Other” to enter a custom value. The wizard saves selections in `.agent-qa/config.json` and creates `tasks/`, `requirements/`, `verification-runs/`, `evidence/`, and `reports/`. Running `init` again keeps the saved configuration and restores any missing folders.

The CLI can also be invoked through the npm script:

```sh
npm run agent-qa -- --help
```

## Development

```sh
npm run build
npm test
```

The project uses native JavaScript modules and Node's built-in test runner, so there are no third-party dependencies. The build script checks JavaScript syntax; the CLI runs directly from source.

## Project layout

- `bin/` contains the executable npm exposes as `agent-qa`.
- `src/` contains the CLI implementation. Future initialization and verification modules can be added here as separate modules.
- `test/` contains the built-in Node test suite.

## Available commands

- `agent-qa --help` prints command usage.
- `agent-qa --version` prints the package version.
- `agent-qa init` initializes the current project.
- `agent-qa integrations list` lists supported coding agent integrations.
- `agent-qa integrations status [agent]` checks the status recorded for the selected agent.
- `agent-qa integrations install [agent]` installs the integration for the selected agent.
- `agent-qa integrations remove [agent]` removes the integration for the selected agent.

## Integrations

Agent QA has one adapter for each supported coding agent: Claude Code, OpenAI Codex, Cursor, Gemini CLI, and Google Antigravity. `agent-qa init` saves the selected coding agent in `.agent-qa/config.json`. The CLI uses that saved agent when `[agent]` is omitted. Custom or unknown agents are accepted; the CLI reports that no dedicated integration exists.

### Claude Code

`agent-qa integrations install` adds project-level `Stop` and `SessionEnd` hooks to `.claude/settings.json` and installs `.claude/hooks/agent-qa-claude-code.mjs`. Existing settings and hooks are preserved. The hook writes minimal events to `.agent-qa/events/`. A `Stop` event is recorded as `agent.turn-end`; it does not mean an entire development task is finished. The hook does not store prompts or transcripts.

Run `agent-qa integrations status` to check the installation. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### OpenAI Codex

`agent-qa integrations install` adds project-level `Stop` and `SessionEnd` hooks to `.codex/hooks.json` and installs `.codex/hooks/agent-qa-codex.mjs`. Existing hooks and settings are preserved. The hook writes minimal events to `.agent-qa/events/`. A `Stop` event is recorded as `agent.turn-end`; it does not mean an entire development task is finished. The hook does not store prompts or transcripts.

This integration is automatic after trust. Codex loads project hooks only when the project is trusted. Open `/hooks` in Codex and trust the Agent QA hooks. Codex must run from the project root so the relative hook command is found.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Cursor

`agent-qa integrations install` adds project-level `stop` and `sessionEnd` hooks to `.cursor/hooks.json` and installs `.cursor/hooks/agent-qa-cursor.mjs`. Existing hooks and settings are preserved. The hook writes minimal events to `.agent-qa/events/`. A `stop` event is recorded as `agent.turn-end`; it does not mean an entire development task is finished. The hook does not store prompts or transcripts.

This integration is automatic after workspace trust. Cursor runs project hooks only in a trusted workspace.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Gemini CLI

`agent-qa integrations install` adds project-level `AfterAgent` and `SessionEnd` hooks to `.gemini/settings.json` and installs `.gemini/hooks/agent-qa-gemini-cli.mjs`. Existing settings and hooks are preserved. The hook writes minimal events to `.agent-qa/events/`. An `AfterAgent` event is recorded as `agent.turn-end`; it does not mean an entire development task is finished. The hook does not store prompts or transcripts. It writes only JSON to stdout.

This integration is automatic after the first-run hook warning. Gemini CLI warns when it sees a new project hook and records its trust after review.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Google Antigravity

`agent-qa integrations install` adds a workspace-level `Stop` hook under the `agent-qa` key in `.agents/hooks.json` and installs `.agents/hooks/agent-qa-antigravity.mjs`. Existing hooks are preserved. The hook writes minimal events to `.agent-qa/events/`. A `Stop` event is recorded as `agent.turn-end`; it does not mean an entire development task is finished. The hook does not store prompts or transcripts.

This integration is automatic after workspace trust. Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project. Antigravity has no session-end hook event, so only `Stop` is used.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hook and script.

The verification engine is not implemented yet.
