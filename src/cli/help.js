export const helpText = `Usage: veriqo [options]

Commands:
  init                       Set up Veriqo in the current project
  setup [options]            Initialize, install hooks, and configure prompt capture
  doctor [--agent <name>] [--json]
                             Check project, storage, providers, and integrations (read-only)
  integrations list [--json] List supported coding agent integrations
  integrations status [agent] [--json]
                             Check integration installation status
  integrations doctor [agent] [--json]
                             Check integration health and report problems
  integrations install [agent] [--json]
                             Install the integration for a coding agent
  integrations remove [agent] [--json]
                             Remove the integration for a coding agent
  tasks enable|disable       Enable or disable original prompt capture
  tasks status               Show prompt capture status
  tasks list                 List captured tasks
  tasks show <id>            Show a captured task
  tasks add [options] <text> Add a prompt manually (manual fallback)
  requirements configure [options]
                             Configure the AI provider and model
  requirements generate <task-id>
                             Extract requirements from a captured task
  requirements list         List generated requirement sets
  requirements show <task-id>
                             Show the latest requirement set
  requirements validate <task-id>
                             Validate a saved requirement set
  requirements approve <task-id>
                             Approve a reviewed requirement set
  requirements status <task-id>
                             Show the requirement set status
  verify plan <task-id> [--from <run-id>] [--json]
                             Plan verification for an approved requirement set
  verify discover [--json]   List project test scripts and test files (read-only)
  verify map <run-id> <requirement-id> <criterion-number> <test-id> [options]
                             Map a project test to one acceptance criterion
  verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [options]
                             Map a JSON browser recipe to one acceptance criterion
  verify run <run-id> [options]
                             Run a planned verification with explicit permissions
  verify show <run-id> [--json]
                             Show a verification run and its verdicts
  verify completion <task-id> [--json]
                             Check task completion, evidence integrity, and workspace freshness
  verify author configure [options]
                             Configure the verification authoring AI provider
  verify propose <run-id> [options]
                             Draft reviewable verification proposals for a planned run
  verify proposals <run-id> [--json]
                             List proposals, statuses, and history for a run
  verify proposal show <run-id> <proposal-id> [--json]
                             Inspect one verification proposal
  verify proposal accept <run-id> <proposal-id> [--json]
                             Revalidate and accept a pending proposal into plan.json
  verify proposal reject <run-id> <proposal-id> --reason <text> [--json]
                             Reject a pending proposal and record the reason
  verify coverage <run-id> [--json]
                             Report verification coverage and every coverage gap

Commands accept --json for machine-readable output, except interactive init.
Run 'veriqo <command> --help' for command details.
Run 'veriqo integrations --help', 'veriqo tasks --help', or 'veriqo verify --help'
for grouped command details.

Provider setup (requirements and verification authoring):
  ollama   Local Ollama server. Default endpoint: http://localhost:11434
  gemini   Google Gemini API. Default model: gemini-3.5-flash-lite
           Default endpoint: https://generativelanguage.googleapis.com/v1beta
           Set GEMINI_API_KEY in your environment. Never store API keys in project files.

Options:
  -h, --help       Show this help message
  -v, --version    Show the installed version
`;

export const initHelpText = `Usage: veriqo init [options]

Initialize Veriqo in the current project. The command asks for the coding agent
and development server command. It preserves an existing configuration.

Options:
  -h, --help       Show this help message
`;

export const setupHelpText = `Usage: veriqo setup [options]

Initialize an uninitialized project when --agent is supplied, save configuration,
install the selected integration, run its self-test, and preserve existing settings.

Options:
  --agent <name>               Coding agent name or alias (for example "Claude Code", "Codex", "gemini")
  --server-command <command>   Development server command for browser checks
  --enable-prompt-capture      Enable local prompt capture (disabled by default)
  --json                       Print machine-readable JSON
  -h, --help                   Show this help message
`;

export const doctorHelpText = `Usage: veriqo doctor [--agent <name>] [--json]

Run read-only diagnostics for the current project. The command checks runtime,
configuration, storage layout, coding-agent integration, provider settings, and
optional tools. It does not modify files, repair problems, or call providers.

Options:
  --agent <name>   Check a specific coding agent integration
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const integrationsHelpText = `Usage: veriqo integrations <command>

Commands:
  list                         List available coding agent integrations
  status [agent] [--json]      Check installation status for the selected agent
  doctor [agent] [--json]      Check integration health and report problems
  install [agent] [--json]     Install the integration for a coding agent
  remove [agent] [--json]      Remove the integration for a coding agent

