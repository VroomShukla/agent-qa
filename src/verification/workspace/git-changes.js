import { execFile } from "node:child_process";
import { checkProjectPathPolicy, validateRelativeProjectPath } from "../methods/file-inspection.js";
import { buildTestEnvironment } from "../project-tests/environment.js";

export const GIT_CHANGE_CONTEXT_LIMITS = Object.freeze({
  maxEntries: 200,
  timeoutMs: 5000,
  maxOutputBytes: 512 * 1024,
});

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function runGitCommand({ cwd, args, env, timeoutMs, maxOutputBytes }) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    try {
      execFile(
        "git",
        args,
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error) {
            finish({
              ok: false,
              code: typeof error.code === "number" || typeof error.code === "string" ? error.code : "GIT_ERROR",
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
              error,
            });
            return;
          }
          finish({
            ok: true,
            code: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            error: null,
          });
        },
      );
    } catch (error) {
      finish({
        ok: false,
        code: error?.code ?? "GIT_EXEC_ERROR",
        stdout: "",
        stderr: "",
        error,
      });
    }
  });
}

function emptyContext(capturedAt, reason, extra = {}) {
  return {
    available: false,
    capturedAt,
    reason,
    commit: null,
    branch: null,
    detached: false,
    changed: [],
    added: [],
    deleted: [],
    renamed: [],
    untracked: [],
    counts: { changed: 0, added: 0, deleted: 0, renamed: 0, untracked: 0 },
    truncated: false,
    sensitiveSkipped: 0,
    agentQaExcluded: 0,
    ...extra,
  };
}

function gitFailureReason(result) {
  const errorCode = result?.error?.code;
  if (errorCode === "ENOENT") return "Git is not available.";
  if (result?.error?.killed || errorCode === "ETIMEDOUT") {
    return "Git did not answer before the timeout.";
  }
  if (errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return "Git output exceeded the size limit.";
  }
  if (/not a git repository/i.test(String(result?.stderr ?? ""))) {
    return "The project folder is not a Git work tree.";
  }
  return "Git information is not available for this folder.";
}

function isExcludedOrSensitivePath(path) {
  const validated = validateRelativeProjectPath(path);
  if (!validated.valid) return { skip: true, category: "sensitive" };
  const segments = validated.normalized.split("/").map((segment) => segment.toLowerCase());
  if (segments.some((segment) => segment === ".agent-qa")) {
    return { skip: true, category: "agent-qa" };
  }
  if (segments.some((segment) => segment === ".git")) {
    return { skip: true, category: "agent-qa" };
  }
  const policy = checkProjectPathPolicy(validated.normalized);
  if (!policy.allowed) return { skip: true, category: "sensitive" };
  return { skip: false, normalized: validated.normalized };
}

export function parseGitStatusPorcelain(output) {
  const tokens = String(output ?? "").split("\0");
  const parsed = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    index += 1;
    if (!token || token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    let fromPath = null;
    if (code.includes("R") || code.includes("C")) {
      fromPath = tokens[index] ?? null;
      index += 1;
    }
    parsed.push({ code, path, fromPath });
  }
  return parsed;
}

/**
 * Collect read-only Git metadata and working-tree paths.
 * This function stores paths and status codes only. It does not collect diff contents.
 */
