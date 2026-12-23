import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { VERIFICATION_METHODS } from "../constants.js";
import { redactSecrets } from "../redact.js";

export const MAX_INSPECTED_FILE_BYTES = 2 * 1024 * 1024;

function blockedPolicy(rule, message) {
  return { allowed: false, rule, message };
}

export function validateRelativeProjectPath(value) {
  if (typeof value !== "string" || value.length === 0) {
    return { valid: false, error: "Path must be a non-empty string." };
  }
  if (value.trim() !== value) {
    return { valid: false, error: "Path must not start or end with whitespace." };
  }
  if (value.includes("\0")) {
    return { valid: false, error: "Path must not contain a null byte." };
  }
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return { valid: false, error: "Path must be relative to the project directory." };
  }
  const rawSegments = value.split(/[\\/]+/);
  if (rawSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return { valid: false, error: "Path must not contain empty, '.', or '..' segments." };
  }
  if (rawSegments.some((segment) => segment.endsWith(".") || segment.endsWith(" "))) {
    return { valid: false, error: "Path segments must not end with a dot or space." };
  }
  return { valid: true, segments: rawSegments, normalized: rawSegments.join("/") };
}

export function checkProjectPathPolicy(normalizedPath) {
  const segments = normalizedPath.split("/");
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  const basename = lowerSegments.at(-1);

  if (lowerSegments.some((segment) => segment === ".agent-qa")) {
    return blockedPolicy("protected-directory", "Agent QA private project data is not inspected.");
  }
  if (lowerSegments.some((segment) => segment === ".git")) {
    return blockedPolicy("protected-directory", "Git internal files are not inspected.");
  }
  const secretDirectories = new Set([
    ".ssh",
    ".aws",
    ".gnupg",
    ".docker",
    ".kube",
    ".azure",
    "credentials",
  ]);
  if (lowerSegments.some((segment) => secretDirectories.has(segment))) {
    return blockedPolicy("secret-directory", "The path is inside a secret or credential directory.");
  }

  if (/^\.env(?:\.|$)/i.test(basename)) {
    return blockedPolicy("secret-file", "Environment files are not inspected.");
  }
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(basename)) {
    return blockedPolicy("private-key", "Private key files are not inspected.");
  }
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i.test(basename)) {
    return blockedPolicy("private-key", "Key and credential files are not inspected.");
  }
  if (/^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd)$/i.test(basename)) {
    return blockedPolicy("credentials", "Credential files are not inspected.");
  }
  if (/^credentials?(?:\.(?:json|ya?ml|txt|ini))?$/i.test(basename)) {
    return blockedPolicy("credentials", "Credential files are not inspected.");
  }
  if (/^secrets?(?:[._-].*)?$/i.test(basename)) {
    return blockedPolicy("secret-file", "Secret files are not inspected.");
  }
  if (/^service[-_]?account(?:[._-].*)?\.json$/i.test(basename)) {
    return blockedPolicy("credentials", "Service account files are not inspected.");
  }
  return { allowed: true };
}

function isWithinRoot(root, target) {
  const relation = relative(root, target);
  return (
    relation.length > 0 &&
    relation !== ".." &&
    !relation.startsWith(`..${sep}`) &&
    !isAbsolute(relation)
  );
}

export async function resolveProjectFile(projectRoot, relativePath) {
  const validated = validateRelativeProjectPath(relativePath);
  if (!validated.valid) {
    return { status: "blocked", rule: "outside-project", message: validated.error };
  }
  const policy = checkProjectPathPolicy(validated.normalized);
  if (!policy.allowed) {
    return {
      status: "blocked",
      rule: policy.rule,
      message: policy.message,
      normalizedPath: validated.normalized,
    };
  }

  let rootReal;
  try {
    rootReal = await realpath(resolve(projectRoot));
  } catch (error) {
    return { status: "error", code: error.code ?? "ROOT_ERROR", normalizedPath: validated.normalized };
  }

  let current = rootReal;
  let finalInfo = null;
  for (const segment of validated.segments) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        return { status: "missing", normalizedPath: validated.normalized };
      }
      if (error.code === "EACCES" || error.code === "EPERM") {
        return {
          status: "blocked",
          rule: "permission",
          message: "Access was denied by the operating system.",
          normalizedPath: validated.normalized,
        };
      }
      return {
        status: "error",
        code: error.code ?? "READ_ERROR",
        normalizedPath: validated.normalized,
      };
    }
    if (info.isSymbolicLink()) {
      return {
        status: "blocked",
        rule: "symbolic-link",
        message: "Symbolic links are not followed during file inspection.",
        normalizedPath: validated.normalized,
      };
    }
    finalInfo = info;
  }

  let targetReal;
  try {
    targetReal = await realpath(current);
  } catch (error) {
    if (error.code === "EACCES" || error.code === "EPERM") {
      return {
        status: "blocked",
        rule: "permission",
        message: "Access was denied by the operating system.",
        normalizedPath: validated.normalized,
      };
    }
    return {
      status: "error",
      code: error.code ?? "READ_ERROR",
      normalizedPath: validated.normalized,
    };
  }
  if (!isWithinRoot(rootReal, targetReal)) {
    return {
      status: "blocked",
      rule: "outside-project",
      message: "File access is restricted to the project directory.",
      normalizedPath: validated.normalized,
    };
  }
  if (!finalInfo || !finalInfo.isFile()) {
    return { status: "not-file", normalizedPath: validated.normalized };
  }
  return {
    status: "ok",
    path: targetReal,
    info: finalInfo,
    normalizedPath: validated.normalized,
  };
}

function splitLines(text) {
  return text.split(/\r\n|\n|\r/);
}

