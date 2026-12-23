import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join, resolve } from "node:path";
import {
  DEFAULT_SERVER_READINESS_TIMEOUT_MS,
  validateLocalBaseUrl,
} from "../browser/policy.js";
import { redactCapturedText } from "../project-tests/environment.js";
import {
  parseDevelopmentServerCommand,
  publicDevelopmentServerCommand,
  resolveDevelopmentServerCommand,
} from "./command.js";

export const MAX_SERVER_LOG_BYTES = 16 * 1024;
export const DEFAULT_SERVER_POLL_INTERVAL_MS = 250;
export const DEFAULT_SERVER_PROBE_TIMEOUT_MS = 1000;
export const DEFAULT_SERVER_GRACE_MS = 2000;
export const DEFAULT_SERVER_STOP_WAIT_MS = 3000;

export class DevelopmentServerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DevelopmentServerError";
    this.code = code;
    this.details = details;
  }
}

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
    get truncated() {
      return truncated;
    },
  };
}

export function createDevelopmentServerRecord({
  command,
  cwd = process.cwd(),
  baseUrl = null,
  readinessTimeoutMs = DEFAULT_SERVER_READINESS_TIMEOUT_MS,
  now = () => new Date(),
} = {}) {
  const validated =
    typeof baseUrl === "string" && baseUrl.length > 0 ? validateLocalBaseUrl(baseUrl) : { valid: false };
  const normalizedBaseUrl = validated.valid ? validated.normalized : typeof baseUrl === "string" ? baseUrl : null;
  return {
    mode: "managed",
    baseUrl: normalizedBaseUrl,
    readinessUrl: normalizedBaseUrl,
    readinessTimeoutMs,
    command: {
      requested: typeof command === "string" ? command.trim() : null,
      requestedExecutable: null,
      resolvedExecutable: null,
      executable: null,
      args: [],
      requestedArgs: [],
      cwd: resolve(cwd),
      shell: false,
      windowsWrapper: null,
    },
    environment: { policy: "minimal-allowlist", passedNames: [] },
    startedByAgentQa: false,
    startedAt: toIso(now),
    readyAt: null,
    readinessDurationMs: null,
    readinessProbes: 0,
    status: "not-started",
    process: { pid: null, exitCode: null, signal: null, exitedAt: null },
    stop: {
      attempted: false,
      completed: false,
      method: "not-started",
      forced: false,
      startedAt: null,
      stoppedAt: null,
      durationMs: null,
      error: null,
    },
    exitedBeforeStop: false,
    logs: {
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    },
    error: null,
  };
}

export function applyResolvedDevelopmentServerCommand(record, parsed, resolved) {
  if (!record || !resolved || resolved.valid !== true) return record;
  const publicCommand = publicDevelopmentServerCommand(resolved);
  record.command = {
    ...record.command,
    ...publicCommand,
    requested: parsed?.displayCommand ?? record.command.requested,
    requestedExecutable: parsed?.executable ?? publicCommand.requestedExecutable,
    requestedArgs: parsed && Array.isArray(parsed.args) ? [...parsed.args] : publicCommand.requestedArgs,
  };
  record.environment = {
    policy: "minimal-allowlist",
    passedNames: [...(resolved.environment?.passedNames ?? [])],
  };
  return record;
}

function connectHostFor(hostname) {
  if (typeof hostname !== "string") return "127.0.0.1";
  if (hostname === "[::1]" || hostname === "::1") return "::1";
  return hostname;
}

