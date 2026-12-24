# Configuration

Veriqo stores project configuration in `.agent-qa/config.json`. Setup creates it. Commands update only the fields they own and keep other fields and existing local state.

## Example configuration

This example shows all optional sections after setup, provider configuration, and authoring configuration:

```json
{
  "schemaVersion": 1,
  "project": {
    "name": "demo-login-app",
    "root": "/path/to/demo-login-app",
    "setup": {
      "languages": ["JavaScript"],
      "manifests": ["package.json"],
      "packageManager": "npm",
      "scripts": {
        "start": "node server.js",
        "test": "node --test",
        "test:login": "node --test test/login.test.js"
      }
    }
  },
  "codingAgent": {
    "name": "Claude Code",
    "id": "claude-code",
    "source": "user"
  },
  "developmentServer": {
    "command": "npm start",
    "source": "user"
  },
  "promptCapture": {
    "enabled": true
  },
  "requirementsExtraction": {
    "provider": "ollama",
    "model": "qwen2.5-coder:7b",
    "providers": {
      "ollama": {
        "endpoint": "http://localhost:11434"
      }
    }
  },
  "verificationAuthoring": {
    "provider": "ollama",
    "model": "qwen2.5-coder:7b",
    "providers": {
      "ollama": {
        "endpoint": "http://localhost:11434"
      }
    }
  }
}
```

The root path is local to the machine. Do not copy another machine's configuration. Each project needs its own `.agent-qa/` state.

## Fields

| Field | Values | Written by |
| --- | --- | --- |
| `schemaVersion` | `1` | `init` and `setup` |
| `project.name` | Detected package or folder name | `init` and `setup` |
| `project.root` | Absolute project folder at setup time | `init` and `setup` |
| `project.setup` | Detected `languages`, `manifests`, `packageManager`, and `scripts` | `init` and `setup` |
| `codingAgent.name` | Agent display name | `init`, `setup --agent` |
| `codingAgent.id` | Canonical integration ID, when matched | `init`, `setup --agent` |
| `codingAgent.source` | `detected` or `user` | `init`, `setup --agent` |
| `developmentServer.command` | Null or a safe local start command | `init`, `setup --server-command` |
| `developmentServer.source` | `detected`, `user`, or `not provided` | `init`, `setup --server-command` |
| `promptCapture.enabled` | Boolean. Missing means disabled. | `setup --enable-prompt-capture`, `tasks enable`, `tasks disable` |
| `requirementsExtraction.provider` | `ollama` or `gemini` | `requirements configure` |
| `requirementsExtraction.model` | Provider model name | `requirements configure` |
| `requirementsExtraction.providers.<id>.endpoint` | Provider base URL | `requirements configure` |
| `verificationAuthoring.provider` | `ollama` or `gemini` | `verify author configure` |
| `verificationAuthoring.model` | Provider model name | `verify author configure` |
| `verificationAuthoring.providers.<id>.endpoint` | Provider base URL | `verify author configure` |

Provider settings are kept separately per provider ID. For example, changing from Ollama to Gemini keeps a custom Ollama endpoint for later use.

## Project detection

`init` and `setup` detect:

- `package.json` for JavaScript and npm/pnpm/yarn/bun.
- `pyproject.toml` and `requirements.txt` for Python.
- `Cargo.toml`, `go.mod`, `composer.json`, and `Gemfile` for Rust, Go, PHP, and Ruby.

Server command suggestions come from package script names that equal `dev`, `develop`, `serve`, `server`, `start`, or `preview`, or that start with one of those names followed by a colon, such as `dev:web` or `preview:api`. Matching is case-insensitive. Setup does not run them.

## Provider configuration

Show the current requirement extraction setting:

```sh
veriqo requirements configure
veriqo requirements configure --json
```

Set Ollama:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
```

Set a custom Ollama endpoint:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b --endpoint http://127.0.0.1:11434
```

Set Gemini:

```sh
export GEMINI_API_KEY="your-api-key"
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
```

With Gemini, set `GEMINI_API_KEY` in your environment before this command. The environment variable is not read from `.env` files. Veriqo does not manage `.env` files.

Authoring has a separate setting:

```sh
veriqo verify author configure --provider ollama --model qwen2.5-coder:7b
veriqo verify author configure
```

Endpoint rules:

- Only `http://` and `https://` URLs are accepted.
- Credentials, query strings, and fragments are rejected.
- Invalid URLs are reported as `INVALID_ENDPOINT` without echoing secrets.
- Configured endpoints are normalized without a trailing slash where the provider requires it.
- The default Ollama endpoint is `http://localhost:11434`.
- The default Gemini endpoint is `https://generativelanguage.googleapis.com/v1beta`.
- The default Gemini model is `gemini-3.5-flash-lite`.
- A non-local Ollama endpoint or a non-default Gemini host/address prints a warning because prompts or authoring context will go to that server.
- For verification authoring, Gemini always requires `--allow-cloud`. A local Ollama endpoint on `localhost`, `127.0.0.1`, or `::1` does not require `--allow-cloud`, even when you use a custom URL. A non-local Ollama endpoint requires `--allow-cloud`.
- `--api-key` is not a supported option. It fails with a hint that credentials are not stored. Never put API keys in configuration or command options.

## Environment variables

| Variable | Use |
| --- | --- |
| `GEMINI_API_KEY` | Gemini API key for requirement extraction and authoring. Read only from the process environment. |
| `PORT` | Optional port for the demo app. Not read by Veriqo. |

Veriqo does not load `.env` files and does not manage `.env` files. Export variables in your shell or configure them in your operating system or process manager.

Project test checks get a minimal environment allowlist plus names chosen with `verify map --env <NAME>`. Values of allowed variables are passed to the test process but not stored in the plan, evidence, or reports. Managed server checks get the minimal allowlist only and no custom values.

## Local state layout

```text
.agent-qa/config.json
.agent-qa/.gitignore
.agent-qa/tasks/
.agent-qa/events/
.agent-qa/requirements/
.agent-qa/verification-runs/
.agent-qa/evidence/
.agent-qa/reports/
```

`.agent-qa/.gitignore` contains:

```text
# Veriqo local state can contain private prompts, requirements, and evidence.
# Keep this file under version control and leave all other local state untracked.
*
!.gitignore
```

Keep `.agent-qa/.gitignore` in version control. All other files under `.agent-qa/` are local state and should stay untracked. Veriqo does not edit your root `.gitignore` and does not manage `.env` files.

## Agent settings files

Integrations change project-local agent configuration:

- `.claude/settings.json` and `.claude/hooks/agent-qa-claude-code.mjs`
- `.codex/hooks.json` and `.codex/hooks/agent-qa-codex.mjs`
- `.cursor/hooks.json` and `.cursor/hooks/agent-qa-cursor.mjs`
- `.gemini/settings.json` and `.gemini/hooks/agent-qa-gemini-cli.mjs`
- `.agents/hooks.json` and `.agents/hooks/agent-qa-antigravity.mjs`

See [Integrations](integrations.md) for exact paths and removal rules.

## Configuration safety

- All Veriqo files are read through safe storage checks. Symbolic links, junctions, hard links, paths outside the project, and non-regular files are rejected.
- `.agent-qa` and its managed folders must be real directories inside the project.
- Writes are atomic where supported. Data can be written safely with local temporary files and locks. See [Security and privacy](security-and-privacy.md) for limits.
- Unknown extra fields are kept when commands update known sections.
- `veriqo doctor` checks configuration schema, structure, root, provider settings, storage layout, and links without changing files.
