import { parseCommandArgs } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import { CliError, writeJson } from "../cli/errors.js";
import {
  integrationDoctorHelpText,
  integrationInstallHelpText,
  integrationRemoveHelpText,
  integrationStatusHelpText,
  integrationsListHelpText,
  getUsage,
} from "../cli/help.js";
import { isPromptCaptureEnabled, readProjectConfig } from "../config.js";
import {
  collectIntegrationDoctorResult,
  formatDoctorResult,
  readConfigSafely,
} from "./doctor.js";
import { findIntegration, listIntegrations, resolveProjectIntegration } from "./index.js";

function describeStatus(status) {
  const lines = [
    `Integration: ${status.name ?? status.id} (${status.id})`,
    `Installed: ${status.installed ? "yes" : "no"}`,
  ];
  if (typeof status.working === "boolean") lines.push(`Working: ${status.working ? "yes" : "no"}`);
  if (typeof status.current === "boolean") {
    lines.push(`Hook runtime: ${status.current ? "current" : "outdated"}`);
  }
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

function parseTargetArgs(args, key) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS[key];
  return parseCommandArgs(args, optionSpec, { usage: getUsage(key), ...parseOptions });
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

async function requireConfig(cwd) {
  try {
    return await readProjectConfig(cwd);
  } catch (error) {
    throw new CliError(error.message, { code: "CONFIG_READ_FAILED", cause: error });
  }
}

async function resolveProjectIntegrationForCommand(cwd) {
  try {
    return await resolveProjectIntegration(cwd);
  } catch (error) {
    throw new CliError(error.message, { code: "CONFIG_READ_FAILED", cause: error });
  }
}

export async function runListCommand({ args = [], output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["integrations list"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("integrations list"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(integrationsListHelpText);
    return 0;
  }
  const entries = listIntegrations().map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    implemented: Boolean(adapter.implemented),
    description: adapter.description ?? "",
    aliases: [...(adapter.aliases ?? [])],
  }));
  if (parsed.options.json) {
    writeJson(output, { integrations: entries });
    return 0;
  }
  output.write("Available integrations:\n");
  for (const adapter of entries) {
    const state = adapter.implemented ? "implemented" : "not implemented yet";
    const description = adapter.description ? ` - ${adapter.description}` : "";
    output.write(`  ${adapter.id.padEnd(20)} ${adapter.name} (${state})${description}\n`);
  }
  return 0;
}

export async function runStatusCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseTargetArgs(args, "integrations status");
  if (parsed.help) {
    output.write(integrationStatusHelpText);
    return 0;
  }
  const json = parsed.options.json === true;
  const requestedAgent = parsed.positionals[0] ?? null;

  if (requestedAgent) {
    const integration = findIntegration(requestedAgent);
    if (!integration) {
      const message = `No dedicated integration exists for "${requestedAgent}". Veriqo still works with custom or unknown agents.`;
      if (json) {
        writeJson(output, { integration: null, agentName: requestedAgent, message });
      } else {
        output.write(`${message}\n`);
      }
      return 0;
    }
    const config = await requireConfig(cwd);
    const status = await integration.status({ cwd, config, agentName: requestedAgent });
    const enriched = enrichStatus(status, integration, config);
    if (json) writeJson(output, enriched);
    else output.write(describeStatus(enriched));
    return 0;
  }

  const project = await resolveProjectIntegrationForCommand(cwd);
  if (!project.config) {
    throw new CliError("Veriqo is not initialized in this project. Run 'veriqo init' first.", {
      code: "NOT_INITIALIZED",
      hint: "Run 'veriqo init' or 'veriqo setup --agent <name>' first.",
      usage: getUsage("integrations status"),
    });
  }
  if (!project.agentName) {
    const message = "No coding agent is saved in .agent-qa/config.json. Run 'veriqo init' to choose one.";
    if (json) {
      writeJson(output, {
        integration: null,
        agentName: null,
        promptCaptureEnabled: isPromptCaptureEnabled(project.config),
        message,
      });
    } else {
      output.write(`${message}\n`);
    }
    return 0;
  }
  if (!project.integration) {
    const message = `No dedicated integration exists for "${project.agentName}". Veriqo still works with custom or unknown agents.`;
    if (json) {
      writeJson(output, {
        integration: null,
        agentName: project.agentName,
        promptCaptureEnabled: isPromptCaptureEnabled(project.config),
        message,
      });
    } else {
      output.write(`${message}\n`);
    }
    return 0;
  }

  const { integration } = project;
  const status = await integration.status({
    cwd,
    config: project.config,
    agentName: project.agentName,
  });
  const enriched = enrichStatus(status, integration, project.config);
  if (json) writeJson(output, enriched);
  else output.write(describeStatus(enriched));
  return 0;
}