function portFor(url) {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

export async function isPortListening({ host, port, timeoutMs = 500 }) {
  const hosts =
    host === "localhost" ? ["127.0.0.1", "::1"] : [connectHostFor(host)];
  for (const candidateHost of hosts) {
    const listening = await new Promise((resolveProbe) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolveProbe(value);
      };
      const socket = net.connect({ host: candidateHost, port });
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      socket.once("connect", () => {
        clearTimeout(timer);
        finish(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      socket.once("timeout", () => {
        clearTimeout(timer);
        finish(false);
      });
    });
    if (listening) return true;
  }
  return false;
}

export function probeHttpReadiness(url, { timeoutMs = DEFAULT_SERVER_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolveProbe) => {
    let target;
    try {
      target = new URL(url);
    } catch (error) {
      resolveProbe({ ready: false, status: null, error: error?.message ?? "Invalid URL." });
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      resolveProbe({ ready: false, status: null, error: "Unsupported URL scheme." });
      return;
    }
    const client = target.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveProbe(result);
    };
    let request;
    try {
      request = client.request(
        target,
        {
          method: "GET",
          timeout: timeoutMs,
          agent: false,
          headers: {
            accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            "user-agent": "agent-qa-readiness-probe",
          },
        },
        (response) => {
          response.resume();
          response.once("end", () => {
            finish({ ready: true, status: response.statusCode ?? null, error: null });
          });
          response.once("error", (error) => {
            finish({ ready: false, status: response.statusCode ?? null, error: error?.code ?? "response-error" });
          });
        },
      );
    } catch (error) {
      finish({ ready: false, status: null, error: error?.code ?? error?.message ?? "request-error" });
      return;
    }
    request.once("timeout", () => {
      request.destroy(new Error("readiness probe timed out"));
      finish({ ready: false, status: null, error: "timeout" });
    });
    request.once("error", (error) => {
      finish({ ready: false, status: null, error: error?.code ?? error?.message ?? "request-error" });
    });
    request.end();
  });
}

function taskkillWindowsTree(pid) {
  const systemRoot = process.env.SystemRoot || process.env.windir;
  const taskkill =
    typeof systemRoot === "string" && systemRoot.length > 0
      ? join(systemRoot, "System32", "taskkill.exe")
      : "taskkill.exe";
  return new Promise((resolveKill) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolveKill();
    };
    let killer;
    try {
      killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
        env: process.env,
      });
    } catch {
      finish();
      return;
    }
    killer.once("error", finish);
    killer.once("close", finish);
    const timer = setTimeout(finish, 2500);
    timer.unref?.();
  });
}

