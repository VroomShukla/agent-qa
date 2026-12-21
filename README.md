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
- `src/` contains the CLI implementation, integrations, and local task storage.
- `test/` contains the built-in Node test suite.

## Available commands

- `agent-qa --help` prints command usage.
- `agent-qa --version` prints the package version.
- `agent-qa init` initializes the current project.
- `agent-qa integrations list` lists supported coding agent integrations.
- `agent-qa integrations status [agent]` checks the status recorded for the selected agent.
- `agent-qa integrations install [agent]` installs the integration for the selected agent.
- `agent-qa integrations remove [agent]` removes the integration for the selected agent.
- `agent-qa tasks enable` enables original prompt capture.
- `agent-qa tasks disable` disables original prompt capture.
- `agent-qa tasks status` shows prompt capture status.
- `agent-qa tasks list` lists captured tasks.
- `agent-qa tasks show <id>` shows a captured task.
- `agent-qa tasks add [--session <id>] [--agent <name>] <prompt>` adds a prompt manually as a fallback.

## Original task capture

Agent QA can save the developer's original requests locally so later stages can check the result against the request. Prompt capture is disabled by default. Run `agent-qa tasks enable` to turn it on and `agent-qa tasks disable` to turn it off. Existing tasks are kept when capture is disabled. Existing `.agent-qa/config.json` files without the `promptCapture` field keep working and are treated as disabled.

### What is stored

Tasks are saved as readable JSON files in `.agent-qa/tasks/`. Each task has a unique ID, coding agent, project name and directory, session ID, status, timestamps, the original prompt, and any follow-up prompts. A prompt record stores the text, timestamp, and the prompt or turn ID when the agent provides one.

- The first prompt in a new session becomes the original request.
- Later prompts in the same session are follow-up instructions.
- The original request is never overwritten.
- A new session or conversation creates a new task.
- Repeated hook events are deduplicated.
- Existing `agent.turn-end` and `session.end` events are linked to the matching task with a `taskId` when possible.
- Task status is `active`, `waiting`, or `session-ended`. Agent QA does not mark a task complete when a turn ends.

Example task record:

```json
{
  "schemaVersion": 1,
  "id": "task-00000000-0000-0000-0000-000000000000",
  "project": {
    "name": "sample-app",
    "directory": "/path/to/sample-app"
  },
  "agent": "claude-code",
  "agentName": "Claude Code",
  "sessionId": "session-123",
  "status": "active",
  "source": "automatic",
  "createdAt": "2026-12-21T10:00:00.000Z",
  "updatedAt": "2026-12-21T10:00:00.000Z",
  "originalPrompt": {
    "id": "prompt-00000000-0000-0000-0000-000000000000",
    "text": "Build a login page",
    "timestamp": "2026-12-21T10:00:00.000Z",
    "promptId": "prompt-id-from-agent",
    "turnId": null,
    "dedupeKey": "prompt:session-123:prompt-id-from-agent"
  },
  "followUps": [],
  "dedupeKeys": ["prompt:session-123:prompt-id-from-agent"],
  "events": []
}
```

### Privacy

- Everything is stored locally in `.agent-qa/tasks/` and `.agent-qa/events/`.
- Agent QA does not send prompts to an external service.
- Agent QA does not store assistant responses or full transcripts.
- Hook scripts do not print prompt text to stdout or logs.
- `.agent-qa/tasks/` and `.agent-qa/events/` are in `.gitignore`, so private requests are not pushed by accident.
- Do not commit these folders.

### Task commands

```sh
agent-qa tasks enable
agent-qa tasks disable
agent-qa tasks status
agent-qa tasks list
agent-qa tasks show <id>
```

`tasks list` shows task IDs, coding agents, short prompt previews, and timestamps. `tasks show <id>` shows the complete original request and all follow-up instructions.

### Automatic capture by coding agent

| Coding agent | Prompt hook | Prompt or turn ID | Notes |
| --- | --- | --- | --- |
| Claude Code | `UserPromptSubmit` | `prompt_id` | Captures `prompt`. |
| OpenAI Codex | `UserPromptSubmit` | `turn_id` | Captures `prompt`. Project hooks need trust. |
| Cursor | `beforeSubmitPrompt` | `generation_id` | Captures `prompt`. Workspace trust is required. |
| Gemini CLI | `BeforeAgent` | none | Captures `prompt`. Repeated events are deduplicated by session and last prompt while the task is active. |
| Google Antigravity | `PreInvocation` (`lastUserInput`) | none | Antigravity native hooks have no prompt-submit event. Capture runs before each model call and uses the documented `lastUserInput` field. Repeated calls in the same turn are deduplicated. |

