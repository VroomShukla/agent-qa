# Agent integrations

Veriqo can capture coding-agent prompts through project hooks. Integrations are optional. Manual capture with `veriqo tasks add` works for any agent. Hooks never block the agent, never change its output, and never capture assistant responses.

## Supported integrations

| Agent | ID | Aliases | Prompt source | Events | Prompt/turn ID | Session end |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `claude-code` | `claude`, `claudecode` | `UserPromptSubmit` | `UserPromptSubmit`, `Stop`, `SessionEnd` | prompt ID only | yes |
| OpenAI Codex | `openai-codex` | `codex`, `openaicodex` | `UserPromptSubmit` | `UserPromptSubmit`, `Stop`, `SessionEnd` | turn ID only | yes |
| Cursor | `cursor` | `cursoride` | `beforeSubmitPrompt` | `beforeSubmitPrompt`, `stop`, `sessionEnd` | prompt ID only | yes |
| Gemini CLI | `gemini-cli` | `gemini`, `geminicli` | `BeforeAgent` | `BeforeAgent`, `AfterAgent`, `SessionEnd` | none | yes |
| Google Antigravity | `google-antigravity` | `antigravity`, `googleantigravity` | `PreInvocation` (`lastUserInput`) | `PreInvocation`, `Stop` | none | no |

New hooks use runtime version `4`. `veriqo integrations status` and `veriqo integrations doctor` report an older hook script as `outdated` or `Hook runtime: outdated`.

## Install and check

List integrations:

```sh
veriqo integrations list
veriqo integrations list --json
```

Set up and install in one step:

```sh
veriqo setup --agent "Claude Code" --enable-prompt-capture
```

Install or repair an integration for the saved agent:

```sh
veriqo integrations install
veriqo integrations install --json
```

Install for a specific agent:

```sh
veriqo integrations install "Gemini CLI"
veriqo integrations install gemini-cli --json
```

Check status:

```sh
veriqo integrations status
veriqo integrations status "Cursor"
veriqo integrations status --json
```

Run the integration doctor:

```sh
veriqo integrations doctor
veriqo integrations doctor "Claude Code" --json
```

The doctor exits `1` when a required integration check fails. Disabled prompt capture is a warning, not a failure. An unknown or custom agent without a dedicated integration prints a valid message and does not fail `integrations status`. `setup` exits `1` when the installed integration is unhealthy.

Status states are `not-installed`, `installed`, `not-working`, `outdated`, `partial`, `disabled` (Gemini CLI), and `invalid-settings`. The JSON output includes `installed`, `working`, `current`, `state`, capabilities, activation text, trust note, configured agent, mismatch flag, and prompt capture state.

Remove only Veriqo entries:

```sh
veriqo integrations remove
veriqo integrations remove "Claude Code" --json
```

Removal deletes only the Veriqo hook handlers, the Veriqo settings entry, and the Veriqo hook script. Other hooks and settings are kept. `veriqo integrations status` reports state `invalid-settings` and exits `0` when settings JSON is malformed or not an object. `integrations install` and `integrations remove` fail with an error instead of overwriting malformed settings.

## Claude Code

- Files: `.claude/settings.json` and `.claude/hooks/agent-qa-claude-code.mjs`.
- Events: `UserPromptSubmit`, `Stop`, `SessionEnd`.
- Capture happens when you submit a prompt.
- The hook uses `CLAUDE_PROJECT_DIR` when present.
- `Stop` marks the turn ended. `SessionEnd` marks the session ended.
- No extra activation step appears in status output. Hooks are project settings that load with the project.

Run:

```sh
veriqo setup --agent "Claude Code" --enable-prompt-capture
```

## OpenAI Codex

- Files: `.codex/hooks.json` and `.codex/hooks/agent-qa-codex.mjs`.
- Events: `UserPromptSubmit`, `Stop`, `SessionEnd`.
- Capture happens when you submit a prompt.
- Activation: `automatic after trust`.
- Trust note: Codex loads project hooks only when the project is trusted. Open `/hooks` in Codex and trust the Veriqo hooks. Run Codex from the project root.

Run:

```sh
veriqo setup --agent "Codex" --enable-prompt-capture
```

## Cursor

- Files: `.cursor/hooks.json` and `.cursor/hooks/agent-qa-cursor.mjs`.
- Events: `beforeSubmitPrompt`, `stop`, `sessionEnd`.
- Capture happens before the prompt is submitted.
- Activation: `automatic after workspace trust`.
- Cursor runs project hooks only in a trusted workspace.
- The hook uses workspace roots when present.

Run:

```sh
veriqo setup --agent "Cursor" --enable-prompt-capture
```

## Gemini CLI

