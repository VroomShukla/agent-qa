import { resolve } from "node:path";
import {
  buildSpawnInvocation,
  buildTestEnvironment,
  resolveExecutableOnPath,
} from "../project-tests/environment.js";

export const MAX_DEV_SERVER_COMMAND_LENGTH = 500;
export const MAX_DEV_SERVER_ARGS = 30;
export const MAX_DEV_SERVER_ARG_LENGTH = 500;

const BLOCKED_EXECUTABLES = new Set([
  "bash",
  "bash.exe",
  "cmd",
  "cmd.exe",
  "cscript",
  "cscript.exe",
  "dash",
  "dash.exe",
  "ksh",
  "ksh.exe",
  "mshta",
  "mshta.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "regsvr32",
  "regsvr32.exe",
  "rundll32",
  "rundll32.exe",
  "sh",
  "sh.exe",
  "wscript",
  "wscript.exe",
  "zsh",
  "zsh.exe",
]);

const INLINE_CODE_FLAGS = new Map([
  ["node", new Set(["-e", "--eval", "-p", "--print"])],
  ["nodejs", new Set(["-e", "--eval", "-p", "--print"])],
  ["python", new Set(["-c"])],
  ["python3", new Set(["-c"])],
  ["py", new Set(["-c"])],
]);

const UNSAFE_UNQUOTED_CHARACTERS = new Set([
  ";",
  "&",
  "|",
  "<",
  ">",
  "^",
  "%",
  "!",
  "`",
  "$",
  "(",
  ")",
  "{",
  "}",
]);

function isControlCharacter(character) {
  const code = character.codePointAt(0);
  return code === 0 || code === 13 || code === 10 || code === 127 || code < 32;
}

function invalid(code, error) {
  return { valid: false, code, error };
}

export function tokenizeDevelopmentServerCommand(command) {
  if (typeof command !== "string") {
    return invalid("SERVER_COMMAND_INVALID", "The development server command must be a string.");
  }
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return invalid("SERVER_NOT_CONFIGURED", "The development server command is empty.");
  }
  if (trimmed.length > MAX_DEV_SERVER_COMMAND_LENGTH) {
    return invalid(
      "SERVER_COMMAND_INVALID",
      `The development server command must be ${MAX_DEV_SERVER_COMMAND_LENGTH} characters or shorter.`,
    );
  }
  const tokens = [];
  let current = "";
  let quote = null;
  let hasToken = false;
  for (const character of trimmed) {
    if (isControlCharacter(character) || character === "\0") {
      return invalid(
        "SERVER_COMMAND_INVALID",
        "The development server command must not contain control characters or newlines.",
      );
    }
    if (quote) {
      if (character === quote) {
        quote = null;
        hasToken = true;
        continue;
      }
      if (character === "`") {
        return invalid(
          "SERVER_COMMAND_INVALID",
          "The development server command must not contain shell substitution characters.",
        );
      }
      current += character;
      hasToken = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      hasToken = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (UNSAFE_UNQUOTED_CHARACTERS.has(character)) {
      return invalid(
        "SERVER_COMMAND_INVALID",
        `The development server command must not contain shell operators or substitution characters: ${character}`,
      );
    }
    current += character;
    hasToken = true;
  }
  if (quote) {
    return invalid("SERVER_COMMAND_INVALID", "The development server command has an unmatched quote.");
  }
  if (hasToken) tokens.push(current);
  if (tokens.length === 0) {
    return invalid("SERVER_NOT_CONFIGURED", "The development server command is empty.");
  }
  if (tokens.length > MAX_DEV_SERVER_ARGS + 1) {
    return invalid(
      "SERVER_COMMAND_INVALID",
      `The development server command must contain ${MAX_DEV_SERVER_ARGS} arguments or fewer.`,
    );
  }
  for (const token of tokens) {
    if (token.length === 0) {
      return invalid("SERVER_COMMAND_INVALID", "The development server command contains an empty argument.");
    }
    if (token.length > MAX_DEV_SERVER_ARG_LENGTH) {
      return invalid(
        "SERVER_COMMAND_INVALID",
        `Each development server argument must be ${MAX_DEV_SERVER_ARG_LENGTH} characters or shorter.`,
      );
    }
  }
  return { valid: true, tokens, trimmed };
}

