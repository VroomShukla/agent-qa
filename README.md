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

For a one-step setup, run:

```sh
agent-qa setup --agent "Claude Code" --enable-prompt-capture
```

`setup` initializes an uninitialized project when `--agent` is given, saves the agent ID, installs hooks, and runs the hook self-test. Prompt capture remains off unless you pass `--enable-prompt-capture`. Omit that flag to keep capture disabled.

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
- `agent-qa setup [options]` initializes, saves the agent, installs hooks, and runs the hook self-test. Use `--agent <name>`, `--server-command <command>`, `--enable-prompt-capture`, and `--json` as needed.
- `agent-qa integrations list` lists supported coding agent integrations.
- `agent-qa integrations status [agent] [--json]` checks integration installation and hook runtime status for the selected agent.
- `agent-qa integrations doctor [agent] [--json]` checks integration health, activation notes, prompt capture, and hook status. It exits nonzero on errors.
- `agent-qa integrations install [agent]` installs or repairs the integration for the selected agent.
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
- `agent-qa verify plan <task-id> [--from <run-id>]` creates a verification plan from the latest approved requirement set. Use `--from` to reuse compatible mappings from an earlier run.
- `agent-qa verify discover [--json]` lists project test scripts and test files without running them.
- `agent-qa verify map <run-id> <requirement-id> <criterion-number> <test-id>` maps a discovered test to one acceptance criterion.
- `agent-qa verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json>` maps a JSON browser recipe to one acceptance criterion.
- `agent-qa verify run <run-id>` validates and runs a planned verification. Project test commands, browser checks, and managed development server commands need explicit permission.
- `agent-qa verify show <run-id>` shows the plan, verdicts, evidence references, workspace state, Git change context, and coverage.
- `agent-qa verify completion <task-id> [--json]` checks independent task acceptance, evidence integrity, and workspace freshness without running project code.
- `agent-qa verify author configure [--provider <name>] [--model <model>] [--endpoint <url>]` configures the verification authoring AI provider.
- `agent-qa verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud]` drafts reviewable verification proposals for a planned run.
- `agent-qa verify proposals <run-id> [--json]` lists verification proposals, statuses, and history.
- `agent-qa verify proposal show <run-id> <proposal-id> [--json]` inspects one proposal.
- `agent-qa verify proposal accept <run-id> <proposal-id>` revalidates and accepts a pending proposal into `plan.json`.
- `agent-qa verify proposal reject <run-id> <proposal-id> --reason <text>` rejects a pending proposal and records the reason.
- `agent-qa verify coverage <run-id> [--json]` reports verification coverage and every coverage gap.

## Original task capture

Agent QA can save the developer's original requests locally so later stages can check the result against the request. Prompt capture is disabled by default and is always opt-in. Run `agent-qa tasks enable`, `agent-qa setup --enable-prompt-capture`, or `agent-qa integrations install` with capture already enabled to opt in. Run `agent-qa tasks disable` to turn it off. Existing tasks are kept when capture is disabled. Existing `.agent-qa/config.json` files without the `promptCapture` field keep working and are treated as disabled.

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
| Gemini CLI | `BeforeAgent` | none | Captures `prompt`. Repeated events are deduplicated by session and last prompt while the task is not session-ended. |
| Google Antigravity | `PreInvocation` (`lastUserInput`) | none | Antigravity native hooks have no prompt-submit event. Capture runs before each model call and uses the documented `lastUserInput` field. Repeated calls are deduplicated by session and last prompt while the task is not session-ended. `Stop` records `agent.turn-end` only when the payload has `fullyIdle: true`. There is no session-end hook. |

Agents without prompt or turn IDs (Gemini CLI and Antigravity) cannot distinguish a repeated identical prompt from a duplicate hook event. Agent QA suppresses the same last prompt while the task is not session-ended. After the session ends, the same prompt text can be recorded again. Use a distinct prompt when you need a new follow-up in a new session.

Antigravity limitation: prompt capture happens when the model is invoked, not when the user presses send. If a prompt is submitted and no model call happens, Agent QA does not capture it automatically. Use the manual fallback:

```sh
agent-qa tasks add "Build the login page"
agent-qa tasks add --session my-session "Build the login page"
agent-qa tasks add --session my-session "Add password reset"
```

Omit the prompt argument to read the prompt from standard input. Use `--agent <name>` to choose a coding agent. Manual prompts are also stored locally in `.agent-qa/tasks/`.

### Testing prompt capture

1. Run `npm run build` and `npm test`.
2. In a test project, run `agent-qa setup --agent <name> --enable-prompt-capture` (or run `agent-qa init`, `agent-qa integrations install`, and `agent-qa tasks enable`).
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
- Classify each ambiguity, missing detail, unresolved question, and conflict as `blocking` or `non-blocking`. Material scope questions use `blocking`. Clear styling details and optional rules may use `non-blocking`. When uncertain, use `blocking`.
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
- `ambiguityImpact` and `missingInformationImpact`: optional `"blocking"` or `"non-blocking"` classification for those details, or `null`.

Each set also has `ambiguities`, `unresolvedQuestions`, and `conflicts`. Each item can have an optional `impact` value of `"blocking"` or `"non-blocking"`. A new set starts with status `draft`.

A `blocking` scope item can change required behavior, data, flow, a destination, validation requirements, or whether the requested functionality is fulfilled. A `non-blocking` item is outside the explicit acceptance criteria, such as styling preference, an optional enhancement, or an optional validation rule. Older sets without impact values remain valid. The planner and verdict engine classify missing impact values conservatively from the recorded text. Conflicts and unclear scope items stay `blocking` unless a recorded impact says they are `non-blocking`.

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
      "missingInformation": null,
      "ambiguityImpact": null,
      "missingInformationImpact": null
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
- The verification engine supports read-only file inspection, manual review, explicitly mapped project tests, and explicit browser recipes when Playwright and Chromium are installed. Stage 6.3 can also start and stop the configured development server for browser checks after explicit permission. Arbitrary project commands and automatic task-completion decisions are not implemented yet.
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

The planner uses clear rules. It does not use an AI model. It reads the approved acceptance criteria and assigns a method to each criterion. The requirement method is `file-inspection` only when every criterion uses file inspection. Otherwise it is `manual-review` unless the user maps project tests.

File inspection is assigned only to explicit static file facts in these forms:

    The file `README.md` exists.
    The file `config.js` contains "apiKey".

Quotes or backticks can name the path and the exact text. The path is relative to the project folder. Other criteria get manual review. This includes runtime behavior, UI behavior, and unclear wording.

Criteria also get manual review when the requirement has material unresolved scope questions: blocking ambiguities, unresolved questions, conflicts, or missing information that can change required behavior. The planner does not resolve material ambiguity with an assumption. Non-blocking missing information, such as unspecified styling or optional validation rules, is recorded in the plan separately and does not force manual review.

### Edit and validate a plan

The plan file is readable JSON. Before execution, a person can change a criterion to manual review or assign a different valid file check. A file check needs `file-exists` or `file-contains` and a safe relative path. A plan cannot assign file inspection to a runtime criterion. It also cannot change the approved requirement text, add requirements, remove requirements, use unsafe paths, or use unknown methods.

The `run` command validates the plan before it writes evidence or verdicts. An invalid plan writes no verdicts and no reports. The run stays planned so the person can fix the plan and run it.

### Verdicts

- `PASS`: direct evidence satisfies every acceptance criterion, and no material unresolved scope question remains. Non-blocking missing information does not prevent PASS when all explicit acceptance criteria have direct passing evidence. A file that exists does not prove runtime behavior.
- `FAIL`: direct evidence contradicts at least one acceptance criterion, such as a required file or required text that is missing.
- `NEEDS REVIEW`: evidence is incomplete, ambiguous, inconclusive, or from manual review. Manual review never produces PASS. A requirement also gets NEEDS REVIEW when all acceptance criteria pass but a material unresolved ambiguity, conflict, or scope question remains.
- `NOT TESTED`: a check was skipped or blocked, such as access to a secret file. The reason is recorded as evidence.

