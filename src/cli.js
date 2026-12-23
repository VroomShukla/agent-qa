import { readFileSync } from "node:fs";
import { initializeProject } from "./init.js";
import {
  runDoctorCommand,
  runInstallCommand,
  runListCommand,
  runRemoveCommand,
  runStatusCommand,
} from "./integrations/commands.js";
import { runSetupCommand } from "./integrations/setup.js";
import { runTasksCommand } from "./tasks/commands.js";
import { runRequirementsCommand } from "./requirements/commands.js";
import { runVerifyCommand } from "./verification/commands.js";

const packageJsonUrl = new URL("../package.json", import.meta.url);
const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8"));

export const helpText = `Usage: agent-qa [options]

Commands:
  init                       Set up Agent QA in the current project
  setup [options]            Initialize, install hooks, and configure local prompt capture
  integrations list          List supported coding agent integrations
  integrations status [agent] [--json]
                             Check integration installation status
  integrations doctor [agent] [--json]
                             Check integration health and report problems
  integrations install [agent] Install the integration for a coding agent
  integrations remove [agent]  Remove the integration for a coding agent
  tasks enable               Enable original prompt capture
  tasks disable              Disable original prompt capture
  tasks status               Show prompt capture status
  tasks list                 List captured tasks
  tasks show <id>            Show a captured task
  tasks add [options] <text> Add a prompt manually (manual fallback)
  requirements configure   Configure the AI provider and model
                             (Ollama or Google Gemini)
  requirements generate <task-id>
                             Extract requirements from a captured task
  requirements list        List generated requirement sets
  requirements show <task-id>
                             Show the latest requirement set
  requirements validate <task-id>
                             Validate a saved requirement set
  requirements approve <task-id>
                             Approve a reviewed requirement set
  requirements status <task-id>
                             Show the requirement set status
  verify plan <task-id> [--from <run-id>]
                             Plan verification for an approved requirement set
                             (optionally reuse mappings from an earlier run)
  verify discover [--json]   List project test scripts and test files (read-only)
  verify map <run-id> <requirement-id> <criterion-number> <test-id>
                             Map a project test to one acceptance criterion
  verify browser map <run-id> <requirement-id> <criterion-number> <recipe.json>
                             Map a JSON browser recipe to one acceptance criterion
  verify run <run-id> [--allow-test <check-id> ...] [--allow-browser <check-id> ...] [--allow-server]
                             Run a planned verification (explicit permission for checks and servers)
  verify show <run-id>       Show a verification run and its verdicts
  verify completion <task-id> [--json]
                             Check task completion, evidence integrity, and workspace freshness
  verify author configure [--provider <name>] [--model <model>] [--endpoint <url>]
                             Configure the verification authoring AI provider
  verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud]
                             Draft reviewable verification proposals for a planned run
  verify proposals <run-id> [--json]
                             List proposals, statuses, and history for a run
  verify proposal show <run-id> <proposal-id> [--json]
                             Inspect one verification proposal
  verify proposal accept <run-id> <proposal-id>
                             Revalidate and accept a pending proposal into plan.json
  verify proposal reject <run-id> <proposal-id> --reason <text>
                             Reject a pending proposal and record the reason
  verify coverage <run-id> [--json]
                             Report verification coverage and every coverage gap

Verification authoring providers:
  Ollama: agent-qa verify author configure --provider ollama --model <model>
  Google Gemini: set GEMINI_API_KEY in your environment, then run:
          agent-qa verify author configure --provider gemini --model gemini-3.5-flash-lite

Requirement extraction providers:
  Ollama: agent-qa requirements configure --provider ollama --model <model>
  Google Gemini: set GEMINI_API_KEY in your environment, then run:
          agent-qa requirements configure --provider gemini --model gemini-3.5-flash-lite
          Run 'agent-qa requirements configure --help' for setup details.

Options:
  -h, --help       Show this help message
  -v, --version    Show the installed version
`;

export const integrationsHelpText = `Usage: agent-qa integrations <command>

Commands:
  list                List available coding agent integrations
  status [agent] [--json]
                      Check installation status for the selected agent
  doctor [agent] [--json]
                      Check integration health and report problems
  install [agent]     Install the integration for a coding agent
  remove [agent]      Remove the integration for a coding agent

Use 'agent-qa setup [options]' to initialize and install in one step.
`;

export async function run(args, io = process, cwd = process.cwd()) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(helpText);
    return 0;
  }

  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }

  if (args[0] === "init" && args.length === 1) {
    try {
      await initializeProject({ cwd, input: io.stdin, output: io.stdout });
      return 0;
    } catch (error) {
      io.stderr.write(`Initialization failed: ${error.message}\n`);
      return 1;
    }
  }

  if (args[0] === "setup") {
    try {
      return await runSetupCommand({ args: args.slice(1), cwd, output: io.stdout });
    } catch (error) {
      io.stderr.write(`Setup failed: ${error.message}\n`);
      return 1;
    }
  }

  if (args[0] === "integrations") {
    const rest = args.slice(1);
    try {
      if (rest.length === 0 || (rest.length === 1 && rest[0] === "list")) {
        return await runListCommand({ output: io.stdout });
      }
      if (rest[0] === "status") {
        return await runStatusCommand({ args: rest.slice(1), cwd, output: io.stdout });
      }
      if (rest[0] === "doctor") {
        return await runDoctorCommand({ args: rest.slice(1), cwd, output: io.stdout });
      }
      if (rest[0] === "install") {
        return await runInstallCommand({ args: rest.slice(1), cwd, output: io.stdout });
      }
      if (rest[0] === "remove") {
        return await runRemoveCommand({ args: rest.slice(1), cwd, output: io.stdout });
      }
      if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
        io.stdout.write(integrationsHelpText);
        return 0;
      }
      io.stderr.write(`Unknown integrations command or option: ${rest.join(" ")}\nRun 'agent-qa --help' to see available commands.\n`);
      return 1;
    } catch (error) {
      io.stderr.write(`Integration command failed: ${error.message}\n`);
      return 1;
    }
  }

  if (args[0] === "tasks") {
    try {
      return await runTasksCommand({ args: args.slice(1), cwd, output: io.stdout, input: io.stdin, errorOutput: io.stderr });
    } catch (error) {
      io.stderr.write(`Task command failed: ${error.message}\n`);
      return 1;
    }
  }

  if (args[0] === "requirements") {
    try {
      return await runRequirementsCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        input: io.stdin,
        errorOutput: io.stderr,
      });
    } catch (error) {
      io.stderr.write(`Requirement command failed: ${error.message}\n`);
      return 1;
    }
  }

  if (args[0] === "verify") {
    try {
      return await runVerifyCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        input: io.stdin,
        errorOutput: io.stderr,
      });
    } catch (error) {
      io.stderr.write(`Verification command failed: ${error.message}\n`);
      return 1;
    }
  }

  io.stderr.write(`Unknown command or option: ${args[0]}\nRun 'agent-qa --help' to see available commands.\n`);
  return 1;
}
