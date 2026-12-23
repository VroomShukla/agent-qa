import { isPromptCaptureEnabled, readProjectConfig } from "../config.js";
import { findIntegration, listIntegrations, resolveProjectIntegration } from "./index.js";

function describeStatus(status) {
  const lines = [
    `Integration: ${status.name ?? status.id} (${status.id})`,
    `Installed: ${status.installed ? "yes" : "no"}`,
  ];
  if (typeof status.working === "boolean") lines.push(`Working: ${status.working ? "yes" : "no"}`);
  if (typeof status.current === "boolean") lines.push(`Hook runtime: ${status.current ? "current" : "outdated"}`);
  if (status.activation) lines.push(`Activation: ${status.activation}`);
  if (typeof status.promptCaptureEnabled === "boolean") {
    lines.push(`Prompt capture: ${status.promptCaptureEnabled ? "enabled" : "disabled"}`);
  }
  if (status.matchesConfiguredAgent === false) {
    lines.push(`Configured agent mismatch: saved agent is ${status.configuredAgent ?? "unknown"}.`);
  }
  lines.push(`State: ${status.state}`);
  if (status.message) lines.push(`Message: ${status.message}`);
  return `${lines.join("\n")}\n`;
}

function parseTargetArgs(args, usage) {
  let agentName = null;
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, usage };
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}`, usage };
    } else if (agentName !== null) {
      return { error: "Too many arguments.", usage };
    } else {
      agentName = arg;
    }
  }
  return { agentName, json };
}

function enrichStatus(status, integration, config) {
  const configuredIntegration = config?.codingAgent
    ? findIntegration(config.codingAgent.id ?? config.codingAgent.name)
    : null;
  const configuredAgent =
    typeof config?.codingAgent?.name === "string" && config.codingAgent.name.trim()
      ? config.codingAgent.name
      : typeof config?.codingAgent?.id === "string"
        ? config.codingAgent.id
        : null;
  return {
    ...status,
    id: integration.id,
    name: integration.name,
    capabilities: status.capabilities ?? integration.capabilities ?? {},
    activation: status.activation ?? integration.activation ?? null,
    trustNote: integration.trustNote ?? null,
    promptCaptureEnabled: isPromptCaptureEnabled(config),
    configuredAgent,
    configuredIntegrationId: configuredIntegration?.id ?? null,
    matchesConfiguredAgent: configuredIntegration
      ? configuredIntegration.id === integration.id
      : config?.codingAgent
        ? false
        : null,
  };
}

async function readConfigSafely(cwd, { required = false } = {}) {
  try {
    return { config: await readProjectConfig(cwd), error: null };
  } catch (error) {
    if (required) return { config: null, error: error.message };
    return { config: null, error: null };
  }
}

export async function runListCommand({ output }) {
  output.write("Available integrations:\n");
  for (const adapter of listIntegrations()) {
    const state = adapter.implemented ? "implemented" : "not implemented yet";
    const description = adapter.description ? ` - ${adapter.description}` : "";
    output.write(`  ${adapter.id.padEnd(20)} ${adapter.name} (${state})${description}\n`);
  }
  return 0;
}

export async function runStatusCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseTargetArgs(args, "Usage: agent-qa integrations status [agent] [--json]");
  if (parsed.help) {
    output.write(`${parsed.usage}\n`);
    return 0;
  }
  if (parsed.error) {
    output.write(`${parsed.error}\n${parsed.usage}\n`);
    return 1;
  }

  if (parsed.agentName) {
    const agentName = parsed.agentName;
    const integration = findIntegration(agentName);
    if (!integration) {
      const message = `No dedicated integration exists for "${agentName}". Agent QA still works with custom or unknown agents.`;
      if (parsed.json) {
        output.write(`${JSON.stringify({ integration: null, agentName, message }, null, 2)}\n`);
      } else {
        output.write(`${message}\n`);
      }
      return 0;
    }
    const { config } = await readConfigSafely(cwd);
    const status = await integration.status({ cwd, config, agentName });
    const enriched = enrichStatus(status, integration, config);
    output.write(parsed.json ? `${JSON.stringify(enriched, null, 2)}\n` : describeStatus(enriched));
    return 0;
  }

  const project = await resolveProjectIntegration(cwd);
  if (!project.config) {
    output.write("Agent QA is not initialized in this project. Run 'agent-qa init' first.\n");
    return 1;
  }
  if (!project.agentName) {
    output.write("No coding agent is saved in .agent-qa/config.json. Run 'agent-qa init' to choose one.\n");
    return 0;
  }
  if (!project.integration) {
    const message = `No dedicated integration exists for "${project.agentName}". Agent QA still works with custom or unknown agents.`;
    if (parsed.json) {
      output.write(
        `${JSON.stringify(
          {
            integration: null,
            agentName: project.agentName,
            promptCaptureEnabled: isPromptCaptureEnabled(project.config),
            message,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      output.write(`${message}\n`);
    }
    return 0;
  }

  const { integration } = project;
  const status = await integration.status({ cwd, config: project.config, agentName: project.agentName });
  const enriched = enrichStatus(status, integration, project.config);
  output.write(parsed.json ? `${JSON.stringify(enriched, null, 2)}\n` : describeStatus(enriched));
  return 0;
}

