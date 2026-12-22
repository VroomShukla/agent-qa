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
- `src/` contains the CLI implementation, integrations, local task storage, and requirement extraction.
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
- `agent-qa requirements configure` configures the AI provider and model.
- `agent-qa requirements generate <task-id>` extracts requirements from a captured task.
- `agent-qa requirements list` lists generated requirement sets.
- `agent-qa requirements show <task-id>` shows a requirement set.
- `agent-qa requirements validate <task-id>` validates a saved requirement set.
- `agent-qa requirements approve <task-id>` approves a reviewed requirement set.
- `agent-qa requirements status <task-id>` shows the current status.
- `agent-qa verify plan <task-id>` creates a verification plan from the latest approved requirement set.
- `agent-qa verify run <run-id>` validates and runs a planned verification.
- `agent-qa verify show <run-id>` shows the plan, verdicts, and evidence references.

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
- Agent QA does not send prompts to an external service during prompt capture.
- Agent QA does not store assistant responses or full transcripts.
- Hook scripts do not print prompt text to stdout or logs.
  - `.agent-qa/tasks/`, `.agent-qa/events/`, and `.agent-qa/requirements/` are in `.gitignore`, so private requests are not pushed by accident. `.agent-qa/verification-runs/`, `.agent-qa/evidence/`, and `.agent-qa/reports/` are also ignored. `.env` and `.env.*` (except `.env.example`) are also ignored.
- Do not commit these folders or environment files. Do not put API keys in `.agent-qa/config.json`.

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

## AI requirement extraction

`agent-qa requirements generate <task-id>` uses an AI provider to turn a captured task into a structured list of testable requirements. Agent QA includes two providers: local Ollama and the Google Gemini API. The extractor reads the original prompt, all follow-up instructions in chronological order, and task information such as the task ID, project name, and coding agent.

The provider returns JSON. Agent QA validates the JSON before it saves anything. It does not save invalid output. It does not modify the task record in `.agent-qa/tasks/`.

### Extraction rules

The extraction prompt tells the model to:

- Never invent requirements that the developer did not request.
- Separate explicit requirements from inferred requirements.
- Flag assumptions on every inferred requirement.
- Break large requests into small, independently testable requirements.
- Flag vague instructions such as "make the website fast" instead of inventing a target.
- Record conflicts between the original prompt and follow-up instructions.
- Keep important constraints and details.
- Describe what the application must do, not how the agent chose to implement it.
- Link each requirement to the source prompt or follow-up with a quote.

### Requirement set files

Requirement sets are saved in `.agent-qa/requirements/` as `<task-id>.v<version>.json`. Each new extraction creates a new version. Agent QA never overwrites an earlier version, including an approved version.

Each requirement has:

- `id`: unique requirement ID.
- `description`: one clear requirement.
- `source`: `type` (`original-prompt` or `follow-up`), `promptId`, `followUpIndex`, and `quote`.
- `classification`: `explicit` or `inferred`.
- `acceptanceCriteria`: what successful completion looks like.
- `verificationApproach`: how to check it later.
- `priority`: `high`, `medium`, or `low`.
- `assumptions`: assumptions for inferred requirements.
- `ambiguity` and `missingInformation`: unclear details, or `null`.

Each set also has `ambiguities`, `unresolvedQuestions`, and `conflicts`. A new set starts with status `draft`.

Example requirement set:

```json
{
  "schemaVersion": 1,
  "taskId": "task-00000000-0000-0000-0000-000000000000",
  "version": 1,
  "project": {
    "name": "sample-app",
    "directory": "/path/to/sample-app"
  },
  "extractedAt": "2026-12-21T11:00:00.000Z",
  "provider": {
    "id": "gemini",
    "name": "Google Gemini",
    "model": "gemini-3.5-flash-lite",
    "endpoint": "https://generativelanguage.googleapis.com/v1beta"
  },
  "status": "draft",
  "approvedAt": null,
  "requirements": [
    {
      "id": "REQ-001",
      "description": "The login page accepts an email address and a password.",
      "source": {
        "type": "original-prompt",
        "promptId": "prompt-00000000-0000-0000-0000-000000000000",
        "followUpIndex": null,
        "quote": "Build a login page with email and password"
      },
      "classification": "explicit",
      "acceptanceCriteria": [
        "The login form has an email field and a password field."
      ],
      "verificationApproach": "Open the login page and check both fields.",
      "priority": "high",
      "assumptions": [],
      "ambiguity": null,
      "missingInformation": null
    }
  ],
  "ambiguities": [],
  "unresolvedQuestions": [],
  "conflicts": []
}
```

