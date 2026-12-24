import { CliError } from "./errors.js";

const HELP_FLAGS = new Set(["--help", "-h"]);

export function isHelpArg(arg) {
  return HELP_FLAGS.has(arg);
}

/**
 * Parse long options and positionals for a CLI command.
 *
 * optionSpec maps option names such as "--json" to:
 *   { name, flag?: true, repeat?: true }
 */
export function parseCommandArgs(args, optionSpec = {}, options = {}) {
  const { usage = null, stopAtHelp = true } = options;
  const values = {};
  const positionals = [];
  for (const definition of Object.values(optionSpec)) {
    if (definition.repeat) values[definition.name] = [];
  }

  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!optionsEnded && HELP_FLAGS.has(arg) && stopAtHelp) {
      if (args.length === 1) return { help: true, options: values, positionals };
      const extra = args.find((value, position) => position !== index) ?? arg;
      throw new CliError(`Unexpected argument: ${extra}`, {
        code: "INVALID_ARGUMENTS",
        usage,
      });
    }
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      const equals = arg.indexOf("=");
      const optionName = equals >= 0 ? arg.slice(0, equals) : arg;
      const inlineValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
      const definition = optionSpec[optionName];
      if (!definition) {
        const prefix = options.unknownOptionPrefix ?? "Unknown option";
        const credentialHint = /key|token|secret|password/i.test(optionName)
          ? "Credentials are not stored in project configuration."
          : null;
        throw new CliError(`${prefix}: ${optionName}`, {
          code: "INVALID_ARGUMENTS",
          hint: credentialHint,
          usage,
        });
      }
      if (definition.flag) {
        if (inlineValue !== undefined) {
          throw new CliError(`Option ${optionName} does not take a value.`, {
            code: "INVALID_ARGUMENTS",
            usage,
          });
        }
        values[definition.name] = true;
        continue;
      }
      let value = inlineValue;
      if (value === undefined) {
        value = args[index + 1];
        if (value === undefined) {
          throw new CliError(`Missing value for ${optionName}.`, {
            code: "INVALID_ARGUMENTS",
            usage,
          });
        }
        index += 1;
      }
      if (
        ((value === "" && !definition.allowEmpty) ||
          (inlineValue === undefined && value.startsWith("--")))
      ) {
        throw new CliError(`Missing value for ${optionName}.`, {
          code: "INVALID_ARGUMENTS",
          usage,
        });
      }
      if (definition.repeat) {
        values[definition.name].push(value);
      } else {
        values[definition.name] = value;
      }
      continue;
    }
    positionals.push(arg);
  }

  const allowedPositionals = options.positionals;
  if (Number.isInteger(allowedPositionals)) {
    if (positionals.length < (options.requiredPositionals ?? 0)) {
      throw new CliError("Missing required arguments.", {
        code: "INVALID_ARGUMENTS",
        usage,
      });
    }
    if (positionals.length > allowedPositionals) {
      throw new CliError("Too many arguments.", {
        code: "INVALID_ARGUMENTS",
        usage,
      });
    }
  }
  return { help: false, options: values, positionals };
}

export function assertNoPositionals(parsed, usage) {
  if (parsed.positionals.length > 0) {
    throw new CliError(`Unexpected argument: ${parsed.positionals[0]}`, {
      code: "INVALID_ARGUMENTS",
      usage,
    });
  }
}

export function positionalRange(parsed, { min = 0, max = Infinity, usage = null } = {}) {
  if (parsed.positionals.length < min || parsed.positionals.length > max) {
    throw new CliError(
      parsed.positionals.length > max ? "Too many arguments." : "Missing required arguments.",
      { code: "INVALID_ARGUMENTS", usage },
    );
  }
}
