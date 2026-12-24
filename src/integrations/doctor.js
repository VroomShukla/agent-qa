import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPromptCaptureEnabled, readProjectConfig } from "../config.js";
import { findIntegration } from "./index.js";

function insideRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function configReadResult(required, message) {
  if (required) return { config: null, error: message };
  return { config: null, error: null };
}

export async function readConfigSafely(cwd, { required = false } = {}) {
  const root = resolve(cwd);
  let rootReal = root;
  try {
    rootReal = await realpath(root);
  } catch {
    // The checks below report inaccessible paths without echoing file data.
  }
  const agentQaDir = join(root, ".agent-qa");
  let rootInfo;
  try {
    rootInfo = await lstat(agentQaDir);
  } catch (error) {
    if (error.code === "ENOENT") return { config: null, error: null };
    return configReadResult(
      required,
      `Could not read .agent-qa/config.json (${error.code ?? "read error"}).`,
    );
  }
  if (rootInfo.isSymbolicLink()) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because .agent-qa is a symbolic link or junction.",
    );
  }
  if (!rootInfo.isDirectory()) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because .agent-qa is not a directory.",
    );
  }
  let agentQaReal;
  try {
    agentQaReal = await realpath(agentQaDir);
  } catch (error) {
    return configReadResult(
      required,
      `Could not read .agent-qa/config.json (${error.code ?? "read error"}).`,
    );
  }
  if (!insideRoot(rootReal, agentQaReal)) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because .agent-qa resolves outside the project.",
    );
  }

  const configPath = join(agentQaDir, "config.json");
  let configInfo;
  try {
    configInfo = await lstat(configPath);
  } catch (error) {
    if (error.code === "ENOENT") return { config: null, error: null };
    return configReadResult(
      required,
      `Could not read .agent-qa/config.json (${error.code ?? "read error"}).`,
    );
  }
  if (configInfo.isSymbolicLink() || !configInfo.isFile()) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because it is not a regular file.",
    );
  }
  if (Number(configInfo.nlink) > 1) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because it has more than one hard link.",
    );
  }
  let configReal;
  try {
    configReal = await realpath(configPath);
  } catch (error) {
    return configReadResult(
      required,
      `Could not read .agent-qa/config.json (${error.code ?? "read error"}).`,
    );
  }
  if (!insideRoot(rootReal, configReal)) {
    return configReadResult(
      required,
      "Could not read .agent-qa/config.json because it resolves outside the project.",
    );
  }
  try {
    return { config: await readProjectConfig(cwd), error: null };
  } catch (error) {
    if (required) return { config: null, error: error.message };
    return { config: null, error: null };
  }
}

export function formatDoctorResult(result) {
  const lines = [
    `Integration health: ${
      result.integration
        ? `${result.integration.name} (${result.integration.id})`
        : result.agentName ?? "none"
    }`,
    `Result: ${result.ok ? "OK" : "FAILED"}`,
  ];
  for (const check of result.checks) {
    const label = check.ok ? "OK" : check.level === "warning" ? "WARN" : "FAIL";
    lines.push(`${label}: ${check.message}`);
  }
  if (result.activation) lines.push(`Activation: ${result.activation}`);
  if (result.trustNote) lines.push(`Trust: ${result.trustNote}`);
  return `${lines.join("\n")}\n`;
}

export async function collectIntegrationDoctorResult({
  cwd,
  requestedAgent = null,
  config = null,
  configError = null,
}) {
  let integration = null;
  let agentName = requestedAgent;
  let lookupError = null;

  if (requestedAgent) {
    integration = findIntegration(requestedAgent);
    if (!integration) {
      lookupError = `No dedicated integration exists for "${requestedAgent}".`;
    }
  } else if (!config) {
    lookupError =
      configError ??
      "Veriqo is not initialized in this project. Run 'veriqo setup' or 'veriqo init' first.";
  } else {
    const selected = config.codingAgent?.id ?? config.codingAgent?.name ?? null;
    if (!selected) {
      lookupError =
        "No coding agent is saved in .agent-qa/config.json. Run 'veriqo setup --agent <name>'.";
    } else {
      integration = findIntegration(selected);
      agentName = config.codingAgent?.name ?? selected;
      if (!integration) {
        lookupError = `No dedicated integration exists for "${agentName}".`;
      }
    }
  }

  const checks = [];
  const addCheck = (id, ok, level, message) => {
    checks.push({ id, ok: Boolean(ok), level, message });
  };

  if (configError) {
    addCheck("configuration", false, "error", configError);
  } else if (!config) {
    addCheck(
      "configuration",
      false,
      "error",
      "Veriqo is not initialized in this project. Run 'veriqo setup --agent <name>' or 'veriqo init' first.",
    );
  } else {
    addCheck("configuration", true, "info", "Veriqo configuration was read.");
  }

  if (lookupError && !integration) {
    addCheck("dedicated-integration", false, "error", lookupError);
  }

  let status = null;
  if (integration) {
    addCheck(
      "dedicated-integration",
      true,
      "info",
      `Found the ${integration.name} integration.`,
    );
    if (config) {
      const configuredName = config.codingAgent?.name ?? config.codingAgent?.id ?? "unknown";
      const configuredIntegration = findIntegration(
        config.codingAgent?.id ?? config.codingAgent?.name,
      );
      const matches = configuredIntegration?.id === integration.id;
      addCheck(
        "configured-agent",
        matches,
        "error",
        matches
          ? `Saved coding agent matches ${integration.name}.`
          : `Saved coding agent is "${configuredName}", not ${integration.name}. Run 'veriqo setup --agent ${integration.name}'.`,
      );
    }

    status = await integration.status({ cwd, config, agentName: agentName ?? integration.name });
    addCheck(
      "hooks-registered",
      status.installed === true,
      "error",
      status.installed === true
        ? "Veriqo hooks are registered."
        : status.message ?? "Veriqo hooks are not registered.",
    );
    addCheck(
      "hook-runtime-current",
      status.current === true,
      "error",
      status.current === true
        ? "The installed hook script matches the bundled runtime."
        : "The hook script is missing or older than the bundled runtime. Run 'veriqo integrations install' to repair it.",
    );
    addCheck(
      "self-test",
      status.working === true,
      "error",
      status.working === true
        ? "The installed hook script passed its self-test."
        : "The installed hook script did not pass its self-test. Run 'veriqo integrations install' to repair it.",
    );
    const captureEnabled = isPromptCaptureEnabled(config);
    addCheck(
      "prompt-capture",
      captureEnabled,
      captureEnabled ? "info" : "warning",
      captureEnabled
        ? "Prompt capture is enabled."
        : "Prompt capture is disabled. Run 'veriqo setup --enable-prompt-capture' or 'veriqo tasks enable' to capture prompts.",
    );
  }

  const result = {
    ok: checks.every((check) => check.ok || check.level === "warning"),
    agentName: agentName ?? null,
    integration: integration ? { id: integration.id, name: integration.name } : null,
    configuredAgent:
      typeof config?.codingAgent?.name === "string"
        ? config.codingAgent.name
        : typeof config?.codingAgent?.id === "string"
          ? config.codingAgent.id
          : null,
    promptCaptureEnabled: isPromptCaptureEnabled(config),
    activation: status?.activation ?? integration?.activation ?? null,
    trustNote: integration?.trustNote ?? null,
    capabilities: status?.capabilities ?? integration?.capabilities ?? {},
    checks,
    status,
  };
  return result;
}