### Configure Ollama

Agent QA uses the local Ollama HTTP API. It checks `GET /api/tags` before a request and sends the extraction request to `POST /api/chat` with `stream: false` and a JSON schema in `format`. See the official Ollama API documentation at https://docs.ollama.com/api/chat and https://docs.ollama.com/api/tags.

1. Install Ollama from https://ollama.com and start it.
2. Pull a model that you want to use, for example `ollama pull qwen2.5-coder:7b`.
3. Configure Agent QA in your project:

```sh
agent-qa requirements configure --provider ollama --model qwen2.5-coder:7b
```

Use `--endpoint <url>` to change the Ollama address. The default is `http://localhost:11434`.

Agent QA does not assume that a model is installed. If the model is missing, `generate` stops and shows the installed model names. If Ollama is not running, it shows a clear connection error and saves nothing.

Settings are stored in `.agent-qa/config.json` under `requirementsExtraction`. Other fields in the file are preserved. Do not put credentials in the endpoint URL or in project configuration. The default endpoint is local. If you set a non-local endpoint, Agent QA prints a warning because task prompts will be sent to that server.

### Configure Google Gemini

Agent QA uses Google's official Gemini Interactions API through REST. It sends `GET /v1beta/models/<model>` to check access and the model, then sends `POST /v1beta/interactions` with a JSON schema in `response_format` and `store: false`. Agent QA follows the current official docs at https://ai.google.dev/gemini-api/docs/interactions-overview, https://ai.google.dev/gemini-api/docs/structured-output, and https://ai.google.dev/gemini-api/docs/api-errors.

1. Get an API key from Google AI Studio: https://aistudio.google.com/apikey.
2. Set the key in your environment. Do not put it in `.agent-qa/config.json` or any project file.

```sh
export GEMINI_API_KEY="your-api-key"
```

In PowerShell:

```powershell
$env:GEMINI_API_KEY = "your-api-key"
```

Agent QA reads `GEMINI_API_KEY` from the process environment. It does not load `.env` files. The key is never printed and is never saved in project configuration or requirement files.

3. Configure Agent QA in your project:

```sh
agent-qa requirements configure --provider gemini --model gemini-3.5-flash-lite
```

The default model is `gemini-3.5-flash-lite`. It is a stable, low-cost model that supports structured outputs. You can select another current model, such as `gemini-helium` or `gemini-3.8-flash`, with `--model`. Model names change over time. Check https://ai.google.dev/gemini-api/docs/models before you change the model.

The default endpoint is `https://generativelanguage.googleapis.com/v1beta`. Use `--endpoint <url>` only for a proxy or test server. The endpoint must start with `http://` or `https://`, must include the API version path, and must not include credentials or a query string.

4. Generate requirements:

```sh
agent-qa requirements generate <task-id>
```

`requirements configure` shows whether `GEMINI_API_KEY` is set. It does not print the value. If the key is not set, `configure` still saves the provider settings, and `generate` stops with a clear error. `generate` sends the task prompts and follow-up instructions to Google. Use Gemini only when your task data may be sent to Google. Agent QA sets `store: false` to opt out of server-side storage for the interaction.

Agent QA handles Gemini errors without saving a requirement set: missing or invalid API keys, rate limits (HTTP 429), service outages (HTTP 5xx), network and timeout errors, model not found (HTTP 404), and malformed or invalid AI responses. Error text redacts the API key if it appears in a service message.

Settings are stored in `.agent-qa/config.json` under `requirementsExtraction`. Switching providers keeps the endpoint settings for the other provider, so you can switch between Ollama and Gemini.

### Generate, review, edit, validate, and approve

```sh
# Extract requirements from a captured task
agent-qa requirements generate <task-id>

# View the generated set
agent-qa requirements show <task-id>

# Edit the JSON file directly to fix mistakes
# File: .agent-qa/requirements/<task-id>.v1.json

# Check the structure after editing
agent-qa requirements validate <task-id>

# Approve the reviewed set
agent-qa requirements approve <task-id>

# Check status
agent-qa requirements status <task-id>

# List all versions
agent-qa requirements list
```

A generated set is always `draft`. It is not approved automatically. `approve` validates the set first and refuses to approve an invalid file. Regenerating creates a new draft version and keeps all earlier versions, including approved ones. `getLatestApprovedRequirementSet` in `src/requirements/store.js` returns the newest approved set.

