# Guidance for coding agents

Veriqo is an open-source verification tool. Coding agents may help with changes to this repository.

- Follow the existing small-module design and native ESM style.
- Keep the verification engine independent of coding-agent integrations.
- Preserve existing task, event, requirement, plan, evidence, and report formats unless the change includes a migration and tests.
- Preserve the legacy `.agent-qa` storage path and installed `agent-qa-*` hook names for compatibility.
- Do not add runtime dependencies.
- Keep prompt capture opt-in, file writes inside the intended project, and execution permission checks explicit.
- Run `npm run build` and `npm test` before handoff.
- Keep default tests offline. Do not claim real-agent or browser validation unless it was run.
- Never commit local `.agent-qa/` data, prompts, evidence, API keys, or personal machine paths.
- Add regression tests for behavior changes and keep documentation accurate.