export async function startDevelopmentServer({
  command,
  cwd = process.cwd(),
  baseUrl,
  readinessTimeoutMs = DEFAULT_SERVER_READINESS_TIMEOUT_MS,
  platform = process.platform,
  env = process.env,
  now = () => new Date(),
  pollIntervalMs = DEFAULT_SERVER_POLL_INTERVAL_MS,
  probeTimeoutMs = DEFAULT_SERVER_PROBE_TIMEOUT_MS,
  graceMs = DEFAULT_SERVER_GRACE_MS,
  stopWaitMs = DEFAULT_SERVER_STOP_WAIT_MS,
  probe = probeHttpReadiness,
  checkPort = isPortListening,
  spawnProcess = spawn,
} = {}) {
  const effectiveReadinessTimeout =
    Number.isFinite(readinessTimeoutMs) && readinessTimeoutMs > 0
      ? readinessTimeoutMs
      : DEFAULT_SERVER_READINESS_TIMEOUT_MS;
  const record = createDevelopmentServerRecord({
    command,
    cwd,
    baseUrl,
    readinessTimeoutMs: effectiveReadinessTimeout,
    now,
  });
  const startedAt = toIso(now);

  const fail = (code, message) => {
    record.error = { code, message };
    record.stop.completed = true;
    record.stop.method = "not-started";
    throw new DevelopmentServerError(code, message, { record });
  };

  const baseValidation = validateLocalBaseUrl(baseUrl);
  if (!baseValidation.valid) {
    record.error = { code: "INVALID_BASE_URL", message: baseValidation.error };
    throw new DevelopmentServerError("INVALID_BASE_URL", baseValidation.error, { record });
  }
  const base = baseValidation;

  const parsed = parseDevelopmentServerCommand(command);
  if (!parsed.valid) {
    if (parsed.code === "SERVER_NOT_CONFIGURED") {
      fail("SERVER_NOT_CONFIGURED", parsed.error);
    }
    fail("SERVER_COMMAND_INVALID", parsed.error);
  }
  record.command.requested = parsed.displayCommand;
  record.command.requestedExecutable = parsed.executable;
  record.command.requestedArgs = [...parsed.args];

  const resolved = await resolveDevelopmentServerCommand({
    parsed,
    cwd,
    env,
    platform,
  });
  if (!resolved.valid) {
    fail(resolved.code, resolved.error);
  }
  applyResolvedDevelopmentServerCommand(record, parsed, resolved);

  const portHost = base.url ? new URL(base.normalized).hostname : "127.0.0.1";
  const port = portFor(new URL(base.normalized));
  let alreadyListening = false;
  try {
    alreadyListening = await checkPort({
      host: portHost,
      port,
      timeoutMs: 500,
    });
  } catch {
    alreadyListening = false;
  }
  if (alreadyListening) {
    record.status = "port-in-use";
    fail(
      "SERVER_PORT_IN_USE",
      `The development server was not started because ${base.normalized} is already in use by another process. Agent QA did not start or stop that process. Use browser.server.mode "existing" for a manually started server, or choose a free local port.`,
    );
  }

  const stdoutCapture = createCapture(MAX_SERVER_LOG_BYTES);
  const stderrCapture = createCapture(MAX_SERVER_LOG_BYTES);
  let child = null;
  let exitInfo = null;
  let spawnError = null;

  const updateLogs = () => {
    record.logs = {
      stdout: redactCapturedText(stdoutCapture.text(), { env }),
      stderr: redactCapturedText(stderrCapture.text(), { env }),
      stdoutTruncated: stdoutCapture.truncated,
      stderrTruncated: stderrCapture.truncated,
    };
  };

  const awaitExit = (timeoutMs) => {
    if (exitInfo || !child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolveWait) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.off?.("exit", onExit);
        resolveWait(value);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      child.once("exit", onExit);
    });
  };

  const stopManagedServer = async () => {
    if (record.stop.attempted) return record.stop;
    record.stop.attempted = true;
    record.stop.startedAt = toIso(now);
    const stopStart = Date.now();
    updateLogs();

    if (!record.startedByAgentQa || !child || !child.pid) {
      record.stop.completed = true;
      record.stop.method = "not-started";
      record.stop.stoppedAt = toIso(now);
      record.stop.durationMs = Math.max(0, Date.now() - stopStart);
      return record.stop;
    }

    if (exitInfo || child.exitCode !== null || child.signalCode !== null) {
      if (record.status === "ready") record.exitedBeforeStop = true;
      record.stop.completed = true;
      record.stop.method = "already-exited";
      record.stop.stoppedAt = toIso(now);
      record.stop.durationMs = Math.max(0, Date.now() - stopStart);
      updateLogs();
      return record.stop;
    }

    let stopError = null;
    if (platform === "win32") {
      record.stop.method = "taskkill-tree";
      record.stop.forced = true;
      await taskkillWindowsTree(child.pid);
      let exited = await awaitExit(stopWaitMs);
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already be gone.
        }
        exited = await awaitExit(500);
      }
      if (!exited) {
        stopError = "The development server process did not exit after the Windows process tree was terminated.";
      }
    } else {
      record.stop.method = "process-group";
      const signalGroup = (signal) => {
        try {
          process.kill(-child.pid, signal);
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
      let exited = await awaitExit(graceMs);
      if (!exited) {
        record.stop.forced = true;
        signalGroup("SIGKILL");
        exited = await awaitExit(stopWaitMs);
      }
      if (exited) {
        try {
          process.kill(-child.pid, 0);
          record.stop.forced = true;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // The process group is gone.
          }
        } catch {
          // The process group is gone.
        }
      } else {
        stopError = "The development server process group did not exit after termination signals.";
      }
    }
    record.stop.stoppedAt = toIso(now);
    record.stop.durationMs = Math.max(0, Date.now() - stopStart);
    updateLogs();
    if (stopError) {
      record.stop.error = stopError;
      record.stop.completed = false;
      if (record.status === "ready") record.status = "stop-failed";
      record.error = { code: "SERVER_CLEANUP_FAILED", message: stopError };
    } else {
      record.stop.completed = true;
    }
    return record.stop;
  };

  try {
    child = spawnProcess(resolved.executable, resolved.args, {
      cwd: resolved.cwd,
      env: resolved.env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
      detached: platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    spawnError = {
      code: error?.code ?? "SPAWN_ERROR",
      message: error?.message ?? "Could not start the development server process.",
    };
  }
  if (child) {
    if (child.pid) {
      record.startedByAgentQa = true;
      record.process.pid = child.pid;
    }
    child.stdout?.on("data", (chunk) => {
      stdoutCapture.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrCapture.push(chunk);
    });
    child.once("error", (error) => {
      spawnError = {
        code: error?.code ?? "SPAWN_ERROR",
        message: error?.message ?? "Could not start the development server process.",
      };
    });
    child.once("exit", (code, signal) => {
      exitInfo = {
        code: typeof code === "number" ? code : null,
        signal: signal ?? null,
      };
      record.process.exitCode = exitInfo.code;
      record.process.signal = exitInfo.signal;
      record.process.exitedAt = toIso(now);
    });
  }

  const failStartup = async (code, message) => {
    updateLogs();
    record.error = { code, message };
    if (code === "SERVER_START_FAILED") record.status = "start-failed";
    else if (code === "SERVER_EXITED_EARLY") record.status = "exited-early";
    else if (code === "SERVER_READINESS_TIMEOUT") record.status = "readiness-timeout";
    if (record.startedByAgentQa) {
      await stopManagedServer();
      if (record.error === null || record.error.code !== "SERVER_CLEANUP_FAILED") {
        record.error = { code, message };
      }
    } else {
      record.stop.completed = true;
      record.stop.method = "not-started";
    }
    throw new DevelopmentServerError(code, message, { record });
  };

  if (spawnError) {
    await failStartup(
      "SERVER_START_FAILED",
      `The development server could not start: ${spawnError.message}`,
    );
  }

  const startedWall = Date.now();
  const deadline = startedWall + effectiveReadinessTimeout;
  try {
    while (true) {
      if (spawnError) {
        await failStartup(
          "SERVER_START_FAILED",
          `The development server could not start: ${spawnError.message}`,
        );
      }
      if (exitInfo) {
        await failStartup(
          "SERVER_EXITED_EARLY",
          `The development server exited before it was ready (exit code ${exitInfo.code ?? "none"}, signal ${exitInfo.signal ?? "none"}).`,
        );
      }
      if (!child || !child.pid) {
        await delay(25);
        if (spawnError) continue;
        if (!child || !child.pid) {
          spawnError = {
            code: "SPAWN_ERROR",
            message: "The development server process did not start.",
          };
          continue;
        }
      }
      if (Date.now() >= deadline) {
        await failStartup(
          "SERVER_READINESS_TIMEOUT",
          `The development server was not ready within ${effectiveReadinessTimeout} ms.`,
        );
      }
      record.readinessProbes += 1;
      const probeResult = await probe(base.normalized, { timeoutMs: probeTimeoutMs });
      if (probeResult?.ready === true) {
        record.status = "ready";
        record.readyAt = toIso(now);
        record.readinessDurationMs = Math.max(0, Date.now() - startedWall);
        updateLogs();
        return {
          record,
          startedAt,
          get child() {
            return child;
          },
          stop: stopManagedServer,
        };
      }
      if (Date.now() >= deadline) {
        await failStartup(
          "SERVER_READINESS_TIMEOUT",
          `The development server was not ready within ${effectiveReadinessTimeout} ms.`,
        );
      }
      await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  } catch (error) {
    if (error instanceof DevelopmentServerError) throw error;
    await failStartup(
      "SERVER_START_FAILED",
      `The development server could not start: ${error?.message ?? "unexpected error"}`,
    );
  }
}

export { delay as serverDelay };