Approval also writes a small approval record next to the approved set. The record stores the version, approval timestamp, and a SHA-256 hash of the exact saved content. Verification checks this record before it reads a run. If a person edits an approved set, the hash no longer matches. Verification refuses the set until the person reviews it and runs `agent-qa requirements approve <task-id>` again. Approved sets created before approval records existed also need approval again.

### AI provider architecture

The CLI uses `src/requirements/providers/index.js` to find providers. Ollama is in `src/requirements/providers/ollama.js` and Google Gemini is in `src/requirements/providers/gemini.js`. A provider has `id`, `name`, `check()`, and `generate()`. A provider that needs a key also declares `requiresApiKey`, `apiKeyEnvVar`, `defaultEndpoint`, and `defaultModel`. Keys come from environment variables and are never written to `.agent-qa/config.json`. More providers can be added with `registerProvider()` without changing task storage or the review flow.

### Requirement extraction limitations

- Extraction quality depends on the selected model. Small local models may split or classify requirements poorly.
- Google Gemini is a cloud service. When it is active, task prompts and follow-up instructions are sent to Google. Ollama runs locally and sends prompts only to the configured Ollama endpoint.
- Gemini model names and availability can change. If a model is removed, configure a current model from Google's model list.
- Agent QA reports Gemini rate limits and service errors. It does not retry automatically. Wait and run `generate` again later.
- The extractor flags vague instructions and conflicts. It does not ask the developer interactive questions or resolve conflicts for you.
- Review and edit the JSON before approval. Validation checks structure and trace links, not whether the requirements are correct.
- The verification engine currently supports only read-only file inspection and manual review. Project tests, browser automation, project commands, and automatic task-completion decisions are not implemented yet.
- Google Antigravity prompt capture still has the `PreInvocation` limitation described above.

### Testing requirement extraction

1. Run `npm run build` and `npm test`. The tests use a mock AI provider, a local mock Ollama HTTP server, and a local mock Gemini HTTP server. They do not need a real Ollama server, a real Gemini API key, or an external API.
2. In a test project with a captured task, configure a provider:
   - Ollama: `agent-qa requirements configure --provider ollama --model <model>`
   - Gemini: set `GEMINI_API_KEY`, then run `agent-qa requirements configure --provider gemini --model gemini-3.5-flash-lite`
3. Run `agent-qa requirements generate <task-id>`.
4. Run `agent-qa requirements show <task-id>` and edit the JSON file if needed.
5. Run `agent-qa requirements validate <task-id>` and `agent-qa requirements approve <task-id>`.
6. Run `agent-qa requirements generate <task-id>` again. A new draft version appears. The approved version stays unchanged.

## Verification foundation (Stage 6.1)

Stage 6.1 verifies approved requirements with two methods only: read-only file inspection and manual review. It does not run project code, tests, servers, package scripts, or browsers.

### What verification reads

- The task and the latest approved requirement set.
- The approval record must exist and must match the exact content hash of the selected set. Drafts, invalid sets, changed approved sets, and old approvals without a record are refused.
- Each run saves a frozen snapshot of the approved set in `.agent-qa/verification-runs/<run-id>/requirements.snapshot.json`. The run records the set version and hash. Later requirement changes or new approved versions do not change an earlier snapshot.
- Verification does not modify the task or the requirement set. It does not mark a task complete.

### Verification commands

```sh
# Create a plan for the latest approved set
agent-qa verify plan <task-id>

# Review or edit the plan file if needed
# File: .agent-qa/verification-runs/<run-id>/plan.json

# Validate and run the plan once
agent-qa verify run <run-id>

# Show the plan or the completed verdicts and evidence references
agent-qa verify show <run-id>
```

`verify plan` prints the run ID, requirement set version, hash, and plan file. A run ID looks like `run-<uuid>`. Each run has a unique folder, and runs are never overwritten or executed again. Create a new plan to run again.

If the approved set changes after a plan is made, `verify run` refuses to execute that plan. Create a new plan.

### How methods are assigned

The planner uses clear rules. It does not use an AI model. It reads the approved acceptance criteria and assigns a method to each criterion. The requirement method is `file-inspection` only when every criterion uses file inspection. Otherwise it is `manual-review`.

File inspection is assigned only to explicit static file facts in these forms:

    The file `README.md` exists.
    The file `config.js` contains "apiKey".

