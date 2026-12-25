# End-to-end verification workflow

This guide verifies the demo app from a developer request to a completion result. It uses file inspection, a project test, and optional browser checks. The steps use a disposable copy so the example files stay clean.

## 1. Make a disposable copy

Copy the demo app to a temporary folder and enter it. On a POSIX shell:

```sh
cp -R examples/demo-login-app /tmp/veriqo-demo-login
cd /tmp/veriqo-demo-login
```

In PowerShell:

```powershell
Copy-Item -Recurse examples/demo-login-app $env:TEMP\veriqo-demo-login
Set-Location $env:TEMP\veriqo-demo-login
```

Confirm that the demo works before you add Veriqo state:

```sh
npm test
```

## 2. Set up Veriqo

Run:

```sh
veriqo setup --agent "Claude Code" --server-command "npm start" --enable-prompt-capture
```

`setup` creates `.agent-qa/`, writes the configuration, installs the Claude Code hooks, and runs the hook self-test. Trust the project hooks when Claude Code first loads them.

If you do not use Claude Code, use a custom agent instead:

```sh
veriqo setup --agent "My Custom Agent" --server-command "npm start" --enable-prompt-capture
```

## 3. Create a task

Send this prompt through Claude Code from the project root:

```text
Build a demo login page with an email address field and a password field. Show the message "Authentication is not configured in this demo." when the form is submitted. Add a forgot-password link. Keep the project name veriqo-demo-login-app.
```

Then run:

```sh
veriqo tasks status
veriqo tasks list
```

Copy the task ID from `tasks list`.

You can use the same task without an agent. Add the prompt manually:

```sh
veriqo tasks add --agent "Claude Code" --session demo-session "Build a demo login page with an email address field and a password field. Show the message \"Authentication is not configured in this demo.\" when the form is submitted. Add a forgot-password link. Keep the project name veriqo-demo-login-app."
```

Then copy the printed task ID. In the examples below, replace `<task-id>` with that ID.

## 4. Extract and approve requirements

