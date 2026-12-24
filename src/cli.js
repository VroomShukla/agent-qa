import { readFileSync } from "node:fs";
import { isHelpArg } from "./cli/args.js";
import { CliError, toCliError, writeCommandError } from "./cli/errors.js";
import { helpText, integrationsHelpText, initHelpText } from "./cli/help.js";
import { runDoctorCommand } from "./diagnostics/doctor.js";
import { initializeProject } from "./init.js";
import {
  runDoctorCommand as runIntegrationDoctorCommand,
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

export { helpText, integrationsHelpText };

function hasJsonFlag(args) {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--json") return true;
  }
  return false;
}

function unknownTopLevel(message, usage = "veriqo --help") {
  return new CliError(message, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'veriqo --help' to see available commands.",
    usage,
  });
}

export async function run(args, io = process, cwd = process.cwd()) {
  const json = hasJsonFlag(args);
  const command = args[0] ?? null;
  const runSafely = async (action) => {
    try {
      return await action();
    } catch (error) {
      const normalized = toCliError(error);
      return writeCommandError(io.stderr, normalized, { json });
    }
  };

  if (args.length === 0 || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
    io.stdout.write(helpText);
    return 0;
  }

  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }

  if (isHelpArg(command)) {
    return runSafely(async () => {
      throw new CliError(`Unexpected argument: ${args[1]}`, {
        code: "INVALID_ARGUMENTS",
        usage: "veriqo --help",
      });
    });
  }

  if (command === "init") {
    return runSafely(async () => {
      const rest = args.slice(1);
      if (rest.length === 1 && isHelpArg(rest[0])) {
        io.stdout.write(initHelpText);
        return 0;
      }
      if (rest.length > 0 && isHelpArg(rest[0])) {
        throw new CliError(`Unexpected argument: ${rest[1]}`, {
          code: "INVALID_ARGUMENTS",
          usage: "veriqo init",
        });
      }
      if (rest.length > 0) {
        throw new CliError(
          rest[0]?.startsWith("-")
            ? `Unknown option: ${rest[0]}`
            : `Unexpected argument: ${rest[0]}`,
          { code: "INVALID_ARGUMENTS", usage: "veriqo init" },
        );
      }
      await initializeProject({ cwd, input: io.stdin, output: io.stdout });
      return 0;
    });
  }

  if (command === "setup") {
    return runSafely(() =>
      runSetupCommand({ args: args.slice(1), cwd, output: io.stdout, errorOutput: io.stderr }),
    );
  }

  if (command === "doctor") {
    return runSafely(() =>
      runDoctorCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        errorOutput: io.stderr,
        json: hasJsonFlag(args.slice(1)),
      }),
    );
  }

  if (command === "integrations") {
    return runSafely(async () => {
      const rest = args.slice(1);
      if (rest.length === 0 || (rest.length === 1 && isHelpArg(rest[0]))) {
        io.stdout.write(integrationsHelpText);
        return 0;
      }
      if (isHelpArg(rest[0])) {
        throw new CliError(`Unexpected argument: ${rest[1]}`, {
          code: "INVALID_ARGUMENTS",
          usage: "veriqo integrations <command>",
        });
      }
      if (rest[0] === "list") {
        return runListCommand({ args: rest.slice(1), cwd, output: io.stdout, errorOutput: io.stderr });
      }
      if (rest[0] === "status") {
        return runStatusCommand({ args: rest.slice(1), cwd, output: io.stdout, errorOutput: io.stderr });
      }
      if (rest[0] === "doctor") {
        return runIntegrationDoctorCommand({
          args: rest.slice(1),
          cwd,
          output: io.stdout,
          errorOutput: io.stderr,
        });
      }
      if (rest[0] === "install") {
        return runInstallCommand({ args: rest.slice(1), cwd, output: io.stdout, errorOutput: io.stderr });
      }
      if (rest[0] === "remove") {
        return runRemoveCommand({ args: rest.slice(1), cwd, output: io.stdout, errorOutput: io.stderr });
      }
      throw new CliError(`Unknown integrations command or option: ${rest.join(" ")}`, {
        code: "UNKNOWN_COMMAND",
        hint: "Run 'veriqo integrations --help' to see integration commands.",
        usage: "veriqo integrations <command>",
      });
    });
  }

  if (command === "tasks") {
    return runSafely(() =>
      runTasksCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        input: io.stdin,
        errorOutput: io.stderr,
      }),
    );
  }

  if (command === "requirements") {
    return runSafely(() =>
      runRequirementsCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        input: io.stdin,
        errorOutput: io.stderr,
      }),
    );
  }

  if (command === "verify") {
    return runSafely(() =>
      runVerifyCommand({
        args: args.slice(1),
        cwd,
        output: io.stdout,
        input: io.stdin,
        errorOutput: io.stderr,
      }),
    );
  }

  return runSafely(async () => {
    throw unknownTopLevel(`Unknown command or option: ${command}`);
  });
}