- Files: `.gemini/settings.json` and `.gemini/hooks/agent-qa-gemini-cli.mjs`.
- Events: `BeforeAgent`, `AfterAgent`, `SessionEnd`.
- Capture happens when the agent starts processing a prompt.
- Activation: `automatic after first-run hook warning`.
- Gemini CLI warns when it sees a new project hook, then runs it. Review the hook command before trusting it.
- The status state can be `disabled` when Gemini settings disable hooks.

Run:

```sh
veriqo setup --agent "Gemini CLI" --enable-prompt-capture
```

## Google Antigravity

- Files: `.agents/hooks.json` and `.agents/hooks/agent-qa-antigravity.mjs`.
- The hooks file uses the key `agent-qa`.
- Events: `PreInvocation`, `Stop`.
- Capture happens at model invocation using `lastUserInput`.
- `Stop` marks the turn ended only when the payload has `fullyIdle: true`.
- There is no session-end event. Use `veriqo tasks add` for a manual record if you need to close a task.
- Activation: `automatic after workspace trust`.
- Trust note: Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project.

Run:

```sh
veriqo setup --agent "Google Antigravity" --enable-prompt-capture
```

## Other agents

Veriqo works with custom and unknown agents without hooks:

```sh
veriqo setup --agent "My Custom Agent"
veriqo tasks add --agent "My Custom Agent" --session demo-session "Build the login form."
```

See the [manual agent workflow](workflows/manual-agent.md).

## Prompt capture behavior

Prompt capture is off by default. Turn it on or off:

```sh
veriqo tasks enable
veriqo tasks disable
veriqo tasks status
```

Enable it for a project during setup with `--enable-prompt-capture`. Existing tasks are kept when you disable capture.

- The first captured prompt becomes the original request and is never overwritten.
- Later prompts in the same session become follow-up instructions.
- A repeated hook event with the same prompt ID or turn ID is deduplicated.
- Gemini CLI and Antigravity have no prompt ID. Veriqo suppresses an identical consecutive prompt while the task is not session-ended.
- Prompt submission sets the task to `active`. A turn end sets it to `waiting`. A session end sets it to `session-ended`. Completion is separate and is never automatic.
- Manual tasks and hook tasks use the same task file format.

## Hook safety and limits

Each installed hook is a self-contained Node.js script. It does not import from the installed Veriqo package at runtime. It uses the same bundled safe storage code as the CLI.

- Input is read from standard input and capped at 1 MiB.
- A prompt longer than 100,000 characters is ignored.
- Session, prompt, and turn ID fields are capped at 256 characters; event fields at 128; directory fields at 4096.
- Malformed JSON, wrong field types, missing fields, and storage errors are ignored. Hooks exit successfully and return the minimal response each agent expects.
- Hooks store only the prompt fields they need. They do not store full payloads, assistant output, or transcripts.
- Hooks resolve the project from the script path, not from arbitrary payload paths.
- Hooks respect prompt capture setting, storage safety checks, and lock files.
- Hooks never print prompt text.

## Settings and hook file safety

Before reading or changing agent settings and hook scripts, Veriqo checks that the target stays inside the project and is a regular file.

- Linked settings or hooks files (symbolic links or junctions) are rejected with a storage safety error. Status, install, and remove stop instead of following the link.
- Hard-linked settings or hook files (`nlink` greater than 1) are rejected.
- A linked hook script is rejected for reading and status. Removing the integration deletes only the link entry and never its target.
- Malformed or non-object settings JSON does not stop `veriqo integrations status`: it reports `invalid-settings` and exits `0`. When malformed settings prevent a safe change, `veriqo integrations install` and `veriqo integrations remove` fail with a clear error instead of overwriting the file. Fix or remove the file and run again.
- Unrelated hooks and settings entries are preserved.
- On Windows, Node.js does not support `O_NOFOLLOW` in the same way as POSIX. Veriqo uses file-type and path checks, but a local race window remains. See [Security and privacy](security-and-privacy.md).
- Hook install, upgrade, and removal tests cover all five integrations, including project paths with spaces and Unicode.

## Updating hooks

After a Veriqo update, check the integration:

```sh
veriqo doctor
veriqo integrations doctor
```

If the hook runtime is outdated, repair it:

```sh
veriqo integrations install
```

Repair rewrites the Veriqo hook script and handlers to the bundled runtime and keeps your custom hooks and settings. See [Upgrading](upgrading.md).

## Testing hooks

Developers can run the integration and hook smoke checks:

```sh
node --test test/agent-parity.test.js
```

These tests are part of the default offline test suite and need no coding agent. Live real-agent smoke tests are separate and manual-only for Cursor and Google Antigravity because they have no reliable noninteractive command. See [Contributing](../CONTRIBUTING.md) for all test commands, optional test modes, and internal filenames.
