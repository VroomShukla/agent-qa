export class CliError extends Error {
  constructor(message, { code = "CLI_ERROR", hint = null, usage = null, exitCode = 1, cause = null } = {}) {
    super(String(message ?? "Command failed."), cause ? { cause } : undefined);
    this.name = "CliError";
    this.code = code;
    this.hint = hint;
    this.usage = usage;
    this.exitCode = exitCode;
  }
}

function stableCode(error, fallback) {
  const candidate = error?.code;
  return typeof candidate === "string" && /^[A-Z][A-Z0-9_]+$/.test(candidate)
    ? candidate
    : fallback;
}

export function toCliError(error, { code = "CLI_ERROR", hint = null, usage = null } = {}) {
  if (error instanceof CliError) return error;
  const message =
    error && typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : "Command failed.";
  return new CliError(message, {
    code: stableCode(error, code),
    hint: hint ?? error?.hint ?? null,
    usage: usage ?? error?.usage ?? null,
    exitCode: Number.isInteger(error?.exitCode) ? error.exitCode : 1,
    cause: error,
  });
}

export function errorJsonPayload(error) {
  const normalized = toCliError(error);
  const payload = {
    code: normalized.code,
    message: normalized.message,
  };
  if (normalized.hint) payload.hint = normalized.hint;
  if (normalized.usage) payload.usage = normalized.usage;
  return { ok: false, error: payload };
}

export function formatErrorText(error) {
  const normalized = toCliError(error);
  const lines = [`Error: ${normalized.message}`, `Code: ${normalized.code}`];
  if (normalized.hint) lines.push(`Hint: ${normalized.hint}`);
  if (normalized.usage) lines.push(`Usage: ${normalized.usage}`);
  return `${lines.join("\n")}\n`;
}

export function writeCommandError(errorOutput, error, { json = false } = {}) {
  const normalized = toCliError(error);
  if (json) {
    const payload = errorJsonPayload(normalized);
    const { error: detail, ...rest } = payload;
    errorOutput.write(
      `${JSON.stringify({ ...rest, error: { code: detail.code, ...(detail.hint ? { hint: detail.hint } : {}), ...(detail.usage ? { usage: detail.usage } : {}), message: detail.message } }, null, 2)}\n`,
    );
  } else {
    errorOutput.write(formatErrorText(normalized));
  }
  return normalized.exitCode;
}

export function writeJson(output, value) {
  output.write(`${JSON.stringify(value, null, 2)}\n`);
}