The overall result uses this order: any FAIL gives FAIL. Otherwise, any NEEDS REVIEW gives NEEDS REVIEW. Otherwise, any NOT TESTED gives NOT TESTED. The result is PASS only when every approved requirement passes.

Every verdict references at least one evidence item. A blocked check, a failed check, and an inconclusive check stay separate. Passing criteria keep their `pass` outcome when an unrelated scope question remains open. A passing criterion is not described as failed or unverified. Reports show verified acceptance criteria separately from material unresolved scope questions and non-blocking missing information.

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

## Project test execution (Stage 6.2)

Stage 6.2 adds a `project-tests` verification method. Agent QA can discover project tests and use explicitly mapped test results as evidence. It never maps a general test suite to every requirement. It never runs a test command without explicit permission for that check in the current run.

### Discover tests (read-only)

Run from the initialized project folder:

```sh
agent-qa verify discover
agent-qa verify discover --json
```

Discovery checks Node.js projects and detects npm, pnpm, yarn, and bun. It lists test-named package scripts such as `test` and `test:unit`, relevant test files, and the exact command candidates. Discovery does not run any command. It reads `package.json`, lockfiles, and test file names only.

Node test files with `.js`, `.mjs`, or `.cjs` extensions can run directly with Node's built-in test runner. Test files with other extensions, such as TypeScript, are listed as not directly runnable and can be used through a project test script.

### Plan and map tests

`agent-qa verify plan <task-id>` includes a `testCatalog` in `plan.json`. Each candidate has an ID such as `TEST-0001`, the exact executable, arguments, working directory, and timeout. Criteria still start as file inspection or manual review. The planner does not assign project tests automatically.

To map one discovered test to one acceptance criterion:

```sh
agent-qa verify map <run-id> <requirement-id> <criterion-number> <test-id>
```

Criterion numbers start at 1. A criterion can have more than one mapped test check. You can also map tests by editing `plan.json` yourself. Set the criterion to `method: "project-tests"` and add a check that references a `testCatalog` entry:

```json
{
  "id": "CHK-001",
  "method": "project-tests",
  "type": "project-test",
  "testId": "TEST-0001"
}
```

The plan stays editable before execution. `agent-qa verify show <run-id>` prints the catalog and each mapped check with its executable, arguments, working directory, and timeout. `verify map` accepts `--timeout <ms>` and repeatable `--env <NAME>` options. A timeout must be from 1000 to 600000 ms.

Plan validation accepts only safe catalog entries:

- Direct Node tests must use the current Node.js executable and the exact arguments `--test`, `--test-reporter=tap`, and one safe relative `.js`, `.mjs`, or `.cjs` test file.
- Package scripts must be safe, test-named scripts from `package.json`. `npm` runs use `run <script> --ignore-scripts` so `pre` and `post` hooks do not run. Other package managers use `run <script>`.
- The working directory must be `.` (the initialized project directory).
- Unknown test IDs, arbitrary executables, arbitrary arguments, unsafe paths, unknown methods, a missing plan requirement, or an invalid timeout make the plan invalid. An invalid plan writes no evidence, verdicts, or reports.

### Permission and execution

Before each project test command, `verify run` shows the test, criterion, exact executable and arguments, working directory, timeout, and any additional environment names. It asks for permission. Only `y` or `yes` grants permission. A denial records a blocked check and gives the requirement `NOT TESTED`. No test process is started.

For automation, `--allow-test <check-id>` grants permission for one specific check in that command. Repeat the option for more checks. Permission is not saved to project configuration, the plan, or earlier runs. Each new verification run needs permission again.

Execution rules:

- Commands run only from the initialized project directory.
- Direct Node tests and package managers on macOS/Linux use `shell: false`. On Windows, `.cmd` package manager shims need `cmd.exe /d /s /c`; Agent QA uses `ComSpec` and validates every argument before that wrapper.
- Agent QA does not run package installs, builds, or unrelated commands. It discovers test-named scripts only. The npm wrapper skips lifecycle hooks, and pnpm/yarn/bun scripts with `pre` or `post` hooks are not offered.
- Default timeouts are 60 seconds for direct Node test files and 120 seconds for package scripts. A timeout or an output limit of 512 KiB per stream stops the process tree. On Windows this uses `taskkill /T /F`; on macOS/Linux it signals the process group.
- A stopped, crashed, or timed-out process never becomes `FAIL` by itself. It becomes `NEEDS REVIEW` unless a prerequisite is missing or permission is denied, which gives `NOT TESTED`.
- Project-test evidence is saved inside the existing ignored `.agent-qa/evidence/<run-id>/` and `.agent-qa/reports/` folders.

### Environment and privacy

Test processes do not inherit the full environment. Agent QA passes only basic variables needed to run commands, such as `PATH`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `PATHEXT`, locale, timezone, and `NODE_ENV` when present. API keys, tokens, passwords, and other secret-looking variables are not passed.

To pass one additional parent environment variable, add it with `--env <NAME>` on `verify map` or in the check's `additionalEnv` array in `plan.json`. The variable name is shown in the permission prompt. Its value is never written to the plan, evidence, or reports. Configuring `--env` alone does not skip the permission prompt.

Captured standard output, standard error, and test names are redacted for common secret patterns and for secret values from the parent environment and approved additional variables. Values of approved additional variables are also redacted from captured output.

### Test evidence and verdicts

Each project-test evidence file records:

- The plan command: executable, resolved executable, arguments, working directory, and timeout.
- Permission decision: whether permission was requested, granted or denied, and how it was granted.
- Execution details: start and completion times, duration, exit code, signal, timeout flag, output-limit flag, spawn error, and whether the process tree was stopped.
- Redacted standard output and standard error, with truncation flags.
- Parsed individual test names and results when the output is TAP or Node's default spec reporter.
- Requirement-level coverage information for the mapped criterion.

The verdict rules are conservative:

- `PASS`: the mapped test scope reported passing tests, with no failures, skips, todos, or cancellations, and the requirement has no material unresolved scope question. Exit code 0 alone is not enough. An empty test file, a test-free file, or an output with no parsed test results gives `NEEDS REVIEW`. Non-blocking missing information, such as unspecified styling or optional validation rules, does not block PASS when all explicit criteria are verified.
- `FAIL`: a mapped test reported a failing individual test assertion. A nonzero exit from a script with no failing test result, a test file crash, a timeout, or an output limit gives `NEEDS REVIEW` instead.
- `NEEDS REVIEW`: test results are incomplete, skipped, ambiguous, unparsed, timed out, crashed, or not mapped to the requirement. A material unresolved ambiguity, conflict, or scope question also gives `NEEDS REVIEW` even when all mapped tests pass. Unmapped requirements never get `PASS` from a successful suite.
- `NOT TESTED`: permission was denied, a test file or package script is missing, lifecycle hooks are unsafe, the package manager is missing, or another prerequisite blocks execution.

The existing centralized verdict engine applies the same overall precedence: `FAIL` first, then `NEEDS REVIEW`, then `NOT TESTED`, and `PASS` only when every requirement passes. Every verdict still needs at least one evidence item.

The JSON and Markdown reports include a `## Project test evidence` section with commands, permission decisions, execution details, individual test results, requirement-level coverage, and redacted captured output. The existing completed-run protection still refuses to run or overwrite a completed run.

### Project test limitations

- Automatic result parsing supports TAP and Node's default spec reporter. Other runners such as Jest or Vitest can run as package scripts, but their output is reported as unsupported and mapped criteria get `NEEDS REVIEW` until a parser is added in `src/verification/project-tests/results.js`.
- Direct test files are limited to JavaScript files that Node's built-in test runner can run. TypeScript and other runtimes need a package test script.
- Package scripts run in the initialized project root only. Monorepo packages and alternative working directories are not supported in Stage 6.2.
- Commands execute project code with the operating system permissions of the Agent QA process. This is not a security sandbox.
- Test execution depends on the package manager being installed on `PATH`. Package scripts with unsafe lifecycle hooks for pnpm, yarn, or bun are refused rather than run with hooks.
- Test coverage depends on the user's explicit mapping. A passing test does not prove unrelated requirements.
- This stage does not start development servers or run browser automation.