Antigravity limitation: prompt capture happens when the model is invoked, not when the user presses send. If a prompt is submitted and no model call happens, Agent QA does not capture it automatically. Use the manual fallback:

```sh
agent-qa tasks add "Build the login page"
agent-qa tasks add --session my-session "Build the login page"
agent-qa tasks add --session my-session "Add password reset"
```

Omit the prompt argument to read the prompt from standard input. Use `--agent <name>` to choose a coding agent. Manual prompts are also stored locally in `.agent-qa/tasks/`.

### Testing prompt capture

1. Run `npm run build` and `npm test`.
2. In a test project, run `agent-qa init`, `agent-qa integrations install`, and `agent-qa tasks enable`.
3. Start the coding agent from the project root and submit a prompt. Trust project hooks when the agent asks.
4. Run `agent-qa tasks status` and `agent-qa tasks list` to see the task.
5. Run `agent-qa tasks show <id>` to see the original prompt and follow-ups.
6. Send another prompt in the same session. It appears as a follow-up.
7. Start a new session and send a prompt. A new task appears.
8. Run `agent-qa tasks disable` and send another prompt. No new prompt is saved.

## Integrations

Agent QA has one adapter for each supported coding agent: Claude Code, OpenAI Codex, Cursor, Gemini CLI, and Google Antigravity. `agent-qa init` saves the selected coding agent in `.agent-qa/config.json`. The CLI uses that saved agent when `[agent]` is omitted. Custom or unknown agents are accepted; the CLI reports that no dedicated integration exists.

### Claude Code

`agent-qa integrations install` adds project-level `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks to `.claude/settings.json` and installs `.claude/hooks/agent-qa-claude-code.mjs`. Existing settings and hooks are preserved. When prompt capture is enabled, `UserPromptSubmit` saves the prompt to a task. `Stop` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

Run `agent-qa integrations status` to check the installation. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### OpenAI Codex

`agent-qa integrations install` adds project-level `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks to `.codex/hooks.json` and installs `.codex/hooks/agent-qa-codex.mjs`. Existing hooks and settings are preserved. When prompt capture is enabled, `UserPromptSubmit` saves the prompt to a task. `Stop` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after trust. Codex loads project hooks only when the project is trusted. Open `/hooks` in Codex and trust the Agent QA hooks. Codex must run from the project root so the relative hook command is found.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Cursor

`agent-qa integrations install` adds project-level `beforeSubmitPrompt`, `stop`, and `sessionEnd` hooks to `.cursor/hooks.json` and installs `.cursor/hooks/agent-qa-cursor.mjs`. Existing hooks and settings are preserved. When prompt capture is enabled, `beforeSubmitPrompt` saves the prompt to a task. `stop` is recorded as `agent.turn-end` and `sessionEnd` as `session.end`; these events are linked to the matching task. A `stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after workspace trust. Cursor runs project hooks only in a trusted workspace.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Gemini CLI

`agent-qa integrations install` adds project-level `BeforeAgent`, `AfterAgent`, and `SessionEnd` hooks to `.gemini/settings.json` and installs `.gemini/hooks/agent-qa-gemini-cli.mjs`. Existing settings and hooks are preserved. When prompt capture is enabled, `BeforeAgent` saves the prompt to a task. `AfterAgent` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. An `AfterAgent` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts. They write only JSON to stdout.

This integration is automatic after the first-run hook warning. Gemini CLI warns when it sees a new project hook and records its trust after review.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Google Antigravity

`agent-qa integrations install` adds a workspace-level `PreInvocation` and `Stop` hook under the `agent-qa` key in `.agents/hooks.json` and installs `.agents/hooks/agent-qa-antigravity.mjs`. Existing hooks are preserved. Antigravity has no native prompt-submit event, so when prompt capture is enabled the `PreInvocation` hook saves the documented `lastUserInput` field to a task. `Stop` is recorded as `agent.turn-end` and links to the matching task. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after workspace trust. Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project. Antigravity has no session-end hook event, so only `PreInvocation` and `Stop` are used. If Antigravity does not capture a prompt automatically, use `agent-qa tasks add`.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hook and script.

The verification engine is not implemented yet.