Use 'veriqo setup [options]' to initialize and install in one step.
Run 'veriqo integrations <command> --help' for command details.
`;

export const integrationsListHelpText = `Usage: veriqo integrations list [--json]

List the coding agent integrations bundled with Veriqo.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const integrationStatusHelpText = `Usage: veriqo integrations status [agent] [--json]

Check whether the selected or saved integration is installed and current.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const integrationDoctorHelpText = `Usage: veriqo integrations doctor [agent] [--json]

Check configuration, hook registration, hook runtime version, and self-test.
Exits 1 when a required integration check fails.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const integrationInstallHelpText = `Usage: veriqo integrations install [agent] [--json]

Install or repair the selected integration without removing custom settings or hooks.
Run 'veriqo setup' first when the project is not initialized.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const integrationRemoveHelpText = `Usage: veriqo integrations remove [agent] [--json]

Remove only the Veriqo hooks, settings entry, and hook script for the selected agent.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const tasksHelpText = `Usage: veriqo tasks <command>

Commands:
  enable                       Enable prompt capture for this project
  disable                      Disable prompt capture for this project
  status                       Show prompt capture status
  list                         List captured tasks
  show <id>                    Show the original request and follow-up instructions
  add [options] <text>         Add a prompt manually (manual fallback)

Each command accepts [--json]. Run 'veriqo tasks <command> --help' for details.
`;

export const taskEnableHelpText = `Usage: veriqo tasks enable [--json]

Enable original prompt capture for this project. Existing tasks are kept.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const taskDisableHelpText = `Usage: veriqo tasks disable [--json]

Disable prompt capture for this project. Existing tasks are kept.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const taskStatusHelpText = `Usage: veriqo tasks status [--json]

Show whether prompt capture is enabled and count captured tasks.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const taskListHelpText = `Usage: veriqo tasks list [--json]

List captured tasks with their agent, status, timestamps, and prompt previews.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const taskShowHelpText = `Usage: veriqo tasks show <id> [--json]

Show the original request, follow-up instructions, and associated events for a task.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const taskAddHelpText = `Usage: veriqo tasks add [--session <id>] [--agent <name>] [--json] <prompt>

Add a prompt manually. Omit the prompt argument to read it from standard input.
Use -- before prompt text that starts with a dash.

Options:
  --session <id>   Session ID for grouping prompts into one task
  --agent <name>   Coding agent name or ID
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const requirementsHelpText = `Usage: veriqo requirements <command>

Commands:
  configure [options]              Configure the AI provider and model
  generate <task-id>               Extract requirements from a captured task
  list                             List generated requirement sets
  show <task-id>                   Show the latest requirement set for a task
  validate <task-id>               Validate the saved requirement set
  approve <task-id>                Approve a reviewed requirement set
  status <task-id>                 Show the requirement set status

Configure options:
  --provider <name>                AI provider: ollama (default) or gemini
  --model <model>                  Model name for the provider
  --endpoint <url>                 Provider endpoint (default depends on the provider)
  --json                           Print machine-readable JSON

Provider setup:
  ollama   Local Ollama server. Default endpoint: http://localhost:11434
           Example: veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
  gemini   Google Gemini API. Default model: gemini-3.5-flash-lite
           Default endpoint: https://generativelanguage.googleapis.com/v1beta
           Get an API key at https://aistudio.google.com/apikey and set GEMINI_API_KEY
           in your environment. Never put the API key in project configuration or in
           a command option.

Each command accepts [--json]. Run 'veriqo requirements <command> --help' for details.
`;

const requirementsConfigureHelpText = `Usage: veriqo requirements configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]

Configure requirement extraction. With no provider options, show the current setting.

Options:
  --provider <name>   AI provider: ollama (default) or gemini
  --model <model>     Model name for the provider
  --endpoint <url>    Provider endpoint (http:// or https://)
  --json              Print machine-readable JSON
  -h, --help          Show this help message

Provider setup:
  ollama   Local Ollama server. Default endpoint: http://localhost:11434
           Example: veriqo requirements configure --provider ollama --model qwen2.5-coder:7b
  gemini   Google Gemini API. Default model: gemini-3.5-flash-lite
           Default endpoint: https://generativelanguage.googleapis.com/v1beta
           Get an API key at https://aistudio.google.com/apikey and set GEMINI_API_KEY
           in your environment. Do not store API keys in project files or command options.
`;