### Testing project tests

1. Run `npm run build` and `npm test`.
2. In a test project with an approved requirement set, run `agent-qa verify discover`.
3. Run `agent-qa verify plan <task-id>` and note the run ID.
4. Run `agent-qa verify map <run-id> <requirement-id> <criterion-number> <test-id>`.
5. Run `agent-qa verify show <run-id>` to review the exact command and timeout.
6. Run `agent-qa verify run <run-id>` and approve each test command when prompted. Or use `--allow-test <check-id>` for a specific check.
7. Run `agent-qa verify show <run-id>` and open the JSON and Markdown reports.

## Integrations

Agent QA has one adapter for each supported coding agent: Claude Code, OpenAI Codex, Cursor, Gemini CLI, and Google Antigravity. `agent-qa init` and `agent-qa setup` save the selected coding agent name and ID in `.agent-qa/config.json`. The CLI uses that saved agent when `[agent]` is omitted. Custom or unknown agents are accepted; the CLI reports that no dedicated integration exists.

All five integrations use one shared standalone hook runtime rendered with an agent-specific configuration block. Each adapter keeps its documented hook event names, script path, and payload fields. Hook scripts resolve their project storage root from the installed script location, not from payload `cwd` or workspace paths, so a hook cannot redirect task or event writes to another folder. `agent-qa integrations status [agent] [--json]` reports installation and hook runtime state; `agent-qa integrations doctor [agent] [--json]` checks health and prints activation and trust notes. `agent-qa setup` or `agent-qa integrations install` repairs outdated hook scripts while preserving existing settings, hooks, tasks, and events.

### Setup and migration

```sh
agent-qa setup --agent "Claude Code" --enable-prompt-capture
agent-qa integrations doctor --json
agent-qa integrations status --json
```

Existing `.agent-qa/config.json` files without `codingAgent.id` are resolved by agent name or alias, and `setup` adds the ID. Existing installations with older generated hook scripts are reported as `outdated`; `agent-qa setup` or `agent-qa integrations install` replaces only the Agent QA hook script and keeps custom settings, custom hooks, tasks, events, requirement sets, and verification runs. Existing task and event record formats are unchanged.

### Claude Code

`agent-qa setup` or `agent-qa integrations install` adds project-level `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks to `.claude/settings.json` and installs `.claude/hooks/agent-qa-claude-code.mjs`. Existing settings and hooks are preserved. When prompt capture is enabled, `UserPromptSubmit` saves the prompt to a task. `Stop` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

Run `agent-qa integrations status` to check the installation. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### OpenAI Codex

`agent-qa setup` or `agent-qa integrations install` adds project-level `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks to `.codex/hooks.json` and installs `.codex/hooks/agent-qa-codex.mjs`. Existing hooks and settings are preserved. When prompt capture is enabled, `UserPromptSubmit` saves the prompt to a task. `Stop` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after trust. Codex loads project hooks only when the project is trusted. Open `/hooks` in Codex and trust the Agent QA hooks. Codex must run from the project root so the relative hook command is found.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Cursor

`agent-qa setup` or `agent-qa integrations install` adds project-level `beforeSubmitPrompt`, `stop`, and `sessionEnd` hooks to `.cursor/hooks.json` and installs `.cursor/hooks/agent-qa-cursor.mjs`. Existing hooks and settings are preserved. When prompt capture is enabled, `beforeSubmitPrompt` saves the prompt to a task. `stop` is recorded as `agent.turn-end` and `sessionEnd` as `session.end`; these events are linked to the matching task. A `stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after workspace trust. Cursor runs project hooks only in a trusted workspace.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Gemini CLI

`agent-qa setup` or `agent-qa integrations install` adds project-level `BeforeAgent`, `AfterAgent`, and `SessionEnd` hooks to `.gemini/settings.json` and installs `.gemini/hooks/agent-qa-gemini-cli.mjs`. Existing settings and hooks are preserved. When prompt capture is enabled, `BeforeAgent` saves the prompt to a task. `AfterAgent` is recorded as `agent.turn-end` and `SessionEnd` as `session.end`; these events are linked to the matching task. An `AfterAgent` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts. They write only JSON to stdout.

This integration is automatic after the first-run hook warning. Gemini CLI warns when it sees a new project hook and records its trust after review.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hooks and script.

### Google Antigravity

`agent-qa setup` or `agent-qa integrations install` adds a workspace-level `PreInvocation` and `Stop` hook under the `agent-qa` key in `.agents/hooks.json` and installs `.agents/hooks/agent-qa-antigravity.mjs`. Existing hooks are preserved. Antigravity has no native prompt-submit event, so when prompt capture is enabled the `PreInvocation` hook saves the documented `lastUserInput` field to a task. `Stop` is recorded as `agent.turn-end` and links to the matching task only when the payload reports `fullyIdle: true`. A `Stop` event does not mean an entire development task is finished. The hooks do not store assistant responses or transcripts.

This integration is automatic after workspace trust. Antigravity blocks workspace hooks in Restricted Mode until you trust every folder in the project. Antigravity has no session-end hook event, so only `PreInvocation` and `Stop` are used. If Antigravity does not capture a prompt automatically, use `agent-qa tasks add`.

Run `agent-qa integrations status` to check the installation and working state. Run `agent-qa integrations remove` to remove the Agent QA hook and script.

## Browser verification (Stage 6.3)

Stage 6.3 adds a separate `browser` verification method. Agent QA opens a local web application with Playwright and Chromium, runs an approved JSON recipe, and records evidence. Existing methods and runs keep working. Playwright is optional and loaded only when a browser check runs. Agent QA never installs Playwright or browsers.

A browser run uses one of two server modes in `plan.json`:

- `"existing"` (default): Agent QA connects to a local application that you started yourself. It does not run `developmentServer.command` and does not stop the server.
- `"managed"`: Agent QA asks permission, starts the configured `developmentServer.command` from `.agent-qa/config.json`, waits until `browser.baseUrl` responds, runs the browser checks, and stops only the process tree it started. It handles server failures, timeouts, early exits, browser failures, and cleanup.

### Install Playwright

Install Playwright and Chromium in the project where you run Agent QA:

```sh
npm install --save-dev playwright
npx playwright install chromium
```

Agent QA looks for `playwright` in the target project folder first, then in its own module location. If Playwright or Chromium is missing, the check records `NOT TESTED` and shows setup instructions. It performs no browser actions in that case. Other verification methods do not load Playwright. The core package still works without Playwright installed.

### Browser plan section

`verify plan` adds a browser section to `plan.json`:

```json
"browser": {
  "engine": "playwright",
  "browser": "chromium",
  "server": { "mode": "existing" },
  "baseUrl": null,
  "timeoutMs": 30000
}
```

Set `browser.baseUrl` to a fixed local origin before mapping a recipe, for example `http://127.0.0.1:4173/`. The base URL must use `http://` or `https://` with host `localhost`, `127.0.0.1`, or `::1`. It must have only the root path `/`, with no query, hash, or credentials. `timeoutMs` must be from 1000 to 120000. The default is 30000.

`browser.server.mode` must be `"existing"` or `"managed"`. To start the configured development server automatically, edit the plan and set managed mode:

```json
"browser": {
  "engine": "playwright",
  "browser": "chromium",
  "server": { "mode": "managed", "readinessTimeoutMs": 30000 },
  "baseUrl": "http://127.0.0.1:4173/",
  "timeoutMs": 30000
}
```

`readinessTimeoutMs` is optional and must be from 1000 to 120000. The default is 30000. The plan cannot set or change the server command. Agent QA always reads the command from `.agent-qa/config.json` so a plan cannot inject a new command.

### Managed development server

`agent-qa init` saves a detected server command in `.agent-qa/config.json`, or you can edit it. For example:

```json
"developmentServer": {
  "command": "npm run dev",
  "source": "user"
}
```

A managed server runs once per verification run, and only when at least one browser check is mapped and `browser.server.mode` is `"managed"`. Existing server mode never reads or runs the command.

The configured command runs with these controls:

