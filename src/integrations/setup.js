import { join, resolve } from "node:path";
import { parseCommandArgs } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import { CliError, writeJson } from "../cli/errors.js";
import { getUsage, setupHelpText } from "../cli/help.js";
import { isPromptCaptureEnabled, readProjectConfig, writeProjectConfig } from "../config.js";
import { detectProject, ensureProjectDirectories } from "../init.js";
import { findIntegration } from "./index.js";

export { setupHelpText };

function parseSetupArgs(args) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS.setup;
  return parseCommandArgs(args, optionSpec, {
    usage: getUsage("setup"),
    ...parseOptions,
  });
}

function formatSetupResult(result) {
  const lines = [
    result.ok ? "Veriqo setup complete." : "Veriqo setup needs attention.",
    `Agent: ${result.agent.name}${result.agent.id ? ` (${result.agent.id})` : " (custom)"}`,
    `Config: ${result.configPath}`,
  ];
  if (result.integration) {
    lines.push(`Integration: ${result.integration.name} (${result.integration.id})`);
    lines.push(`State: ${result.integration.state}`);
    lines.push(`Installed: ${result.integration.installed ? "yes" : "no"}`);
    lines.push(`Working: ${result.integration.working ? "yes" : "no"}`);
    if (result.integration.activation) lines.push(`Activation: ${result.integration.activation}`);
    if (result.integration.trustNote) lines.push(`Note: ${result.integration.trustNote}`);
  } else {
    lines.push("Integration: none");
  }
  lines.push(`Prompt capture: ${result.promptCaptureEnabled ? "enabled" : "disabled"}`);
  if (!result.promptCaptureEnabled) {
    lines.push(
      "Prompt capture stays off until you opt in with 'veriqo setup --enable-prompt-capture' or 'veriqo tasks enable'.",
    );
  }
  if (result.note) lines.push(`Next: ${result.note}`);
  return `${lines.join("\n")}\n`;
}

export async function runSetupCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseSetupArgs(args);
  if (parsed.help) {
    output.write(setupHelpText);
    return 0;
  }
  const options = {
    agent: parsed.options.agent ?? null,
    serverCommand: parsed.options.serverCommand,
    enablePromptCapture: parsed.options.enablePromptCapture === true,
    json: parsed.options.json === true,
  };

  const root = resolve(cwd);
  let config;
  try {
    config = await readProjectConfig(root);
  } catch (error) {
    throw new CliError(error.message, { code: "CONFIG_READ_FAILED", cause: error });
  }

  if (!config && !options.agent) {
    throw new CliError(
      "Veriqo is not initialized in this project. Run 'veriqo setup --agent <name>' or 'veriqo init' first.",
      {
        code: "NOT_INITIALIZED",
        hint: "Run 'veriqo setup --agent <name>' or 'veriqo init' first.",
        usage: getUsage("setup"),
      },
    );
  }

  let integration = null;
  if (options.agent) integration = findIntegration(options.agent);
  else if (config?.codingAgent) {
    integration =
      findIntegration(config.codingAgent.id ?? "") ??
      findIntegration(config.codingAgent.name ?? "");
  }

  let created = false;
  let changed = false;
  if (!config) {
    const project = await detectProject(root);
    config = {
      schemaVersion: 1,
      project: {
        name: project.name,
        root,
        setup: project.setup,
      },
      codingAgent: {
        name: integration?.name ?? options.agent,
        ...(integration ? { id: integration.id } : {}),
        source: "user",
      },
      developmentServer: {
        command: options.serverCommand ?? null,
        source: options.serverCommand ? "user" : "not provided",
      },
      ...(options.enablePromptCapture ? { promptCapture: { enabled: true } } : {}),
    };
    created = true;
    changed = true;
  } else {
    const currentAgent =
      config.codingAgent && typeof config.codingAgent === "object" && !Array.isArray(config.codingAgent)
        ? { ...config.codingAgent }
        : null;

    if (options.agent) {
      const nextAgent = {
        ...(currentAgent ?? {}),
        name: integration?.name ?? options.agent,
        source: "user",
      };
      if (integration) nextAgent.id = integration.id;
      else delete nextAgent.id;
      config.codingAgent = nextAgent;
      changed = true;
    } else if (integration && currentAgent && currentAgent.id !== integration.id) {
      config.codingAgent = { ...currentAgent, id: integration.id };
      changed = true;
    }

    if (options.serverCommand !== undefined) {
      const currentServer =
        config.developmentServer &&
        typeof config.developmentServer === "object" &&
        !Array.isArray(config.developmentServer)
          ? config.developmentServer
          : {};
      config.developmentServer = {
        ...currentServer,
        command: options.serverCommand,
        source: "user",
      };
      changed = true;
    }

    if (options.enablePromptCapture) {
      const currentCapture =
        config.promptCapture &&
        typeof config.promptCapture === "object" &&
        !Array.isArray(config.promptCapture)
          ? config.promptCapture
          : {};
      config.promptCapture = { ...currentCapture, enabled: true };
      changed = true;
    }
  }

  const agentName =
    typeof config.codingAgent?.name === "string" && config.codingAgent.name.trim()
      ? config.codingAgent.name
      : integration?.name ?? options.agent ?? "unknown";

  await ensureProjectDirectories(root);
  if (created || changed) {
    await writeProjectConfig(root, config);
  }

  let status = null;
  if (integration) {
    try {
      await integration.install({ cwd: root, config, agentName });
    } catch (error) {
      throw new CliError(`Could not install ${integration.name} integration: ${error.message}`, {
        code: error?.code ?? "INTEGRATION_INSTALL_FAILED",
        usage: getUsage("setup"),
        cause: error,
      });
    }
    status = await integration.status({ cwd: root, config, agentName });
  }

  const promptCaptureEnabled = isPromptCaptureEnabled(config);
  const healthy =
    !integration ||
    (status?.installed === true && status?.working === true && status?.current === true);
  const result = {
    ok: healthy,
    created,
    configPath: join(root, ".agent-qa", "config.json"),
    agent: {
      id: integration?.id ?? config.codingAgent?.id ?? null,
      name: agentName,
      custom: !integration,
    },
    integration: integration
      ? {
          id: integration.id,
          name: integration.name,
          state: status?.state ?? "unknown",
          installed: status?.installed === true,
          working: status?.working === true,
          current: status?.current === true,
          activation: status?.activation ?? integration.activation ?? null,
          trustNote: integration.trustNote ?? null,
          capabilities: status?.capabilities ?? integration.capabilities ?? {},
          message: status?.message ?? null,
        }
      : null,
    promptCaptureEnabled,
    note: integration
      ? integration.trustNote ?? null
      : "No dedicated integration exists for this agent. Use 'veriqo tasks add' to capture prompts manually.",
  };

  if (!healthy && integration) {
    result.error = status?.message ?? "Integration installation did not pass its health checks.";
  }
  if (options.json) writeJson(output, result);
  else output.write(formatSetupResult(result));
  return healthy ? 0 : 1;
}
