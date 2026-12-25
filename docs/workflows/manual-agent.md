# Manual agent workflow

Use this workflow when you have no supported coding agent, no prompt hooks, or no automatic capture. Veriqo still works. It records prompts manually and uses the same requirement, verification, and completion flow.

## 1. Initialize without a dedicated integration

Run:

```sh
veriqo setup --agent "My Custom Agent"
```

This saves the custom agent name in `.agent-qa/config.json`, creates the local folders, and skips hook installation. No integration error occurs. `veriqo integrations status` reports that no dedicated integration exists.

If the project is already initialized, you can change the saved agent:

```sh
veriqo setup --agent "My Custom Agent"
```

Existing configuration fields are kept except for the coding agent entry. Existing tasks, requirements, and runs stay unchanged.

## 2. Add prompts manually

Add an original request:

```sh
veriqo tasks add --agent "My Custom Agent" --session manual-demo "Build a login page with an email field and a password field."
```

Add a follow-up in the same session:

```sh
veriqo tasks add --agent "My Custom Agent" --session manual-demo "Add a forgot-password link."
```

Use standard input for a long or multi-line prompt:

```sh
veriqo tasks add --agent "My Custom Agent" --session manual-demo < prompt.txt
```

In PowerShell, `<` is not a redirection operator for native commands. Pipe the file content instead. `TrimEnd()` removes the line ending so the stored prompt matches the file text:

```powershell
(Get-Content prompt.txt -Raw).TrimEnd() | veriqo tasks add --agent "My Custom Agent" --session manual-demo
```

Use `--` before prompt text that starts with a dash:

```sh
veriqo tasks add --agent "My Custom Agent" -- "- make the first field optional"
```

To use the agent saved in configuration, omit `--agent`. To use the default manual name, omit both `--agent` and `--session`:

```sh
veriqo tasks add "Check that the README file exists."
```

Check the saved task:

```sh
veriqo tasks list
veriqo tasks show <task-id>
```

Manual capture works whether prompt capture is enabled or disabled. Enabling capture only controls automatic hook events.

## 3. Continue with requirements and verification

Configure a provider:

```sh
veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
```

Or use Gemini after you set `GEMINI_API_KEY`:

```sh
veriqo requirements configure --provider gemini --model gemini-3.5-flash-lite
```

Then run the normal flow:

```sh
veriqo requirements generate <task-id>
veriqo requirements show <task-id>
veriqo requirements validate <task-id>
veriqo requirements approve <task-id>
veriqo verify plan <task-id>
veriqo verify run <run-id>
veriqo verify completion <task-id>
```

You can edit `.agent-qa/requirements/<task-id>.v1.json` before approval. The file stores the prompt ID from the manual task, so `requirements validate` checks traceability to that prompt.

## Custom agents and report labels

- Manual tasks use the agent name or ID that you pass to `tasks add`.
- If you pass a supported agent alias, Veriqo stores the canonical ID and display name.
- Each task keeps the agent from the time it was captured. It does not change later if you change the saved agent.

## Hooks and privacy

- No hooks or settings files are created for a custom agent.
- Manual prompts are stored locally in `.agent-qa/tasks/`.
- Do not pass API keys or private credentials in prompt text.
- Veriqo does not store assistant responses in manual mode.

## Related pages

- [Quickstart](../quickstart.md)
- [Core concepts](../concepts.md)
- [End-to-end verification workflow](end-to-end.md)
- [Troubleshooting](../troubleshooting.md)