- Agent QA asks for explicit permission before it starts the server. The prompt shows the exact command, executable, arguments, working directory, environment names, base URL, readiness timeout, and the browser checks that need the server.
- Only `y` or `yes` grants permission. For automation, `--allow-server` grants permission for the configured server in that command only. Permission is not saved to project configuration, the plan, or earlier runs.
- The command must be a simple executable name with arguments, such as `npm run dev` or `node server.js --port 4173`. Shell operators and substitution characters (`;`, `&`, `|`, `<`, `>`, `^`, `%`, `!`, `$`, parentheses, braces, backticks), newlines, paths as the executable, and unmatched quotes are rejected.
- Shell and script hosts such as `cmd`, `powershell`, `pwsh`, `bash`, and `sh` are rejected. Inline code flags such as `node -e` and `python -c` are rejected. Put server code in a project file instead.
- The executable is resolved on `PATH` from the initialized project folder. On Windows, `.cmd` and `.bat` shims run through `cmd.exe /d /s /c` with `shell: false`, fixed quoting, and validated arguments. On macOS and Linux, the command runs directly with `shell: false`.
- The server uses the minimal environment allowlist: `PATH`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `PATHEXT`, locale, timezone, and `NODE_ENV` when present. API keys, tokens, passwords, and other secret variables are not passed.
- Before starting, Agent QA checks whether `browser.baseUrl` already has a listening process. If it does, Agent QA does not start the server and does not stop the other process. The browser checks get `NOT TESTED`; use `"existing"` mode for a manually started server or choose a free local port.
- Agent QA starts the server and waits for readiness by sending repeated local HTTP `GET` requests to `browser.baseUrl` until any HTTP response arrives or `readinessTimeoutMs` expires. The readiness request does not follow redirects.
- After all browser checks, including after failures or permission denials, Agent QA stops only the process tree it started. On Windows it uses `taskkill /PID <pid> /T /F`. On macOS and Linux it sends `SIGTERM` to the process group it created, then `SIGKILL` if needed. It never stops a server it did not start.
- Server standard output and standard error are captured up to 16 KiB per stream, redacted, and truncated. They are saved only in the ignored evidence folder.

A server lifecycle evidence item records the mode, base URL, configured command, executable, resolved executable, arguments, working directory, Windows wrapper when used, environment policy and passed variable names, permission decision, whether Agent QA started the process, start and ready timestamps, readiness probes and duration, process ID, exit code and signal, stop method and result, redacted logs, and any error. The evidence item is linked to the browser checks that used the server.

Server failures map to verdicts like this:

- `NOT TESTED`: server permission was denied, no command is configured, the command is unsafe or invalid, the executable is missing, or the port is already in use. Browser actions do not run.
- `NEEDS REVIEW`: the server failed to start, exited before it was ready, or did not become ready before the timeout. Browser actions do not run.
- `NEEDS REVIEW`: a browser check passed, but Agent QA could not stop the server process tree it started, or the server exited before Agent QA stopped it.
- Server mode does not make a screenshot or a failed browser assertion pass. Browser assertion and evidence rules still apply.

### Browser recipes

Map a JSON recipe to one acceptance criterion:

```sh
agent-qa verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [--timeout <ms>]
```

A recipe file contains only a `steps` array. The first step must be `goto` with a local path. Every recipe needs at least one direct assertion. A recipe can have 1 to 30 steps and must be 64 KiB or smaller.

```json
{
  "steps": [
    { "action": "goto", "path": "/" },
    {
      "action": "fill",
      "locator": { "label": "Email address" },
      "value": "qa@example.test"
    },
    {
      "action": "fill",
      "locator": { "label": "Password" },
      "value": "Synthetic-Pass-123!",
      "sensitive": true
    },
    {
      "action": "click",
      "locator": { "role": "button", "name": "Sign in" }
    },
    {
      "action": "expect-visible",
      "locator": { "role": "status" }
    },
    {
      "action": "expect-text",
      "locator": { "role": "status" },
      "text": "Authentication is not configured in this demo."
    },
    { "action": "expect-url", "path": "/" }
  ]
}
```

Allowed actions: `goto`, `fill`, `click`, `select-option`, `check`, and `uncheck`. Allowed assertions: `expect-visible`, `expect-hidden`, `expect-text`, `expect-value`, and `expect-url`.

- `goto` and `expect-url` use a local `path` such as `/` or `/login?mode=demo`.
- `fill` uses `locator` and `value`. Add `"sensitive": true` for secret-like synthetic data.
- `select-option` uses `locator` and a `values` array of 1 to 10 strings.
- `expect-text` uses `locator`, `text`, and optional boolean `exact`.
- `expect-value` uses `locator` and `value`.
- `check`, `uncheck`, `expect-visible`, and `expect-hidden` use `locator`.

Locators are semantic objects. Use exactly one kind: `role` with optional `name` and `exact`, `label`, `placeholder`, `text`, `altText`, `title`, or `testId`. `label`, `placeholder`, `text`, `altText`, and `title` also accept optional boolean `exact`. CSS selectors, XPath, raw selector strings, arbitrary JavaScript, `eval`, scripts, file URLs, uploads, and downloads are rejected.

Mapping a browser recipe changes that criterion to the `browser` method. If the criterion had file inspection, manual review, or project-test checks, those checks are removed for that criterion and replaced with the recipe check. Map the criterion again or edit `plan.json` to add more browser checks.

### Permission

A managed development server asks for permission before the server command runs. The prompt shows the command, executable, arguments, working directory, environment names, base URL, readiness timeout, and affected browser checks. A denial records the blocked browser checks without starting the server, and gives the affected requirements `NOT TESTED`.

Before each browser check, `verify run` shows the requirement, acceptance criterion, exact local URL, every ordered action and assertion, synthetic test data, and timeout. It asks for permission. When a managed server is used, the prompt notes that Agent QA started the server and will stop it after the checks. Only `y` or `yes` grants permission. A denial records a blocked check, runs no browser actions, and gives the requirement `NOT TESTED`.

For automation, `--allow-browser <check-id>` grants permission for one specific browser check in that command. Repeat the option for more checks. `--allow-server` grants permission for the configured managed development server in that command. Permission is not saved to project configuration, the plan, or earlier runs. Each new verification run needs permission again.

### Browser security

- Agent QA allows only local URLs with host `localhost`, `127.0.0.1`, or `::1`. URLs with credentials are rejected.
- Navigation must stay on the approved local origin. External requests and redirects are blocked before they reach external networks.
- Downloads, uploads, file URLs, popups, new tabs, and disallowed URL schemes are blocked.
- Each check uses a fresh browser context. Service workers are blocked.
- Recipes must use synthetic test data only. Do not put real credentials or private data in a recipe.
- Sensitive fill values, password-like locator names or labels, and detected `input[type=password]` fields are redacted from saved evidence. The permission prompt still shows the synthetic test data so you can review it before approval.
- Password fields are masked in screenshots. Agent QA never saves cookies, storage contents, or password field values.
- Managed server commands come only from `.agent-qa/config.json`, are validated, run with `shell: false`, and use the minimal environment allowlist. Shell hosts, shell operators, and inline code flags are rejected.
- Agent QA stops only a process tree it started for the current run. It checks the port before starting and leaves any existing listener alone.
- Server logs are redacted and truncated before they are saved in evidence or reports.
- Limits include 30 steps per recipe, a 64 KiB recipe file, a 4000-character page-text snippet, 1000-character evidence text fields, a 5 MiB screenshot limit, 50 error entries, a 1 to 120 second check timeout, a 180 second total execution limit per check, 30 server arguments, a 500-character server command, 16 KiB per server log stream, and a 1 to 120 second server readiness timeout.

The permission prompt, route blocking, and command validation reduce risk, but browser checks and managed development servers still run on your machine with your operating system permissions. This is not a security sandbox.

### Browser evidence and verdicts

Each browser evidence file records the URL and page title, ordered actions, assertion outcomes with expected and observed values, a visible page-text snippet, console errors, uncaught page errors, failed requests, HTTP error responses, blocked requests, policy violations, permission decision, timestamps, screenshot references, and the managed server status when one was used.