const requirementsGenerateHelpText = `Usage: veriqo requirements generate <task-id> [--json]

Use the configured AI provider to extract structured requirements from a captured task.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const requirementsListHelpText = `Usage: veriqo requirements list [--json]

List generated requirement sets with version, status, and counts.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const requirementsShowHelpText = `Usage: veriqo requirements show <task-id> [--json]

Show the latest requirement set, sources, criteria, ambiguities, and conflicts.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const requirementsValidateHelpText = `Usage: veriqo requirements validate <task-id> [--json]

Validate a saved requirement set. Invalid content exits 1 and keeps a valid result on stdout.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const requirementsApproveHelpText = `Usage: veriqo requirements approve <task-id> [--json]

Validate and approve a reviewed requirement set. Earlier versions are preserved.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const requirementsStatusHelpText = `Usage: veriqo requirements status <task-id> [--json]

Show the latest requirement set status, counts, provider, and approved version.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const verificationHelpText = `Usage: veriqo verify <command>

Commands:
  plan <task-id> [--from <run-id>] [--json]
                     Plan verification for the latest approved requirement set
  map <run-id> <requirement-id> <criterion-number> <test-id> [options]
                     Map a discovered project test to one acceptance criterion
  browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [options]
                     Map a JSON browser recipe to one acceptance criterion
  run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server] [--json]
                     Validate and run a planned verification
  show <run-id> [--json]
                     Show a verification run and its verdicts
  completion <task-id> [--json]
                     Check whether the task is complete and its evidence is fresh
  discover [--json]  List project test scripts and test files
  author configure [options]
                     Configure the AI provider and model for verification authoring
  propose <run-id> [options]
                     Draft reviewable verification proposals
  proposals <run-id> [--json]
                     List proposals, statuses, and history for a run
  proposal show <run-id> <proposal-id> [--json]
                     Inspect one proposal and its history
  proposal accept <run-id> <proposal-id> [--json]
                     Revalidate and accept one pending proposal into plan.json
  proposal reject <run-id> <proposal-id> --reason <text> [--json]
                     Reject one pending proposal and record the reason
  coverage <run-id> [--json]
                     Report executable criteria, proposals, manual review, and gaps

Methods:
  file-inspection    Read-only checks of explicit project files
  manual-review      A checklist for a person. It never gives PASS.
  project-tests      Run explicitly mapped project tests after permission
  browser            Run an approved browser recipe against a local app after permission

Veriqo does not run project code, tests, servers, or browsers without explicit permission for each check.
Proposals never run until a person accepts them.
Run 'veriqo verify <command> --help' for command details, or 'veriqo verify author --help'
for authoring commands.
`;

const verifyPlanHelpText = `Usage: veriqo verify plan <task-id> [--from <run-id>] [--json]

Create a verification plan from the latest approved requirement set.
Use --from to reuse compatible mappings from an earlier run.

Options:
  --from <run-id>  Reuse compatible mappings from an earlier run
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyMapHelpText = `Usage: veriqo verify map <run-id> <requirement-id> <criterion-number> <test-id> [--timeout <ms>] [--env <NAME>] [--json]

Map a discovered project test to one acceptance criterion.

Options:
  --timeout <ms>   Positive timeout in milliseconds
  --env <NAME>     Allow an additional environment variable (repeatable)
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyBrowserMapHelpText = `Usage: veriqo verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [--timeout <ms>] [--json]

Map a validated browser recipe to one acceptance criterion. Set browser.baseUrl
to a valid local URL in plan.json first.

Options:
  --timeout <ms>   Positive timeout in milliseconds
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyRunHelpText = `Usage: veriqo verify run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server] [--json]

Validate and run a planned verification. Each project test, browser check, and
managed server needs explicit permission. In JSON mode prompts go to stderr.

Options:
  --allow-test <check-id>     Allow a project test check (repeatable)
  --allow-browser <check-id>  Allow a browser check (repeatable)
  --allow-server              Allow the configured managed development server
  --json                      Print machine-readable JSON
  -h, --help                  Show this help message
`;

const verifyShowHelpText = `Usage: veriqo verify show <run-id> [--json]

Show a verification run, its plan or verdicts, evidence, workspace state, and coverage.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyCompletionHelpText = `Usage: veriqo verify completion <task-id> [--json]

Check independent task acceptance, evidence integrity, and workspace freshness.
Exits 0 only for COMPLETE and 1 for other valid results.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyDiscoverHelpText = `Usage: veriqo verify discover [--json]