Quotes or backticks can name the path and the exact text. The path is relative to the project folder. Other criteria get manual review. This includes runtime behavior, UI behavior, unclear wording, and criteria that contain unresolved ambiguity, unresolved questions, conflicts, or missing information. The planner does not resolve ambiguity with an assumption.

### Edit and validate a plan

The plan file is readable JSON. Before execution, a person can change a criterion to manual review or assign a different valid file check. A file check needs `file-exists` or `file-contains` and a safe relative path. A plan cannot assign file inspection to a runtime criterion. It also cannot change the approved requirement text, add requirements, remove requirements, use unsafe paths, or use unknown methods.

The `run` command validates the plan before it writes evidence or verdicts. An invalid plan writes no verdicts and no reports. The run stays planned so the person can fix the plan and run it.

### Verdicts

- `PASS`: direct file-inspection evidence satisfies every acceptance criterion. A file that exists does not prove runtime behavior.
- `FAIL`: direct evidence contradicts at least one acceptance criterion, such as a required file or required text that is missing.
- `NEEDS REVIEW`: evidence is incomplete, ambiguous, inconclusive, or from manual review. Manual review never produces PASS.
- `NOT TESTED`: a check was skipped or blocked, such as access to a secret file. The reason is recorded as evidence.

The overall result uses this order: any FAIL gives FAIL. Otherwise, any NEEDS REVIEW gives NEEDS REVIEW. Otherwise, any NOT TESTED gives NOT TESTED. The result is PASS only when every approved requirement passes.

Every verdict references at least one evidence item. A blocked check, a failed check, and an inconclusive check stay separate.

### File inspection safety

File inspection is read-only. It accepts only paths inside the initialized project folder. It rejects absolute paths, `..` path segments, path traversal, and symbolic links. It does not follow a symbolic link that points outside the project.

By default it blocks `.env` files, credential files, private keys, secret files, `.git`, `.agent-qa`, and common secret directories such as `.ssh`, `.aws`, `.gnupg`, `.docker`, and `.kube`. There is no option in Stage 6.1 to override these blocks.

Evidence records the file path, file size, SHA-256 hash, line numbers, short snippets, and a summary. Snippets are checked for common secret values and redacted. Files larger than 2 MB are not inspected. Binary files cannot pass a text search.

### Verification files

```text
.agent-qa/verification-runs/<run-id>/run.json
.agent-qa/verification-runs/<run-id>/requirements.snapshot.json
.agent-qa/verification-runs/<run-id>/plan.json
.agent-qa/verification-runs/<run-id>/verdicts.json
.agent-qa/evidence/<run-id>/index.json
.agent-qa/evidence/<run-id>/ev-0001.json
.agent-qa/reports/<run-id>.json
.agent-qa/reports/<run-id>.md
```

The evidence index stores each evidence file name, size, and SHA-256 hash. `verify show` warns when an evidence file no longer matches its hash. The JSON and Markdown reports contain the overall result, summary counts, requirement-level verdicts, explanations, and evidence details.

### Verification limitations

- Stage 6.1 cannot verify runtime behavior, browser behavior, UI appearance, downloads, or API responses. Those criteria get manual review and NEEDS REVIEW.
- File inspection is text based. It checks simple static facts, not code meaning. A matching file or snippet does not prove that the application works.
- Symbolic links are always blocked, even when they point inside the project.
- Secret filtering uses path rules and common patterns. It cannot detect every possible secret. Do not place secrets in approved requirement text or in plan files.
- Approval hashes cover exact file bytes. Any edit, including whitespace, invalidates the approval record. Reapprove the set and make a new plan.
- The reports and evidence folders are ignored by Git because they can contain private requirements, file snippets, and paths.
- Verification runs are local records. They are not a security sandbox.

### Testing verification

1. Run `npm run build` and `npm test`. The tests use temporary projects and do not need a live AI service.
2. In a test project, generate or add requirements, then run `agent-qa requirements approve <task-id>`.
3. Run `agent-qa verify plan <task-id>` and note the run ID.
4. Optional: edit `.agent-qa/verification-runs/<run-id>/plan.json`.
5. Run `agent-qa verify run <run-id>`.
6. Run `agent-qa verify show <run-id>`.
7. Open the JSON and Markdown reports in `.agent-qa/reports/`.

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

Stage 6.1 verifies only static file facts and manual review. Project tests and browser verification are not implemented yet.