Each managed server run also writes a `development-server` evidence item. It records command details, environment policy, permission decision, readiness, process exit details, cleanup result, redacted logs, and errors. Evidence integrity checks cover binary screenshots and JSON evidence.

Screenshots are saved as binary artifacts in the run evidence folder with SHA-256 hashes and integrity checks. A screenshot is captured after each check and after a failed assertion when possible. Password fields are masked. A screenshot alone never gives `PASS`.

- `PASS`: direct browser assertions satisfy every mapped acceptance criterion and there are no unexpected browser errors, failed requests, blocked requests, HTTP error responses, or incomplete evidence. For managed servers, the server became ready and Agent QA stopped the process tree it started. Material unresolved scope questions still prevent `PASS`. Non-blocking missing information does not prevent `PASS`.
- `FAIL`: a direct assertion shows that required behavior is missing or incorrect.
- `NEEDS REVIEW`: a timeout, ambiguous selector, unexpected browser error, failed request, HTTP error response, blocked request, incomplete evidence, screenshot failure, server start failure, server early exit, readiness timeout, or server cleanup failure occurred.
- `NOT TESTED`: browser permission or server permission was denied, Playwright is unavailable, Chromium is unavailable, `developmentServer.command` is missing or invalid, the server executable is missing, the port is already in use, a prerequisite is missing, or the recipe cannot be used.

The JSON and Markdown reports include a `## Browser verification evidence` section and a `## Development server evidence` section. They list server configuration, commands, permission decisions, readiness, process details, cleanup results, redacted logs, recipes, assertion outcomes, browser errors, screenshots, paths, hashes, and browser server-mode limitations. `verify show` prints browser configuration and recipes before execution, and browser and development server evidence after execution. Completed-run protection still refuses to run or overwrite a completed run.

### Browser limitations

- Existing server mode assumes you started the local application yourself. Managed server mode starts one configured command from the initialized project folder. Monorepo packages, environment variable files, multiple servers, and server shutdown hooks beyond process-tree termination are not supported.
- Server readiness means the local base URL returned an HTTP response. It does not prove that the application is healthy or that every route works. Browser checks and assertions still provide the direct evidence.
- Managed server commands run only after explicit permission and only use the minimal environment allowlist. A dev server that needs extra environment variables must read them from a local mechanism that does not rely on Agent QA passing secrets.
- Chromium is the only supported browser.
- Recipes must use semantic locators. CSS selectors, XPath, arbitrary JavaScript, uploads, and downloads are not supported.
- Automatic browser recipe generation is not implemented. Recipes are written or reviewed by a person.
- Evidence text is truncated at the documented limits. Large pages, long errors, server logs, and many network events keep only the first entries.
- The optional real-browser integration tests run only when Playwright and Chromium are installed. They include an existing-server test and a managed-server test. Otherwise they are skipped with the setup reason.

### Testing browser verification with the demo login app

The demo app is at `C:\Users\rajan\Desktop\QA-Integration-Tests\Codex`. Do not edit or delete its existing `.agent-qa` tasks, requirements, or approval records. Creating a new verification run adds new files under `.agent-qa` and leaves the existing records unchanged.

Choose one server mode for the new run. Existing mode keeps the manual server workflow. Managed mode lets Agent QA start and stop the configured demo app command.

1. Optional: for existing mode, start the demo app manually in one terminal:

```powershell
Set-Location "C:\Users\rajan\Desktop\QA-Integration-Tests\Codex"
npm start
```

Leave it running at `http://127.0.0.1:4173`. For managed mode, do not start the app manually. Check that `.agent-qa/config.json` has `"developmentServer": { "command": "npm start" }`. If it does not, edit that local configuration value. Keep the existing tasks, requirements, and approval records unchanged.

2. Optional: install Playwright and Chromium in the demo app folder so Agent QA can use them from the target project:

```powershell
Set-Location "C:\Users\rajan\Desktop\QA-Integration-Tests\Codex"
npm install --save-dev playwright
npx playwright install chromium
```

3. In another terminal, run Agent QA from the demo app folder and create a new plan from the approved task. Existing tasks and requirement sets are not changed:

```sh
agent-qa verify plan task-964384cf-c2a9-48e9-ac46-88a1deb5638b
```

4. Edit the new run's `.agent-qa/verification-runs/<run-id>/plan.json` and set `browser.baseUrl` to `http://127.0.0.1:4173/`. For existing mode leave `browser.server` as `{ "mode": "existing" }`. For managed mode set `browser.server` to `{ "mode": "managed", "readinessTimeoutMs": 30000 }`.

5. Save these recipes as separate JSON files. They match the approved requirements for the demo login page.

`login-page.json`:

```json
{
  "steps": [
    { "action": "goto", "path": "/" },
    {
      "action": "expect-visible",
      "locator": { "role": "heading", "name": "Sign in to your account" }
    },
    { "action": "expect-url", "path": "/" }
  ]
}
```

`email-field.json`:

```json
{
  "steps": [
    { "action": "goto", "path": "/" },
    { "action": "expect-visible", "locator": { "label": "Email address" } }
  ]
}
```

`password-field.json`:

```json
{
  "steps": [
    { "action": "goto", "path": "/" },
    { "action": "expect-visible", "locator": { "label": "Password" } }
  ]
}
```

`password-reset-link.json`:

```json
{
  "steps": [
    { "action": "goto", "path": "/" },
    { "action": "expect-visible", "locator": { "role": "link", "name": "Forgot password?" } }
  ]
}
```

6. Map the recipes to the existing criteria:

```sh
agent-qa verify browser map <run-id> REQ-001 1 login-page.json
agent-qa verify browser map <run-id> REQ-001 2 email-field.json
agent-qa verify browser map <run-id> REQ-002 1 login-page.json
agent-qa verify browser map <run-id> REQ-002 2 password-field.json
agent-qa verify browser map <run-id> REQ-003 1 password-reset-link.json
```

7. Review the checks with `agent-qa verify show <run-id>`. For managed mode, `verify show` also prints the configured development server command and readiness timeout. Then run `agent-qa verify run <run-id>`. In managed mode, approve the development server prompt first, then approve each browser prompt. Use `--allow-server` for the configured managed server and `--allow-browser <check-id>` for a specific browser check if needed. Agent QA starts the demo app, runs the browser checks, and stops the demo app process tree when the run ends.

8. Run `agent-qa verify show <run-id>` and open the JSON and Markdown reports in `.agent-qa/reports/`. With all checks approved, `REQ-001` and `REQ-002` can get `PASS`. `REQ-003` keeps `NEEDS REVIEW` because its approved requirement has a blocking ambiguity about the password reset destination, even when its browser assertion passes.

## Independent task acceptance (Stage 6.4)

Stage 6.4 adds independent task acceptance and stale-evidence protection. A passing verification run reports what the checks found when they ran. `agent-qa verify completion <task-id> [--json]` answers a separate question: does the current project satisfy every approved requirement, and can the evidence be trusted now?

### What the completion check inspects

`verify completion` is completely read-only. It never executes project code, tests, browsers, servers, or other commands that can change the project or verification records. It inspects:

- The latest completed verification run for the task. Current workspace state is checked, never an earlier run's stale result.
- The latest approved requirement set and the exact snapshot used by that run.
- The run, plan, snapshot, verdicts, evidence index, evidence payloads, screenshots, and workspace context hashes.
- Requirement verdicts, acceptance-criterion outcomes, unresolved material ambiguity, and manual-review requirements.
- Workspace freshness: the fingerprint before and after verification, and the current workspace fingerprint.
- Optional Git change context captured when verification started.

### Completion results

- `COMPLETE`: every approved requirement passed, every acceptance criterion has a passing verified outcome, there is no unresolved material ambiguity or manual-review requirement, all evidence and integrity hashes are valid, and the workspace was completely fingerprinted and is unchanged since verification.
- `INCOMPLETE`: the latest completed run has a failing requirement.
- `NEEDS REVIEW`: the latest completed run needs review, or completion cannot be confirmed because evidence, records, requirements, plans, snapshots, verdicts, workspace freshness, or expected files are invalid, missing, changed, tampered with, or incomplete.
- `NOT TESTED`: there is no completed run yet, or the latest completed run did not test every requirement.