function formatDoctorResult(result) {
  const lines = [
    `Integration health: ${result.integration ? `${result.integration.name} (${result.integration.id})` : result.agentName ?? "none"}`,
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

export async function runDoctorCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseTargetArgs(args, "Usage: agent-qa integrations doctor [agent] [--json]");
  if (parsed.help) {
    output.write(`${parsed.usage}\n`);
    return 0;
  }
  if (parsed.error) {
    output.write(`${parsed.error}\n${parsed.usage}\n`);
    return 1;
  }

  const { config, error: configError } = await readConfigSafely(cwd, { required: true });
  let integration = null;
  let agentName = parsed.agentName;
  let lookupError = null;

  if (parsed.agentName) {
    integration = findIntegration(parsed.agentName);
    if (!integration) {
      lookupError = `No dedicated integration exists for "${parsed.agentName}".`;
    }
  } else if (!config) {
    lookupError = configError ?? "Agent QA is not initialized in this project. Run 'agent-qa setup' or 'agent-qa init' first.";
  } else {
    const selected = config.codingAgent?.id ?? config.codingAgent?.name ?? null;
    if (!selected) {
      lookupError = "No coding agent is saved in .agent-qa/config.json. Run 'agent-qa setup --agent <name>'.";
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
      "Agent QA is not initialized in this project. Run 'agent-qa setup --agent <name>' or 'agent-qa init' first.",
    );
  } else {
    addCheck("configuration", true, "info", "Agent QA configuration was read.");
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
      const configuredIntegration = findIntegration(config.codingAgent?.id ?? config.codingAgent?.name);
      const matches = configuredIntegration?.id === integration.id;
      addCheck(
        "configured-agent",
        matches,
        "error",
        matches
          ? `Saved coding agent matches ${integration.name}.`
          : `Saved coding agent is "${configuredName}", not ${integration.name}. Run 'agent-qa setup --agent ${integration.name}'.`,
      );
    }

    status = await integration.status({ cwd, config, agentName: agentName ?? integration.name });
    addCheck(
      "hooks-registered",
      status.installed === true,
      "error",
      status.installed === true
        ? "Agent QA hooks are registered."
        : status.message ?? "Agent QA hooks are not registered.",
    );
    addCheck(
      "hook-runtime-current",
      status.current === true,
      "error",
      status.current === true
        ? "The installed hook script matches the bundled runtime."
        : "The hook script is missing or older than the bundled runtime. Run 'agent-qa integrations install' to repair it.",
    );
    addCheck(
      "self-test",
      status.working === true,
      "error",
      status.working === true
        ? "The installed hook script passed its self-test."
        : "The installed hook script did not pass its self-test. Run 'agent-qa integrations install' to repair it.",
    );
    const captureEnabled = isPromptCaptureEnabled(config);
    addCheck(
      "prompt-capture",
      captureEnabled,
      captureEnabled ? "info" : "warning",
      captureEnabled
        ? "Prompt capture is enabled."
        : "Prompt capture is disabled. Run 'agent-qa setup --enable-prompt-capture' or 'agent-qa tasks enable' to capture prompts.",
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

  output.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatDoctorResult(result));
  return result.ok ? 0 : 1;
}

async function resolveCommandTarget({ args, cwd, usage, output }) {
  if (args.length > 1) {
    output.write(`Usage: ${usage}\n`);
    return { code: 1 };
  }

  const agentName = args[0];
  if (agentName) {
    const integration = findIntegration(agentName);
    if (!integration) {
      output.write(`No dedicated integration exists for "${agentName}". Agent QA still works with custom or unknown agents.\n`);
      return { code: 1 };
    }
    return { integration, agentName, config: null };
  }

  const project = await resolveProjectIntegration(cwd);
  if (!project.config) {
    output.write("Agent QA is not initialized in this project. Run 'agent-qa init' first.\n");
    return { code: 1 };
  }
  if (!project.agentName) {
    output.write("No coding agent is saved in .agent-qa/config.json. Run 'agent-qa init' to choose one.\n");
    return { code: 1 };
  }
  if (!project.integration) {
    output.write(`No dedicated integration exists for "${project.agentName}". Agent QA still works with custom or unknown agents.\n`);
    return { code: 1 };
  }
  return { integration: project.integration, agentName: project.agentName, config: project.config };
}

export async function runInstallCommand({ args = [], cwd = process.cwd(), output }) {
  const target = await resolveCommandTarget({ args, cwd, usage: "agent-qa integrations install [agent]", output });
  if (target.code !== undefined) return target.code;

  if (!target.integration.implemented) {
    output.write(`The ${target.integration.name} integration is not implemented yet.\n`);
    return 1;
  }

  const result = await target.integration.install({ cwd, config: target.config, agentName: target.agentName });
  output.write(`Installed ${target.integration.name} integration.\n`);
  if (result?.settingsPath) output.write(`Settings: ${result.settingsPath}\n`);
  if (result?.hooksPath) output.write(`Hooks file: ${result.hooksPath}\n`);
  if (result?.scriptPath) output.write(`Hook script: ${result.scriptPath}\n`);
  if (result?.events?.length) output.write(`Hooks: ${result.events.join(", ")}\n`);
  if (result?.activation) output.write(`Activation: ${result.activation}\n`);
  if (result?.note) output.write(`Note: ${result.note}\n`);
  return 0;
}

export async function runRemoveCommand({ args = [], cwd = process.cwd(), output }) {
  const target = await resolveCommandTarget({ args, cwd, usage: "agent-qa integrations remove [agent]", output });
  if (target.code !== undefined) return target.code;

  if (!target.integration.implemented) {
    output.write(`The ${target.integration.name} integration is not implemented yet.\n`);
    return 1;
  }

  await target.integration.remove({ cwd, config: target.config, agentName: target.agentName });
  output.write(`Removed ${target.integration.name} integration.\n`);
  return 0;
}
