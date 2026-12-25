# Browser verification workflow

Browser verification opens a local web app with Playwright and Chromium, runs a reviewed JSON recipe, and saves evidence and screenshots. Playwright is optional. Veriqo loads it only for a browser check and never installs it automatically.

## 1. Install Playwright and Chromium

Install them in the project where you run Veriqo:

```sh
npm install --save-dev playwright
npx playwright install chromium
```

Veriqo looks for `playwright` in the target project folder first, then in its own module location. If Playwright or Chromium is missing, the browser check gets `NOT TESTED` and records setup instructions. Other methods do not load Playwright.

## 2. Choose a server mode

Every plan has a `browser` section. The demo defaults to existing-server mode:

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

This JSON shows only the `browser` section of `plan.json`.

### Existing server mode

- Start the local app yourself.
- Veriqo connects to `browser.baseUrl`.
- Veriqo does not run `developmentServer.command`.
- Veriqo does not stop your server.

Start the demo app in another terminal:

```sh
cd examples/demo-login-app
npm start
```

### Managed server mode

Veriqo starts one configured command from `.agent-qa/config.json`, waits for `browser.baseUrl` to respond, runs browser checks, and stops only the process tree it started.

Set the command when you initialize the demo copy:

```sh
veriqo setup --agent "Claude Code" --server-command "npm start" --enable-prompt-capture
```

Or edit the configuration:

```json
{
  "developmentServer": {
    "command": "npm start",
    "source": "user"
  }
}
```

Set the plan to managed mode:

```json
{
  "browser": {
    "engine": "playwright",
    "browser": "chromium",
    "server": { "mode": "managed", "readinessTimeoutMs": 30000 },
    "baseUrl": "http://127.0.0.1:4173/",
    "timeoutMs": 30000
  }
}
```

For managed mode, do not start the app manually. A managed server runs once per verification run and only when at least one browser check is mapped and `server.mode` is `"managed"`.

## 3. Set and validate the base URL

`browser.baseUrl` must use `http://` or `https://` and host `localhost`, `127.0.0.1`, or `::1`. It must contain only the root path `/`, with no query, hash, or credentials. Examples:

```text
http://127.0.0.1:4173/
http://localhost:3000/
http://[::1]:5173/
```

`browser.timeoutMs` must be 1000 to 120000. The default is 30000. For managed mode, `readinessTimeoutMs` must also be 1000 to 120000. The default is 30000.

## 4. Write and validate recipes

Map a JSON recipe to one criterion:

```sh
veriqo verify browser map <run-id> REQ-003 1 recipes/login-page.json
```

The recipe file contains only a `steps` array. It must be 64 KiB or smaller and have 1 to 30 steps. The first step must be `goto` with a local path. Every recipe needs at least one direct assertion.

Allowed actions:

- `goto`: local `path`.
- `fill`: `locator`, `value`, optional boolean `sensitive`.
- `click`: `locator`.
- `select-option`: `locator`, `values` array of 1 to 10 strings.
- `check` and `uncheck`: `locator`.

Allowed assertions:

- `expect-visible` and `expect-hidden`: `locator`.
- `expect-text`: `locator`, `text`, optional boolean `exact`.
- `expect-value`: `locator`, `value`.
- `expect-url`: local `path`.

Locators use exactly one semantic kind: `role`, `label`, `placeholder`, `text`, `altText`, `title`, or `testId`. A role locator may include `name` and `exact`. Other text kinds except `testId` may include `exact`. CSS selectors, XPath, raw selectors, JavaScript, `eval`, file URLs, uploads, and downloads are rejected.

The demo recipes are in `examples/demo-login-app/recipes/`:

| Recipe | What it checks |
| --- | --- |
| `login-page.json` | The sign-in heading is visible and the root URL stays active. |
| `email-field.json` | The email field and sign-in button are visible. |
| `password-field.json` | The password field is visible. |
| `forgot-password-link.json` | The forgot-password link is visible. |
| `login-submit.json` | Synthetic email and password submit the form and show the demo message. |

Mapping a recipe changes the criterion to `browser`. If the criterion had file inspection, manual review, or project-test checks, those checks are removed for that criterion. You can map more than one recipe to the same criterion. Each additional recipe adds a check.

Use `--timeout <ms>` to set the check timeout. `--json` prints JSON. Review mapped checks with:

```sh
veriqo verify show <run-id>
```

## 5. Grant permission and run

Review the plan:

```sh
veriqo verify show <run-id>
```

Run:

```sh
veriqo verify run <run-id>
```

In managed mode, approve the server prompt first. The prompt shows the command, executable, arguments, working directory, environment names, base URL, readiness timeout, and affected browser checks.

Before each browser check, the prompt shows the requirement, criterion, URL, ordered actions and assertions, synthetic test data, and timeout. Only `y` or `yes` grants permission. A denial runs no browser actions and gives the affected requirement `NOT TESTED`.

For automation:

```sh
veriqo verify run <run-id> --allow-browser CHK-001 --allow-server
```

Use `--allow-server` only for a managed server check. Permission is not saved to project configuration, the plan, or earlier runs.