List project test scripts, test files, and command candidates without running them.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyAuthorOverviewHelpText = `Usage: veriqo verify author <command>

Verification authoring commands:
  author configure [options]  Configure the AI provider and model for authoring
  propose <run-id> [options]  Draft reviewable verification proposals for a run
  proposals <run-id> [--json]
                             List proposals, statuses, and history for a run
  proposal show <run-id> <proposal-id> [--json]
                             Inspect one proposal and its history
  proposal accept <run-id> <proposal-id> [--json]
                             Revalidate and accept one pending proposal
  proposal reject <run-id> <proposal-id> --reason <text> [--json]
                             Reject one pending proposal and record the reason
  coverage <run-id> [--json]
                             Report executable criteria, proposals, manual review, and gaps

Provider setup:
  ollama   Local Ollama server. Default endpoint: http://localhost:11434
           Example: veriqo verify author configure --provider ollama --model qwen2.5-coder:7b
  gemini   Google Gemini API. Default model: gemini-3.5-flash-lite
           Default endpoint: https://generativelanguage.googleapis.com/v1beta
           API key: read from the GEMINI_API_KEY environment variable.
           Never put the API key in project configuration or in a command option.

Proposals are untrusted drafts until a person accepts them. Pending, rejected, and stale
proposals never run and never affect verdicts or task completion.

Run 'veriqo verify <command> --help' for command details.
`;

const verifyAuthorHelpText = `Usage: veriqo verify author configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]

Configure the AI provider for verification authoring. With no provider options,
show the current setting.

Options:
  --provider <name>   AI provider: ollama (default) or gemini
  --model <model>     Model name for the provider
  --endpoint <url>    Provider endpoint (http:// or https://)
  --json              Print machine-readable JSON
  -h, --help          Show this help message

Provider setup:
  ollama   Local Ollama server. Default endpoint: http://localhost:11434
  gemini   Google Gemini API. Default model: gemini-3.5-flash-lite
           Default endpoint: https://generativelanguage.googleapis.com/v1beta
           API key: read from the GEMINI_API_KEY environment variable.
           Do not store API keys in project files or command options.
`;

const verifyProposeHelpText = `Usage: veriqo verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud] [--json]

Draft reviewable verification proposals for a planned run. Pending proposals are
not executable until a person accepts them.

Options:
  --include <path>  Include a safe project file in context (repeatable)
  --preview         Show the redacted context without calling a provider
  --allow-cloud     Allow sending project context to a cloud or custom provider
  --json            Print machine-readable JSON; progress goes to stderr
  -h, --help        Show this help message
`;

const verifyProposalsHelpText = `Usage: veriqo verify proposals <run-id> [--json]

List proposals, statuses, and recent history for a verification run.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyProposalHelpText = `Usage: veriqo verify proposal <show|accept|reject> ...

Run 'veriqo verify proposal show --help' for details.
`;

const verifyProposalShowHelpText = `Usage: veriqo verify proposal show <run-id> <proposal-id> [--json]

Inspect one proposal, its proposed check, validation, and history.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyProposalAcceptHelpText = `Usage: veriqo verify proposal accept <run-id> <proposal-id> [--json]

Revalidate and accept one pending proposal into plan.json. Accepted checks still
need fresh permission and evidence.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyProposalRejectHelpText = `Usage: veriqo verify proposal reject <run-id> <proposal-id> --reason <text> [--json]

Reject one pending proposal and record the reason. The plan is not changed.

Options:
  --reason <text>  Required rejection reason
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

const verifyCoverageHelpText = `Usage: veriqo verify coverage <run-id> [--json]

Report verification coverage, proposals, manual review, and every coverage gap.

Options:
  --json           Print machine-readable JSON
  -h, --help       Show this help message
`;