The command exits with code `0` only for `COMPLETE` and `1` for the other results. Text output explains every non-COMPLETE result in a `Reasons` section. JSON output includes the result, explanation, reasons, latest run, evidence integrity, workspace freshness, and trace data.

### Workspace fingerprinting

Each run captures a workspace fingerprint before checks start and after checks and server cleanup finish. The fingerprint is a deterministic SHA-256 over included relative file paths, file types, sizes, and file hashes. Each workspace state also stores a metadata-only file inventory with relative paths, sizes, and SHA-256 hashes. Only hashes and metadata are stored, never source-file contents or secrets.

The scan excludes `.agent-qa`, `.git`, dependencies such as `node_modules`, build outputs such as `dist` and `build`, caches, secret paths such as `.env`, credentials, and private keys, and symbolic links. Scan limits are explicit: `maxFiles: 5000`, `maxDepth: 12`, `maxFileBytes: 2 MiB`, and `maxTotalBytes: 64 MiB`. A scan that reaches a limit is recorded as incomplete and never supports `COMPLETE`.

The run stores workspace state in `.agent-qa/verification-runs/<run-id>/context.json`. The completed run record stores its `contextFile` and SHA-256 `contextHash`. Existing verdicts and evidence IDs are not changed. Workspace context is stored outside the evidence index so old evidence numbering stays the same.

### Git change context

If the project is in a Git work tree, each run records the current commit, branch, and paths for changed, added, deleted, renamed, and untracked files. `.agent-qa` and sensitive paths are omitted. Only statuses and paths are stored; Agent QA never stores diff contents. If Git is not installed or the folder is not a Git repository, the context says it is unavailable. Unavailable Git information is optional context and never causes a verification failure by itself.

### Traceability

`verify completion` prints source prompts (original and follow-up prompts) and links each requirement to its source prompt, verdict, criterion results, explanations, and evidence IDs. It also shows Git changes captured during verification and whether the current workspace matches the verified workspace. JSON output carries the same traceability data in a structured form.

### Backward compatibility and limitations

- Older completed runs without a workspace fingerprint and context hash stay readable with `verify show`, but they never receive `COMPLETE`. Create a new plan and run for those tasks.
- Workspace fingerprints cover only non-excluded project files within the fixed limits. Excluded files, secret paths, symbolic links, dependencies, build outputs, and caches can change without changing the fingerprint.
- Fingerprints and hashes detect accidental or simple tampering with local records; they are not a security sandbox or a digital signature against an attacker who can rewrite every Agent QA file.
- Git change context is optional and excludes `.agent-qa` and sensitive paths. It records paths, not diff contents, and may be truncated for very large change sets.
- Only the latest completed run for the task is assessed. A newer failing run is not overridden by older passing evidence.
- Completion does not run project code, tests, browsers, or servers. It checks the latest recorded evidence; it cannot prove behavior that was never tested.

### Testing completion

1. Run `npm run build` and `npm test`.
2. In an initialized project with an approved requirement set, create and run a verification plan: `agent-qa verify plan <task-id>` then `agent-qa verify run <run-id>`.
3. Run `agent-qa verify completion <task-id>` or `agent-qa verify completion <task-id> --json`.
4. Change a project file after the run and run `agent-qa verify completion <task-id>` again. The result becomes `NEEDS REVIEW` because the current workspace no longer matches the verified workspace.

## Change-aware re-verification (Stage 6.5)

Stage 6.5 makes stale evidence easy to refresh without weakening acceptance rules. It adds metadata-only file inventories and `agent-qa verify plan <task-id> --from <run-id>`. The command creates a new planned run from an earlier valid run. It reuses compatible mappings and settings, but never reuses evidence, verdicts, reports, completion results, or permissions.

### File-level change detection

Each workspace state now records an inventory of included files with relative paths, sizes, and SHA-256 hashes. The inventory uses the same exclusions, secret-path filtering, symbolic-link skipping, and scan limits as the workspace fingerprint. It never stores file contents or secret values.

When a new plan is made with `--from`, Agent QA compares the source run's verified inventory with a fresh workspace scan. It reports added, modified, and removed files. Lists are limited to 100 paths per change type, while the counts include every detected path. A scan that reaches a limit is reported as `incomplete`. A source run created by an older Agent QA version without an inventory reports file-level changes as `unavailable`. These conditions do not block plan creation, and the strict completion rules still apply to the new run.

### Reuse a previous plan

```sh
agent-qa verify plan <task-id> --from <run-id>
```

`verify plan --from` requires a valid source run, plan, and requirement snapshot. The source run must use the latest approved requirement set, including the same version and content hash. Invalid plans, changed approved requirements, mismatched tasks, missing source runs, tampered completed plans, and invalid browser recipes are rejected. No new run is created when validation fails.

The new run has a new run ID. It reuses:

- File-inspection checks and manual-review assignments.
- Project-test mappings after fresh test discovery. Tests are matched by test identity and command, not by old catalog IDs.
- Browser recipes and browser check timeouts.
- Browser settings, including base URL, timeout, server mode, and readiness timeout.
- Test command timeouts and additional environment variable names. Environment values are never stored or reused.

A project-test mapping is dropped when no newly discovered test has the same identity and command, or when the match is ambiguous. The new plan records why each mapping was preserved or dropped. If all tests for a criterion are dropped, the criterion falls back to the normal fresh planner assignment and the plan records the fallback method. `verify show` and both reports show the source run ID, source plan hash, preserved and dropped mappings, and file-level changes since the source run.

### Strict fresh execution

The new plan is only a plan. Every check must run again in the new run with fresh evidence and fresh before/after workspace scans. Permissions from the previous run are not stored in plans or run records. The user must grant permission again before a new project test, browser check, or managed server starts. Old runs, evidence, verdicts, and reports are never changed. `verify completion` remains read-only and checks only the latest completed run with the existing Stage 6.4 rules and outcomes.

### Backward compatibility and limitations

- Older runs without file inventories or workspace context remain readable and can be used as reuse sources. Their file-level change report is `unavailable`, but their valid plans and mappings can be reused.
- Normal `verify plan <task-id>` plans keep their existing shape and behavior.
- Existing plans, runs, evidence IDs, and completion rules are unchanged.
- A changed shared file can affect any check. Change information is advisory; Stage 6.5 never skips or selectively reuses checks.
- File inventories cover only non-excluded project files within the existing fingerprint limits. Secret paths, symbolic links, dependencies, build outputs, and caches remain excluded.
- The source run must use the latest approved requirement set. Approve a new requirement set, then create a normal plan instead of reusing an incompatible source run.

### Testing re-verification

1. Run `npm run build` and `npm test`.
2. Create and run a verification plan with mappings you want to reuse.
3. Change a project file and run `agent-qa verify plan <task-id> --from <run-id>`.
4. Review the source run, preserved mappings, dropped mappings, and added, modified, and removed files.
5. Run `agent-qa verify run <new-run-id>` and grant permission again for each check you want to run.
6. Run `agent-qa verify completion <task-id>` to check the fresh run.

## Reviewable verification authoring and coverage (Stage 7)

Stage 7 adds AI-drafted verification proposals and coverage reporting. Model output is untrusted draft data. A proposal never runs and never changes `plan.json` until a person explicitly accepts it.

### Verification authoring configuration

Verification authoring uses a separate `verificationAuthoring` section in `.agent-qa/config.json`. It does not reuse `requirementsExtraction` settings. Existing configurations without `verificationAuthoring` keep working; authoring commands report that verification authoring is not configured until it is set up.

Ollama is local by default:

```sh
agent-qa verify author configure --provider ollama --model <model>
```

Google Gemini uses `GEMINI_API_KEY` from the environment:

```sh
# PowerShell: $env:GEMINI_API_KEY = "..."
# bash: export GEMINI_API_KEY="..."
agent-qa verify author configure --provider gemini --model gemini-3.5-flash-lite
```