## 6. Managed server rules

The configured command must be a simple executable name and arguments. For example:

```text
npm start
node server.js --port 4173
```

Veriqo rejects:

- Shell operators and substitution characters.
- Newlines and unmatched quotes.
- Paths as the executable.
- Shell hosts such as `cmd`, `powershell`, `pwsh`, `bash`, and `sh`.
- Inline code flags such as `node -e` and `python -c`.
- More than 30 arguments or a command longer than 500 characters.

On Windows, `.cmd` and `.bat` shims run through `cmd.exe /d /s /c` with `shell: false`. On macOS and Linux, the command runs directly with `shell: false`. The managed server uses the minimal environment allowlist. It does not receive API keys or arbitrary environment variables. A server that needs extra settings must read them from a local mechanism that does not rely on Veriqo passing secrets.

Before starting, Veriqo checks whether the base URL already has a listener. If it does, Veriqo does not start or stop that process. Browser checks get `NOT TESTED`. Use existing-server mode or a free port.

Readiness means the base URL returned an HTTP response. It does not prove the app is healthy. Veriqo stops only the process tree it started. Server output and error logs are captured up to 16 KiB per stream, redacted, and saved in ignored evidence.

## 7. Recipe security

- Only local origins `localhost`, `127.0.0.1`, and `::1` are allowed.
- Navigation must stay on the approved local origin. External requests and redirects are blocked.
- Downloads, uploads, file URLs, popups, new tabs, and disallowed URL schemes are blocked.
- Each check uses a fresh browser context. Service workers are blocked.
- Use synthetic test data only. Do not put real credentials or private data in a recipe.
- Password-like fills and detected password fields are masked in screenshots.
- Veriqo does not save cookies, storage contents, or password field values.
- Secrets in recipe fields marked `"sensitive": true` are redacted from saved evidence. The permission prompt still shows them so you can review them.

Limits include: 30 steps, 64 KiB recipe size, 4000-character page-text snippet, 1000-character evidence text fields, 5 MiB screenshot limit, 50 error entries, 180-second total limit per check, 30 server arguments, 500-character server command, 16 KiB per server log stream, and a 1 to 120 second server readiness timeout.

These controls reduce risk. Browser checks and managed servers still run with your operating system permissions. This is not a security sandbox.

## 8. Evidence and verdicts

Browser evidence records the URL and page title, ordered actions, assertion outcomes with expected and observed values, a page-text snippet, console errors, uncaught page errors, failed requests, HTTP error responses, blocked requests, policy violations, permission, timestamps, screenshot references, and server status when used.

Screenshots are saved in `.agent-qa/evidence/<run-id>/` with SHA-256 hashes. A screenshot alone never gives `PASS`.

Managed runs also write a `development-server` evidence item with command details, permission, readiness, process exit, cleanup, redacted logs, and errors.

Verdicts:

- `PASS`: all browser assertions pass and there are no unexpected browser errors, failed requests, blocked requests, HTTP error responses, or incomplete evidence. A managed server must become ready and stop cleanly. Blocking scope questions still prevent `PASS`.
- `FAIL`: a direct assertion shows missing or incorrect behavior.
- `NEEDS REVIEW`: timeout, ambiguous selector, browser error, failed request, HTTP error, blocked request, incomplete evidence, screenshot failure, server start failure, early exit, readiness timeout, or cleanup failure.
- `NOT TESTED`: denied browser or server permission, Playwright or Chromium missing, missing or unsafe server command, missing executable, port already in use, or an unusable recipe.

## 9. Run the demo browser checks

Use a disposable copy of the demo app. Set `browser.baseUrl` to `http://127.0.0.1:4173/`. For existing mode, start `npm start` in another terminal. For managed mode, set `server.mode` to `"managed"` and let Veriqo start `npm start`.

Map the recipes:

```sh
veriqo verify browser map <run-id> REQ-003 1 recipes/login-page.json
veriqo verify browser map <run-id> REQ-003 1 recipes/email-field.json
veriqo verify browser map <run-id> REQ-003 1 recipes/password-field.json
veriqo verify browser map <run-id> REQ-003 1 recipes/forgot-password-link.json
veriqo verify browser map <run-id> REQ-004 1 recipes/login-submit.json
```

Review and run:

```sh
veriqo verify show <run-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

With all recipes approved and passing, the browser requirements can get `PASS`. If Playwright is not installed, the run records `NOT TESTED` and completion cannot be `COMPLETE`.

## 10. Limits

- Chromium is the only supported browser.
- Recipes use semantic locators only.
- Existing mode assumes you started the app.
- Managed mode runs one command from the project root. Monorepo packages, environment variable files, multiple servers, and custom shutdown hooks are not supported.
- Server readiness does not prove app health.
- Automatic recipe generation is not implemented. Use the authoring workflow to draft a proposal for review.
- Long text, errors, logs, and network events are truncated at the documented limits.
- Real-browser test files in this project skip by default when Playwright or Chromium is unavailable. Required CI runs them with required mode, which fails when tools are missing and verifies both tests execute with no skips.