export function parseDevelopmentServerCommand(command) {
  const tokenized = tokenizeDevelopmentServerCommand(command);
  if (!tokenized.valid) return tokenized;
  const [executable, ...args] = tokenized.tokens;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(executable)) {
    return invalid(
      "SERVER_COMMAND_INVALID",
      "The development server executable must be a command name without a path, such as npm or node.",
    );
  }
  const lowerExecutable = executable.toLowerCase();
  if (BLOCKED_EXECUTABLES.has(lowerExecutable)) {
    return invalid(
      "SERVER_COMMAND_INVALID",
      `The development server command must not use a shell or script host executable: ${executable}`,
    );
  }
  const baseName = lowerExecutable.replace(/\.exe$/, "");
  const blockedFlags = INLINE_CODE_FLAGS.get(baseName);
  if (blockedFlags) {
    for (const arg of args) {
      const lowerArg = arg.toLowerCase();
      if (
        blockedFlags.has(lowerArg) ||
        [...blockedFlags].some((flag) => flag.startsWith("--") && lowerArg.startsWith(`${flag}=`))
      ) {
        return invalid(
          "SERVER_COMMAND_INVALID",
          `The development server command must not run inline code with ${executable} ${arg}. Put the server code in a project file instead.`,
        );
      }
    }
  }
  return {
    valid: true,
    executable,
    args,
    displayCommand: tokenized.trimmed,
  };
}

export async function resolveDevelopmentServerCommand({
  parsed,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
}) {
  if (!parsed || parsed.valid !== true) {
    return invalid("SERVER_COMMAND_INVALID", "The development server command is not valid.");
  }
  const environment = buildTestEnvironment({ env, additionalEnv: [] });
  const resolvedExecutable = await resolveExecutableOnPath(parsed.executable, {
    platform,
    env: environment.env,
  });
  if (!resolvedExecutable) {
    return invalid(
      "SERVER_EXECUTABLE_NOT_FOUND",
      `The development server executable "${parsed.executable}" was not found on PATH.`,
    );
  }
  let invocation;
  try {
    invocation = buildSpawnInvocation({
      targetPath: resolvedExecutable,
      args: parsed.args,
      platform,
      env: environment.env,
    });
  } catch (error) {
    return invalid(
      "SERVER_COMMAND_INVALID",
      error?.message ?? "The development server command could not be prepared for this platform.",
    );
  }
  return {
    valid: true,
    requestedExecutable: parsed.executable,
    resolvedExecutable,
    executable: invocation.command,
    args: [...invocation.args],
    requestedArgs: [...parsed.args],
    cwd: resolve(cwd),
    shell: false,
    windowsVerbatimArguments: Boolean(invocation.windowsVerbatimArguments),
    windowsWrapper: invocation.wrapper ?? null,
    environment: {
      policy: "minimal-allowlist",
      passedNames: [...environment.passedNames],
    },
    env: environment.env,
    displayCommand: parsed.displayCommand,
  };
}

export function publicDevelopmentServerCommand(resolved) {
  if (!resolved || resolved.valid !== true) return null;
  return {
    requested: resolved.displayCommand,
    requestedExecutable: resolved.requestedExecutable,
    resolvedExecutable: resolved.resolvedExecutable,
    executable: resolved.executable,
    args: [...resolved.args],
    requestedArgs: [...resolved.requestedArgs],
    cwd: resolved.cwd,
    shell: false,
    windowsWrapper: resolved.windowsWrapper,
  };
}