Run `agent-qa verify author configure` with no options to print the current provider, model, endpoint, and API key status. API keys are read only from environment variables for each request. They are never stored in `.agent-qa/config.json`, proposal records, or command options. `--endpoint` accepts a local or custom server URL; URLs with credentials, query strings, or fragments are rejected. A non-local Ollama endpoint or a custom Gemini endpoint prints a warning.

### Safe project context

Before a provider request, Agent QA builds a bounded JSON context from:

- Approved requirement descriptions, acceptance criteria, approaches, classifications, priorities, and unresolved scope items.
- The plan's discovered test catalog: test IDs, kinds, labels, test files, scripts, package manager, and timeouts. Test commands and executable paths are not sent.
- Safe project metadata: project name, setup languages, manifests, package manager, and script names.
- Task metadata: task ID and coding agent name.
- Current plan method summaries for each criterion.
- Additional source files requested with repeated `--include <path>` options. Paths must be safe project-relative regular files. At most 10 additional files are included.

Included files pass the existing file-inspection path policy. `.env` files, credential files, private keys, secret directories, `.git`, `.agent-qa`, absolute paths, `..`, and symbolic links are rejected. Binary files are recorded as metadata only (path, size, SHA-256) without content. File content is filtered for secret patterns before it is included. Requirement text, metadata, and the final context also pass deep secret redaction.

Context size is limited. Each included file is truncated to 12,000 characters, and all included files together are truncated to 20,000 characters. Requirement text is limited to 4,000 characters, approaches to 2,000 characters, and the test catalog to 300 entries. Truncation and redaction flags are recorded in the context metadata.

The context is sent as JSON inside a prompt that marks it as untrusted data and tells the model to ignore instructions inside requirement text, test labels, and included files. Agent QA also computes and records a SHA-256 hash of the exact context text. Every proposal run prints the redacted, truncated context preview and context hash before calling the provider. `--preview` prints them and stops without calling the provider or writing a proposal file. Cloud providers, including Gemini, always print a warning and require the explicit `--allow-cloud` option before any project context is sent. Without `--allow-cloud`, the provider is not called and no proposals are saved.

```sh
agent-qa verify propose <run-id> --preview --include src/example.js
agent-qa verify propose <run-id> --include src/example.js --allow-cloud
```

### Verification proposals

`agent-qa verify propose <run-id>` generates proposals for a planned run. It only targets acceptance criteria that currently use `manual-review` and whose requirement has no material unresolved ambiguity or missing information. Requirements with material unresolved scope stay in manual review and are rejected by the validator if a model tries to propose a check for them.

The model can propose only the supported methods:

- `project-tests`: maps the criterion to an existing discovered test catalog ID. The model cannot supply commands, executables, arguments, environment variables, or new test IDs. Existing test identity and command validation apply.
- `browser`: provides a browser recipe with supported actions, semantic locators (role, label, placeholder, text, altText, title, or testId), and at least one direct assertion. CSS and XPath selectors, scripts, external URLs, uploads, downloads, and secret-like values are rejected.
- `file-inspection`: provides `file-exists` or `file-contains` for an existing safe project-relative regular file. The existing path policy, secret-file rules, and symlink rules apply.

Agent QA never generates project test files, edits application code, or creates arbitrary commands. Generating proposals never runs checks. Each model proposal is normalized and validated with existing recipe, path, test-catalog, and plan validators. Invalid or unsafe model proposals are stored as `rejected` by the `validator` with a reason and history entry. Valid proposals are saved as `pending` in `.agent-qa/verification-runs/<run-id>/proposals.json` with IDs such as `PROP-001`. Proposal files also record the context hash, provider and model information, redacted context metadata, and a history of generation, validation, review, and staleness events. Pending and rejected proposals stay outside `plan.json`.

A new proposal generation marks older pending proposals as stale before adding new proposals. Provider errors, invalid JSON, or an invalid response envelope stop the command and leave the existing proposal file unchanged. No proposal is saved when the provider fails.

### Human review workflow

```sh
agent-qa verify proposals <run-id> [--json]
agent-qa verify proposal show <run-id> <proposal-id> [--json]
agent-qa verify proposal accept <run-id> <proposal-id>
agent-qa verify proposal reject <run-id> <proposal-id> --reason "The check does not match the criterion."
```

- Listing and inspection show status, requirement and criterion, proposed check, rationale, validation state, stale or rejection reasons, and history. `--json` prints the proposal document or one proposal with its history.
- Acceptance is explicit and only for `pending` proposals on planned runs. Before writing, Agent QA revalidates the proposal against the latest approved requirement snapshot and the current plan with `validatePlan`. Browser proposals need a valid local `browser.baseUrl` in `plan.json` before acceptance. A failed acceptance writes a `validation-failed` history entry and leaves the plan unchanged.
- Acceptance applies only that proposal's check to the target criterion, updates the requirement method summary, writes the validated plan, marks the proposal `accepted`, records the applied check ID, and adds an `accepted` history entry by a human.
- Rejection requires a non-empty `--reason`. The reason is redacted and saved with a `rejected` status and a human history entry. The plan is not changed. Rejected proposals cannot be accepted later.
- Pending proposals become stale when a new generation replaces them, the run is completed, the approved requirement set version or hash differs, the target criterion is missing or changed, or a referenced project test identity or command changes. Accepted proposals become stale if their applied check is removed or changed in the plan. Stale proposals cannot be accepted or rejected.

Only accepted proposals become executable checks in `plan.json`. Pending, rejected, and stale proposals never run. Acceptance does not grant permission or create evidence.

### Coverage reporting

```sh
agent-qa verify coverage <run-id>
agent-qa verify coverage <run-id> --json
```

Coverage classifies every acceptance criterion as:

- `executable`: the plan has an executable check for it.
- `accepted-proposal`: the executable check came from an accepted proposal.
- `pending-proposal`: a pending proposal still needs human review.
- `rejected-proposal`: proposals for the criterion were rejected.
- `manual-review`: the requirement has unresolved material scope questions and must stay in manual review.
- `no-safe-proposal`: no executable check, pending proposal, or safe proposal exists for the criterion.

Coverage reports summary counts, proposal counts by status, manual-review requirements with reasons, criteria details, and a `gaps` list. Every non-executable criterion has a gap with an explanation, including pending proposal IDs, rejection reasons, unresolved ambiguity or missing-information text, stale reasons, or why no safe proposal is available. If proposal data is unreadable or invalid, coverage still reports criteria coverage with a proposal data error instead of failing the verification report. Coverage is included in `verify show` and in both JSON and Markdown verification reports. Completed runs mark remaining pending proposals stale in coverage because they can no longer be accepted.

### Integration and security

Accepted proposals become ordinary checks in `plan.json`. They use the existing execution, permission, evidence, verdict, report, and completion rules:

- Every accepted project-test, browser, or managed-server check needs fresh permission in each `verify run`. Permissions are never stored in plans or proposal files and are never transferred from another run.
- Accepted checks create fresh evidence in the current run. Evidence from earlier runs or proposals is never reused.
- Pending, rejected, stale, and even tampered proposal metadata do not affect verdicts, evidence, or completion. `verify completion` remains read-only and strict and never reads proposal metadata.
- Proposals never approve requirements automatically. Requirement approval stays a separate human action.
- Model output and included project-file content are untrusted data. The system prompt marks them as untrusted, all model proposals pass local validation, and unsafe paths, recipes, test IDs, or methods are rejected.
- Existing Stage 6.1–6.5 configurations, plans, runs, evidence, permissions, and verdict behavior are preserved.

### Backward compatibility and limitations

