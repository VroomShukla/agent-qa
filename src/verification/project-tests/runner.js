import { spawn } from "node:child_process";
import { join } from "node:path";

export const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

function createCapture(limit) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes >= limit) {
        truncated = true;
        return;
      }
      const remaining = limit - bytes;
      if (buffer.length > remaining) {
        chunks.push(buffer.subarray(0, remaining));
        bytes += remaining;
        truncated = true;
      } else {
        chunks.push(buffer);
        bytes += buffer.length;
      }
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
    get bytes() {
      return bytes;
    },
    get truncated() {
      return truncated;
    },
  };
}

async function terminateProcessTree(child, platform, { graceMs = 500 } = {}) {
  if (!child?.pid) return;
  if (platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.windir;
    const taskkill =
      typeof systemRoot === "string" && systemRoot.length > 0
        ? join(systemRoot, "System32", "taskkill.exe")
        : "taskkill.exe";
    await new Promise((resolveKill) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        resolveKill();
      };
      let killer;
      try {
        killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
          env: process.env,
        });
      } catch {
        finish();
        return;
      }
      killer.on("error", finish);
      killer.on("close", finish);
      const timer = setTimeout(finish, 1500);
      timer.unref?.();
    });
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already be gone.
    }
    return;
  }

  const pid = child.pid;
  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      try {
        child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
  };

  signalGroup("SIGTERM");
  await delay(graceMs);
  let groupAlive = false;
  try {
    process.kill(-pid, 0);
    groupAlive = true;
  } catch {
    groupAlive = false;
  }
  if (groupAlive) signalGroup("SIGKILL");
}

export function runTestProcess({
  command,
  args = [],
  cwd,
  env = {},
  timeoutMs = 60000,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  platform = process.platform,
  now = () => new Date(),
  windowsVerbatimArguments = false,
  graceMs = 500,
}) {
  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000;
  const byteLimit =
    Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? maxOutputBytes
      : DEFAULT_MAX_OUTPUT_BYTES;
  const stdoutCapture = createCapture(byteLimit);
  const stderrCapture = createCapture(byteLimit);
  const nowFunction = typeof now === "function" ? now : () => new Date();
  const startedAt = toIso(nowFunction);

  return new Promise((resolveRun) => {
    let child;
    let settled = false;
    let terminationReason = null;
    let spawnError = null;
    let timeoutTimer = null;
    let fallbackTimer = null;

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(fallbackTimer);
      const completedAt = toIso(nowFunction);
      const startMilliseconds = Date.parse(startedAt);
      const endMilliseconds = Date.parse(completedAt);
      const durationMs =
        Number.isFinite(startMilliseconds) && Number.isFinite(endMilliseconds)
          ? Math.max(0, endMilliseconds - startMilliseconds)
          : 0;
      resolveRun({
        executable: command,
        args: [...args],
        cwd,
        startedAt,
        completedAt,
        durationMs,
        exitCode: typeof exitCode === "number" ? exitCode : null,
        signal: signal ?? null,
        timedOut: terminationReason === "timeout",
        outputLimitExceeded: terminationReason === "output-limit",
        termination: terminationReason,
        spawnError,
        stdout: stdoutCapture.text(),
        stderr: stderrCapture.text(),
        stdoutBytes: stdoutCapture.bytes,
        stderrBytes: stderrCapture.bytes,
        stdoutTruncated: stdoutCapture.truncated,
        stderrTruncated: stderrCapture.truncated,
        maxOutputBytes: byteLimit,
        timeoutMs: effectiveTimeout,
      });
    };

    const triggerTermination = (reason) => {
      if (terminationReason || settled) return;
      terminationReason = reason;
      fallbackTimer = setTimeout(() => {
        if (settled) return;
        try {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
        } catch {
          // Streams may already be closed.
        }
        try {
          child?.kill("SIGKILL");
        } catch {
          // The process may already be gone.
        }
        finish(child?.exitCode ?? null, child?.signalCode ?? "SIGKILL");
      }, Math.max(2000, graceMs + 1500));

      if (child) {
        terminateProcessTree(child, platform, { graceMs }).catch(() => {});
      }
    };

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(windowsVerbatimArguments),
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      spawnError = {
        code: error?.code ?? "SPAWN_ERROR",
        message: error?.message ?? "Could not start the test process.",
      };
      finish(null, null);
      return;
    }

    child.stdout?.on("data", (chunk) => {
      stdoutCapture.push(chunk);
      if (stdoutCapture.truncated && !terminationReason) {
        triggerTermination("output-limit");
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderrCapture.push(chunk);
      if (stderrCapture.truncated && !terminationReason) {
        triggerTermination("output-limit");
      }
    });
    child.on("error", (error) => {
      spawnError = {
        code: error?.code ?? "SPAWN_ERROR",
        message: error?.message ?? "Could not start the test process.",
      };
      if (!child.pid) finish(null, null);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    timeoutTimer = setTimeout(() => {
      triggerTermination("timeout");
    }, effectiveTimeout);
  });
}