export async function collectGitChangeContext({
  cwd,
  env = process.env,
  runGit = runGitCommand,
  now = () => new Date(),
  maxEntries = GIT_CHANGE_CONTEXT_LIMITS.maxEntries,
  timeoutMs = GIT_CHANGE_CONTEXT_LIMITS.timeoutMs,
  maxOutputBytes = GIT_CHANGE_CONTEXT_LIMITS.maxOutputBytes,
} = {}) {
  const capturedAt = toIso(now);
  const effectiveMaxEntries =
    Number.isInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : GIT_CHANGE_CONTEXT_LIMITS.maxEntries;
  const childEnv = {
    ...buildTestEnvironment({ env }).env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };

  async function run(args) {
    try {
      const result = await runGit({
        cwd,
        args,
        env: childEnv,
        timeoutMs,
        maxOutputBytes,
        shell: false,
      });
      if (result && typeof result === "object") {
        return {
          ok: result.ok === true || result.code === 0,
          code: result.code ?? (result.ok ? 0 : "GIT_ERROR"),
          stdout: String(result.stdout ?? ""),
          stderr: String(result.stderr ?? ""),
          error: result.error ?? null,
        };
      }
      return { ok: false, code: "GIT_ERROR", stdout: "", stderr: "", error: null };
    } catch (error) {
      return {
        ok: false,
        code: error?.code ?? "GIT_EXEC_ERROR",
        stdout: "",
        stderr: "",
        error,
      };
    }
  }

  let inside;
  try {
    inside = await run(["--no-optional-locks", "rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    inside = { ok: false, code: error?.code ?? "GIT_ERROR", stdout: "", stderr: "", error };
  }
  if (!inside.ok) {
    return emptyContext(capturedAt, gitFailureReason(inside));
  }
  if (inside.stdout.trim() !== "true") {
    return emptyContext(capturedAt, "The project folder is not a Git work tree.");
  }

  let commit = null;
  let branch = null;
  let detached = false;

  const commitResult = await run(["--no-optional-locks", "rev-parse", "--verify", "HEAD"]);
  if (commitResult.ok) {
    const candidate = commitResult.stdout.trim();
    if (/^[0-9a-f]{40,64}$/i.test(candidate)) commit = candidate;
  }

  const branchResult = await run(["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"]);
  if (branchResult.ok) {
    const candidate = branchResult.stdout.trim();
    if (candidate === "HEAD") detached = true;
    else if (candidate.length > 0) branch = candidate;
  }

  const statusResult = await run([
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
  ]);
  if (!statusResult.ok) {
    return emptyContext(capturedAt, "Git change status could not be read.", {
      commit,
      branch,
      detached,
    });
  }

  const context = {
    available: true,
    capturedAt,
    reason: null,
    commit,
    branch,
    detached,
    changed: [],
    added: [],
    deleted: [],
    renamed: [],
    untracked: [],
    counts: { changed: 0, added: 0, deleted: 0, renamed: 0, untracked: 0 },
    truncated: false,
    sensitiveSkipped: 0,
    agentQaExcluded: 0,
  };

  const accepted = [];
  for (const entry of parseGitStatusPorcelain(statusResult.stdout)) {
    const { code, path, fromPath } = entry;
    if (code === "!!") continue;
    const target = isExcludedOrSensitivePath(path);
    const source =
      code.includes("R") || code.includes("C")
        ? isExcludedOrSensitivePath(fromPath ?? "")
        : null;
    if (target.skip || (source && source.skip)) {
      if (target.category === "agent-qa" || source?.category === "agent-qa") {
        context.agentQaExcluded += 1;
      } else {
        context.sensitiveSkipped += 1;
      }
      continue;
    }
    if (accepted.length >= effectiveMaxEntries) {
      context.truncated = true;
      break;
    }
    accepted.push({ code, path: target.normalized, from: source?.normalized ?? null });
  }

  for (const entry of accepted) {
    const { code, path, from } = entry;
    if (code === "??") {
      context.untracked.push(path);
    } else if (code.includes("R")) {
      context.renamed.push({ path, from: from ?? null });
    } else if (code.includes("C")) {
      context.added.push(path);
    } else if (code.includes("D")) {
      context.deleted.push(path);
    } else if (code[0] === "A") {
      context.added.push(path);
    } else {
      context.changed.push(path);
    }
  }

  const sortPaths = (left, right) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  };
  context.changed.sort(sortPaths);
  context.added.sort(sortPaths);
  context.deleted.sort(sortPaths);
  context.untracked.sort(sortPaths);
  context.renamed.sort((left, right) => sortPaths(left.path, right.path));
  context.counts = {
    changed: context.changed.length,
    added: context.added.length,
    deleted: context.deleted.length,
    renamed: context.renamed.length,
    untracked: context.untracked.length,
  };
  return context;
}