export const HELP_TEXTS = Object.freeze({
  "": helpText,
  init: initHelpText,
  setup: setupHelpText,
  doctor: doctorHelpText,
  integrations: integrationsHelpText,
  "integrations list": integrationsListHelpText,
  "integrations status": integrationStatusHelpText,
  "integrations doctor": integrationDoctorHelpText,
  "integrations install": integrationInstallHelpText,
  "integrations remove": integrationRemoveHelpText,
  tasks: tasksHelpText,
  "tasks enable": taskEnableHelpText,
  "tasks disable": taskDisableHelpText,
  "tasks status": taskStatusHelpText,
  "tasks list": taskListHelpText,
  "tasks show": taskShowHelpText,
  "tasks add": taskAddHelpText,
  requirements: requirementsHelpText,
  "requirements configure": requirementsConfigureHelpText,
  "requirements generate": requirementsGenerateHelpText,
  "requirements list": requirementsListHelpText,
  "requirements show": requirementsShowHelpText,
  "requirements validate": requirementsValidateHelpText,
  "requirements approve": requirementsApproveHelpText,
  "requirements status": requirementsStatusHelpText,
  verify: verificationHelpText,
  "verify plan": verifyPlanHelpText,
  "verify map": verifyMapHelpText,
  "verify browser": verifyBrowserMapHelpText,
  "verify browser map": verifyBrowserMapHelpText,
  "verify run": verifyRunHelpText,
  "verify show": verifyShowHelpText,
  "verify completion": verifyCompletionHelpText,
  "verify discover": verifyDiscoverHelpText,
  "verify author": verifyAuthorOverviewHelpText,
  "verify author configure": verifyAuthorHelpText,
  "verify propose": verifyProposeHelpText,
  "verify proposals": verifyProposalsHelpText,
  "verify proposal": verifyProposalHelpText,
  "verify proposal show": verifyProposalShowHelpText,
  "verify proposal accept": verifyProposalAcceptHelpText,
  "verify proposal reject": verifyProposalRejectHelpText,
  "verify coverage": verifyCoverageHelpText,
});

export const USAGES = Object.freeze({
  init: "veriqo init",
  setup: "veriqo setup [options]",
  doctor: "veriqo doctor [--agent <name>] [--json]",
  integrations: "veriqo integrations <command>",
  "integrations list": "veriqo integrations list [--json]",
  "integrations status": "veriqo integrations status [agent] [--json]",
  "integrations doctor": "veriqo integrations doctor [agent] [--json]",
  "integrations install": "veriqo integrations install [agent] [--json]",
  "integrations remove": "veriqo integrations remove [agent] [--json]",
  tasks: "veriqo tasks <command>",
  "tasks enable": "veriqo tasks enable [--json]",
  "tasks disable": "veriqo tasks disable [--json]",
  "tasks status": "veriqo tasks status [--json]",
  "tasks list": "veriqo tasks list [--json]",
  "tasks show": "veriqo tasks show <id> [--json]",
  "tasks add": "veriqo tasks add [--session <id>] [--agent <name>] [--json] <prompt>",
  requirements: "veriqo requirements <command>",
  "requirements configure":
    "veriqo requirements configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]",
  "requirements generate": "veriqo requirements generate <task-id> [--json]",
  "requirements list": "veriqo requirements list [--json]",
  "requirements show": "veriqo requirements show <task-id> [--json]",
  "requirements validate": "veriqo requirements validate <task-id> [--json]",
  "requirements approve": "veriqo requirements approve <task-id> [--json]",
  "requirements status": "veriqo requirements status <task-id> [--json]",
  verify: "veriqo verify <command>",
  "verify plan": "veriqo verify plan <task-id> [--from <run-id>] [--json]",
  "verify map":
    "veriqo verify map <run-id> <requirement-id> <criterion-number> <test-id> [--timeout <ms>] [--env <NAME>] [--json]",
  "verify browser map":
    "veriqo verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json> [--timeout <ms>] [--json]",
  "verify run": "veriqo verify run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server] [--json]",
  "verify show": "veriqo verify show <run-id> [--json]",
  "verify completion": "veriqo verify completion <task-id> [--json]",
  "verify discover": "veriqo verify discover [--json]",
  "verify author": "veriqo verify author <command>",
  "verify author configure":
    "veriqo verify author configure [--provider <name>] [--model <model>] [--endpoint <url>] [--json]",
  "verify propose":
    "veriqo verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud] [--json]",
  "verify proposals": "veriqo verify proposals <run-id> [--json]",
  "verify proposal": "veriqo verify proposal <show|accept|reject> ...",
  "verify proposal show": "veriqo verify proposal show <run-id> <proposal-id> [--json]",
  "verify proposal accept": "veriqo verify proposal accept <run-id> <proposal-id> [--json]",
  "verify proposal reject":
    "veriqo verify proposal reject <run-id> <proposal-id> --reason <text> [--json]",
  "verify coverage": "veriqo verify coverage <run-id> [--json]",
});

export function getHelpText(key) {
  return HELP_TEXTS[key] ?? null;
}

export function getUsage(key) {
  return USAGES[key] ?? null;
}