- Existing configurations without `verificationAuthoring` work without changes. Existing runs without `proposals.json` show coverage with no proposals and normal manual-review or executable categories.
- Proposal history and context metadata are local files under `.agent-qa/verification-runs/`, which is ignored by `.gitignore` like other verification run data.
- Context redaction uses the existing pattern-based secret filter. It reduces accidental secret exposure but cannot guarantee that every sensitive value is detected. Review the printed context preview before sending project files to a provider, especially a cloud provider.
- The prompt asks the model to stay within the supplied catalog and supported methods. Local validators enforce the final outcome; omitted criteria stay in manual review with a coverage gap.
- AI authoring can propose checks only for criteria currently assigned to `manual-review` with no material unresolved scope. It never edits application code, writes project test files, runs proposed checks, or resolves requirement ambiguity.
- Browser proposals require a valid local `browser.baseUrl` in `plan.json` before acceptance. File-inspection proposals require the checked file to exist as a safe regular project file.
- Coverage is advisory metadata about the plan and proposals. It does not change verdicts or completion rules. A completely covered plan can still fail or need review when checks run.

### Testing verification authoring

`test/authoring.test.js` covers configuration, API key handling, safe context collection, secret redaction, unsafe include paths, size limits and truncation, cloud warnings and `--allow-cloud`, provider schema usage, proposal validation, rejection reasons and redaction, human review, stale proposals, regeneration, browser base URL requirements, provider failures, coverage categories and gaps, report and `verify show` coverage, fresh permissions and evidence, and confirmation that unaccepted or tampered proposals cannot affect verdicts or completion. Mock Ollama and Gemini HTTP servers on localhost provide offline provider responses; the default suite makes no external network calls. Existing real Playwright tests remain skipped when Playwright is not installed.

## Multi-Agent Integration Parity (Stage 8)

Stage 8 brings Claude Code, OpenAI Codex, Cursor, Gemini CLI, and Google Antigravity to one shared integration model while preserving each agent's real hook events, payload fields, and installation paths.

### Capabilities

| Agent | ID | Prompt source | Prompt ID field | Turn end | Session end | Capture timing | Activation |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `claude-code` | `UserPromptSubmit` (`prompt`) | `prompt_id` | `Stop` | `SessionEnd` | Prompt submit | Project settings and hooks load automatically. |
| OpenAI Codex | `openai-codex` | `UserPromptSubmit` (`prompt`) | none (`turn_id` used for dedupe) | `Stop` | `SessionEnd` | Prompt submit | Trust project hooks in `/hooks`; run Codex from the project root. |
| Cursor | `cursor` | `beforeSubmitPrompt` (`prompt`) | `generation_id` | `stop` | `sessionEnd` | Prompt submit | Workspace trust is required. |
| Gemini CLI | `gemini-cli` | `BeforeAgent` (`prompt`) | none | `AfterAgent` | `SessionEnd` | Prompt submit | Review the first-run project hook warning. |
| Google Antigravity | `google-antigravity` | `PreInvocation` (`lastUserInput`) | none | `Stop` only when `fullyIdle: true` | none | Model invocation | Workspace trust is required; Restricted Mode blocks workspace hooks. |

Agent QA records only these documented events. It does not add prompt IDs, turn IDs, session IDs, or session-end events when the agent does not supply them. Shared logic handles task creation, follow-ups, dedupe, task status, events, locking, and output formatting; each adapter supplies only its event and payload mapping, output protocol, storage paths, and capability metadata.

### Project-root and task safety

- An installed hook derives its project root from its own script path (three levels below the project root) and writes task and event files only under that root. Payload `cwd`, environment markers, and workspace fields are stored as event context only and cannot redirect writes.
- Empty, malformed, or unsupported hook payloads write no task or event. Invalid hook events do not block the coding agent.
- Hook scripts never print prompts to stdout or stderr. Cursor, Antigravity, Gemini CLI, Claude Code, and Codex receive the minimal output each hook protocol expects.
- Existing task and event schema versions and file locations are unchanged.

### Agent-neutral verification and offline cross-agent tests

The verification engine (`src/verification/`) has no integration imports and does not branch on agent ID. Requirements, plans, verdicts, completion checks, and reports use only the captured task content and project state.

`test/agent-parity.test.js` covers the shared capability model, opt-in setup, status and doctor, migration of legacy configs and hook scripts for all five agents, project-root write safety, malformed payload handling, Antigravity idle and dedupe rules, ID-less dedupe, init detection, and a shared offline end-to-end flow for all five agents. The end-to-end test runs the same prompt, requirements, plan, execution, and completion assertions for every agent with a local mock Ollama server and asserts identical verdicts. The default test suite stays offline.

### Optional real-agent smoke tests

`test/real-agents.test.js` contains one opt-in smoke test for each agent. These tests are skipped by default and make no vendor calls unless enabled. Set `AGENT_QA_REAL_AGENT_SMOKE=1` and the matching command variable to a JSON array that invokes the real agent and includes `{prompt}`. `{cwd}` is also replaced with the temporary project path.

```sh
export AGENT_QA_REAL_AGENT_SMOKE=1
export AGENT_QA_REAL_SMOKE_CLAUDE_CODE_COMMAND='["claude", "-p", "{prompt}"]'
npm test -- test/real-agents.test.js
```

Command variables:

- Claude Code: `AGENT_QA_REAL_SMOKE_CLAUDE_CODE_COMMAND`
- OpenAI Codex: `AGENT_QA_REAL_SMOKE_OPENAI_CODEX_COMMAND`
- Cursor: `AGENT_QA_REAL_SMOKE_CURSOR_COMMAND`
- Gemini CLI: `AGENT_QA_REAL_SMOKE_GEMINI_CLI_COMMAND`
- Google Antigravity: `AGENT_QA_REAL_SMOKE_GOOGLE_ANTIGRAVITY_COMMAND`

Agent commands must be installed, authenticated, and allowed to run noninteractively in a temporary project. On Windows, use a direct `.exe` or a command array such as `["cmd", "/c", "claude", "-p", "{prompt}"]` if a `.cmd` shim is needed. The smoke test runs `agent-qa setup --agent <name> --enable-prompt-capture --json`, invokes the configured command with a unique prompt, and checks that a task with the matching agent ID and prompt was captured. Hook trust may require a one-time interactive approval before automated runs work.

Cursor and Antigravity are normally editor-hosted, and Antigravity has no session-end event. If no noninteractive command is available, use this manual smoke checklist:

1. In a disposable project, run `agent-qa setup --agent "<agent name>" --enable-prompt-capture` and trust the project hooks in the agent UI.
2. Start the agent from the project root and send a unique prompt. End the turn. Send a different follow-up in the same session, then close or end the session if the agent has that event.
3. Run `agent-qa tasks status` and `agent-qa tasks list`. Check that one task exists with the correct agent ID, original prompt, and follow-up, and no assistant response or transcript.
4. Run `agent-qa integrations doctor --json` and check the activation notes and hook status.
5. Generate requirements, approve them, plan, run, and check completion with `agent-qa verify completion <task-id> --json`.
6. For Antigravity, confirm repeated `PreInvocation` calls in one turn do not create duplicate follow-ups and that `Stop` records `agent.turn-end` only when `fullyIdle` is true.

### Migration and compatibility

- Existing configs without `codingAgent.id` keep working by name or alias. `agent-qa setup` migrates the ID in place.
- Existing installed hook scripts from earlier versions are reported as `state: "outdated"` and are still self-tested to determine working state. `agent-qa setup` or `agent-qa integrations install` replaces the script with the shared runtime version without changing hook event names or install paths.
- Existing settings, custom hooks, tasks, events, requirements, and verification runs are preserved.
- `agent-qa integrations status` keeps its existing human and exit behavior; `--json` adds machine-readable output. `agent-qa integrations doctor` exits nonzero on errors and treats disabled prompt capture as a warning.
- `src/verification/` remains independent of all agent integrations.

### Stage 8 limitations

- Real-agent validation is not part of the default test suite. Without installed and authenticated vendor agents, the optional smoke tests are skipped; run them or the manual checklist in your environment to validate a real agent.
- Gemini CLI and Antigravity provide no prompt or turn ID, so identical consecutive prompt text cannot be distinguished from a repeated hook event before session end.
- Antigravity captures at model invocation and has no session-end event. A submitted prompt that never invokes a model is not captured automatically; `agent-qa tasks add` remains the fallback.
- Hook scripts write inside the project that contains the installed script. Moving only the `.agent-qa` folder or invoking an installed script from another project does not retarget it.
- No runtime dependencies were added.