export async function runDoctorCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseTargetArgs(args, "integrations doctor");
  if (parsed.help) {
    output.write(integrationDoctorHelpText);
    return 0;
  }
  const json = parsed.options.json === true;
  const { config, error: configError } = await readConfigSafely(cwd, { required: true });
  const result = await collectIntegrationDoctorResult({
    cwd,
    requestedAgent: parsed.positionals[0] ?? null,
    config,
    configError,
  });
  if (json) writeJson(output, result);
  else output.write(formatDoctorResult(result));
  return result.ok ? 0 : 1;
}

async function resolveCommandTarget({ args, cwd, key, helpText }) {
  const parsed = parseTargetArgs(args, key);
  if (parsed.help) {
    return { helpText };
  }
  const json = parsed.options.json === true;
  const requestedAgent = parsed.positionals[0] ?? null;
  if (requestedAgent) {
    const integration = findIntegration(requestedAgent);
    if (!integration) {
      throw new CliError(
        `No dedicated integration exists for "${requestedAgent}". Veriqo still works with custom or unknown agents.`,
        { code: "INTEGRATION_NOT_FOUND", usage: getUsage(key) },
      );
    }
    return { integration, agentName: requestedAgent, config: null, json };
  }

  const project = await resolveProjectIntegrationForCommand(cwd);
  if (!project.config) {
    throw new CliError("Veriqo is not initialized in this project. Run 'veriqo init' first.", {
      code: "NOT_INITIALIZED",
      hint: "Run 'veriqo init' or 'veriqo setup --agent <name>' first.",
      usage: getUsage(key),
    });
  }
  if (!project.agentName) {
    throw new CliError(
      "No coding agent is saved in .agent-qa/config.json. Run 'veriqo init' to choose one.",
      { code: "AGENT_NOT_CONFIGURED", usage: getUsage(key) },
    );
  }
  if (!project.integration) {
    throw new CliError(
      `No dedicated integration exists for "${project.agentName}". Veriqo still works with custom or unknown agents.`,
      { code: "INTEGRATION_NOT_FOUND", usage: getUsage(key) },
    );
  }
  return {
    integration: project.integration,
    agentName: project.agentName,
    config: project.config,
    json,
  };
}

export async function runInstallCommand({ args = [], cwd = process.cwd(), output }) {
  const target = await resolveCommandTarget({
    args,
    cwd,
    key: "integrations install",
    helpText: integrationInstallHelpText,
  });
  if (target.helpText) {
    output.write(target.helpText);
    return 0;
  }
  if (!target.integration.implemented) {
    throw new CliError(`The ${target.integration.name} integration is not implemented yet.`, {
      code: "INTEGRATION_NOT_IMPLEMENTED",
      usage: getUsage("integrations install"),
    });
  }

  const result = await target.integration.install({
    cwd,
    config: target.config,
    agentName: target.agentName,
  });
  if (target.json) {
    writeJson(output, {
      ok: true,
      agentName: target.agentName,
      integration: { id: target.integration.id, name: target.integration.name },
      ...(result ?? {}),
    });
    return 0;
  }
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
  const target = await resolveCommandTarget({
    args,
    cwd,
    key: "integrations remove",
    helpText: integrationRemoveHelpText,
  });
  if (target.helpText) {
    output.write(target.helpText);
    return 0;
  }
  if (!target.integration.implemented) {
    throw new CliError(`The ${target.integration.name} integration is not implemented yet.`, {
      code: "INTEGRATION_NOT_IMPLEMENTED",
      usage: getUsage("integrations remove"),
    });
  }

  await target.integration.remove({
    cwd,
    config: target.config,
    agentName: target.agentName,
  });
  if (target.json) {
    writeJson(output, {
      ok: true,
      removed: true,
      agentName: target.agentName,
      integration: { id: target.integration.id, name: target.integration.name },
    });
    return 0;
  }
  output.write(`Removed ${target.integration.name} integration.\n`);
  return 0;
}