function lineNumberAt(text, index) {
  const prefix = text.slice(0, Math.max(0, index));
  const matches = prefix.match(/\r\n|\n|\r/g);
  return (matches ? matches.length : 0) + 1;
}

function makeSnippet(text, maxLength = 400) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...`;
}

function headSnippet(text, lines) {
  const lineEnd = Math.min(lines.length, 5);
  return {
    lineStart: 1,
    lineEnd,
    text: makeSnippet(redactSecrets(lines.slice(0, lineEnd).join("\n"))),
  };
}

function findLiteralMatches(text, literal) {
  const lines = splitLines(text);
  const matches = [];
  let position = 0;
  while (matches.length < 5) {
    const index = text.indexOf(literal, position);
    if (index === -1) break;
    const startLine = lineNumberAt(text, index);
    const endLine = lineNumberAt(text, index + Math.max(literal.length - 1, 0));
    const snippet = makeSnippet(
      redactSecrets(lines.slice(startLine - 1, Math.max(endLine, startLine)).join("\n")),
    );
    matches.push({
      line: startLine,
      ...(endLine !== startLine ? { lineEnd: endLine } : {}),
      snippet,
    });
    position = index + Math.max(literal.length, 1);
  }
  return matches;
}

function result(outcome, summary, data) {
  return {
    outcome,
    kind: outcome === "blocked" ? "check-blocked" : outcome === "inconclusive" ? "check-error" : "file-inspection",
    summary,
    data,
  };
}

export const fileInspectionMethod = {
  id: VERIFICATION_METHODS.FILE_INSPECTION,
  name: "File inspection",
  async execute({ projectRoot, requirementId, criterionIndex, check }) {
    const baseData = {
      requirementId,
      criterionIndex,
      checkId: check.id,
      check: {
        method: check.method,
        type: check.type,
        path: check.path,
        ...(check.type === "file-contains" ? { text: check.text } : {}),
      },
    };
    const resolved = await resolveProjectFile(projectRoot, check.path);
    const displayPath = resolved.normalizedPath ?? check.path;

    if (resolved.status === "blocked") {
      return result(
        "blocked",
        `Check was not run for ${displayPath}: ${resolved.message}`,
        {
          ...baseData,
          result: "blocked",
          policy: { rule: resolved.rule, message: resolved.message },
          observed: { file: null },
        },
      );
    }
    if (resolved.status === "missing") {
      return result("fail", `File was not found: ${displayPath}`, {
        ...baseData,
        result: "not-found",
        observed: { file: null },
      });
    }
    if (resolved.status === "not-file") {
      return result("fail", `Path is not a regular file: ${displayPath}`, {
        ...baseData,
        result: "not-file",
        observed: { file: null },
      });
    }
    if (resolved.status === "error") {
      return result(
        "inconclusive",
        `The file could not be inspected: ${displayPath} (${resolved.code}).`,
        {
          ...baseData,
          result: "read-error",
          error: { code: resolved.code },
          observed: { file: null },
        },
      );
    }

    if (resolved.info.size > MAX_INSPECTED_FILE_BYTES) {
      return result(
        "inconclusive",
        `The file is too large to inspect safely: ${displayPath}. Limit: ${MAX_INSPECTED_FILE_BYTES} bytes.`,
        {
          ...baseData,
          result: "too-large",
          observed: {
            file: { path: displayPath, size: resolved.info.size, sha256: null },
          },
        },
      );
    }

    let buffer;
    try {
      buffer = await readFile(resolved.path);
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM") {
        return result(
          "blocked",
          `Check was not run for ${displayPath}: Access was denied by the operating system.`,
          {
            ...baseData,
            result: "blocked",
            policy: {
              rule: "permission",
              message: "Access was denied by the operating system.",
            },
            observed: { file: null },
          },
        );
      }
      return result(
        "inconclusive",
        `The file could not be read: ${displayPath} (${error.code ?? "read error"}).`,
        {
          ...baseData,
          result: "read-error",
          error: { code: error.code ?? "READ_ERROR" },
          observed: { file: null },
        },
      );
    }
    if (buffer.length > MAX_INSPECTED_FILE_BYTES) {
      return result("inconclusive", `The file grew beyond the inspection size limit: ${displayPath}.`, {
        ...baseData,
        result: "too-large",
        observed: { file: { path: displayPath, size: buffer.length, sha256: null } },
      });
    }

    const fileHash = createHash("sha256").update(buffer).digest("hex");
    const isBinary = buffer.includes(0);
    const text = isBinary ? null : buffer.toString("utf8");
    const lines = text === null ? null : splitLines(text);
    const file = {
      path: displayPath,
      size: buffer.length,
      sha256: fileHash,
      binary: isBinary,
      lineCount: lines ? lines.length : null,
    };

    if (check.type === "file-exists") {
      return result("pass", `File exists: ${displayPath} (${buffer.length} bytes).`, {
        ...baseData,
        result: "exists",
        observed: {
          file,
          ...(text !== null && lines ? { snippet: headSnippet(text, lines) } : {}),
        },
      });
    }

    if (isBinary || text === null) {
      return result(
        "inconclusive",
        `The file is binary, so the required text could not be checked: ${displayPath}.`,
        {
          ...baseData,
          result: "binary-file",
          observed: { file },
        },
      );
    }

    const matches = findLiteralMatches(text, check.text);
    if (matches.length === 0) {
      return result("fail", `Required text was not found in ${displayPath}.`, {
        ...baseData,
        result: "not-found",
        observed: { file },
      });
    }
    return result(
      "pass",
      `Required text was found in ${displayPath} on line ${matches[0].line}.`,
      {
        ...baseData,
        result: "found",
        observed: { file, matches },
      },
    );
  },
};