Use local Ollama:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
veriqo requirements generate <task-id>
```

Or use Google Gemini after you set `GEMINI_API_KEY` in your environment:

```sh
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
veriqo requirements generate <task-id>
```

The generated file is a draft:

```text
.agent-qa/requirements/<task-id>.v1.json
```

Open the file and review it. For this workflow, use two executable requirements for the offline path:

- One requirement with a static file criterion such as ``The file `package.json` contains "veriqo-demo-login-app".`` The planner assigns file inspection.
- One requirement with a runtime criterion such as `The login page tests pass.` The planner assigns manual review. You will map the demo test in step 6.

Optional browser requirements can be added and approved separately. Examples:

- `The login page shows the sign-in heading, email field, password field, and forgot-password link.`
- `Submitting synthetic credentials shows the demo status message.`

If you use browser requirements, you must install Playwright and Chromium as shown in the [browser workflow](browser-verification.md). Without them, browser checks get `NOT TESTED` and completion cannot be `COMPLETE`.

Edit the JSON file if needed. Then validate and approve it:

```sh
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
veriqo requirements status <task-id>
```

Approval writes `<task-id>.v1.approval.json` with a hash of the exact file content. Any later edit breaks the approval hash. Approve the set again if you edit it.

## 5. Create a verification plan

Run:

```sh
veriqo verify discover
veriqo verify plan <task-id>
```

`verify discover` lists the demo test commands. The Node test file candidate looks like this:

```text
[TEST-0003] node --test test/login.test.js
```

Your candidate ID can differ. Use the ID from your own output. `verify plan` prints a new run ID such as `run-...`. Replace `<run-id>` below with that ID.

## 6. Map the project test

Open `.agent-qa/verification-runs/<run-id>/plan.json`. Find the requirement whose criterion is `The login page tests pass.` and use its requirement ID, such as `REQ-002`.

Map the Node test file candidate to criterion 1:

```sh
veriqo verify map <run-id> REQ-002 1 <test-id>
```

Use your actual requirement ID and the Node test file candidate ID from `verify discover`. The command updates the plan and prints the check ID, such as `CHK-001`.

Check the plan before execution:

```sh
veriqo verify show <run-id>
```

The plan now shows the file-inspection check, the project-test command, and all criteria that still need manual review.

## 7. Optional: add browser checks

Skip this step if you do not have a browser requirement or Playwright. The test in step 8 runs without Playwright.

Install Playwright and Chromium in the disposable demo folder:

```sh
npm install --save-dev playwright
npx playwright install chromium
```

Open `.agent-qa/verification-runs/<run-id>/plan.json` and set `browser.baseUrl`:

```json
{
  "browser": {
    "engine": "playwright",
    "browser": "chromium",
    "server": { "mode": "existing" },
    "baseUrl": "http://127.0.0.1:4173/",
    "timeoutMs": 30000
  }
}
```

This JSON shows only the `browser` section. Keep the rest of `plan.json` unchanged. Set `server.mode` to `"managed"` with `readinessTimeoutMs` if you want Veriqo to run `developmentServer.command` instead of starting the app yourself.

Map the recipes to the browser criteria. The criterion number starts at 1. The following example assumes `REQ-003` has the display criterion and `REQ-004` has the submit criterion:

```sh
veriqo verify browser map <run-id> REQ-003 1 recipes/login-page.json
veriqo verify browser map <run-id> REQ-003 1 recipes/email-field.json
veriqo verify browser map <run-id> REQ-003 1 recipes/password-field.json
veriqo verify browser map <run-id> REQ-003 1 recipes/forgot-password-link.json
veriqo verify browser map <run-id> REQ-004 1 recipes/login-submit.json
```

Each command adds one check to the same criterion. Review the URLs, actions, assertions, and timeout:

```sh
veriqo verify show <run-id>
```

For existing-server mode, start the app in another terminal before you run verification:

```sh
npm start
```

For managed-server mode, do not start it. Veriqo starts `npm start` after permission, waits for `http://127.0.0.1:4173/`, and stops the process tree it started.

## 8. Run and review verification

Run:

```sh
veriqo verify run <run-id>
```

Approve each project-test prompt with `y` or `yes`. For browser checks, approve the browser prompt. In managed-server mode, approve the server prompt first. Permission applies only to this run.

For automation, grant specific checks on the command line:

```sh
veriqo verify run <run-id> --allow-test CHK-001 --allow-browser CHK-002 --allow-server
```

Use the check IDs from `verify show` and `verify map`. Do not add `--allow-browser` or `--allow-server` if you did not map browser checks.

Review the result:

```sh
veriqo verify show <run-id>
```

The reports are here:

```text
.agent-qa/reports/<run-id>.json
.agent-qa/reports/<run-id>.md
```

The offline path can get `PASS` when the file fact is true and every test in `test/login.test.js` passes. The login test file has four passing tests. A failed assertion, timeout, skipped test, or unsupported test output gives a different result as described in [Verification reference](../verification.md).

## 9. Check completion

Run:

```sh
veriqo verify completion <task-id>
```

`COMPLETE` means:

- Every approved requirement has a `PASS` verdict.
- Every acceptance criterion has direct passing evidence.
- No blocking ambiguity or manual-review item remains.
- Evidence files and hashes are valid.
- The project workspace is unchanged since the run.

If you edited project files after the run, completion returns `NEEDS REVIEW`. Use the [completion and re-verification workflow](completion-and-reverification.md) to create a fresh run.

## 10. Inspect stored records

```text
.agent-qa/verification-runs/<run-id>/requirements.snapshot.json
.agent-qa/verification-runs/<run-id>/plan.json
.agent-qa/verification-runs/<run-id>/verdicts.json
.agent-qa/verification-runs/<run-id>/context.json
.agent-qa/evidence/<run-id>/index.json
.agent-qa/reports/<run-id>.md
```

Do not commit `.agent-qa/` state. It can contain prompts, requirements, file snippets, and screenshots.
