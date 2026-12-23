import { join, resolve } from "node:path";
import { isPromptCaptureEnabled, readProjectConfig, writeProjectConfig } from "../config.js";
import { detectProject, ensureProjectDirectories } from "../init.js";
import { findIntegration } from "./index.js";

export const setupHelpText = `Usage: agent-qa setup [options]

Options:
  --agent <name>               Coding agent name or alias (for example "Claude Code", "Codex", "gemini")
  --server-command <command>   Development server command for browser checks
  --enable-prompt-capture      Enable local prompt capture (disabled by default)
  --json                       Print machine-readable JSON

The setup command initializes an uninitialized project when --agent is supplied.
It saves configuration, installs the selected integration, runs its self-test, and preserves existing settings.`;

function parseSetupArgs(args) {
  const options = {
    agent: null,
    serverCommand: undefined,
    enablePromptCapture: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--enable-prompt-capture") {
      options.enablePromptCapture = true;
    } else if (arg === "--agent" || arg === "--server-command") {
      const value = args[index + 1];
      if (typeof value !== "string" || !value.trim()) {
        return { error: `Missing value for ${arg}.` };
      }
      if (arg === "--agent") options.agent = value.trim();
      else options.serverCommand = value.trim();
      index += 1;
    } else if (arg.startsWith("--agent=") || arg.startsWith("--server-command=")) {
      const equals = arg.indexOf("=");
      const key = arg.slice(0, equals);
      const value = arg.slice(equals + 1).trim();
      if (!value) return { error: `Missing value for ${key}.` };
      if (key === "--agent") options.agent = value;
      else options.serverCommand = value;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else {
      return { error: `Unexpected argument: ${arg}` };
    }
  }
  return { options };
}

function writeFailure(output, json, message) {
  if (json) output.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  else output.write(`${message}\n`);
  return 1;
}

function formatSetupResult(result) {
  const lines = [
    result.ok ? "Agent QA setup complete." : "Agent QA setup needs attention.",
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
    lines.push("Prompt capture stays off until you opt in with 'agent-qa setup --enable-prompt-capture' or 'agent-qa tasks enable'.");
  }
  if (result.note) lines.push(`Next: ${result.note}`);
  return `${lines.join("\n")}\n`;
}

export async function runSetupCommand({ args = [], cwd = process.cwd(), output }) {
  const parsed = parseSetupArgs(args);
  if (parsed.error) {
    writeFailure(output, args.includes("--json"), `${parsed.error}\n${setupHelpText}`);
    return 1;
  }
  const options = parsed.options;
  if (options.help) {
    output.write(`${setupHelpText}\n`);
    return 0;
  }

  const root = resolve(cwd);
  let config;
  try {
    config = await readProjectConfig(root);
  } catch (error) {
    return writeFailure(output, options.json, error.message);
  }

  if (!config && !options.agent) {
    return writeFailure(
      output,
      options.json,
      "Agent QA is not initialized in this project. Run 'agent-qa setup --agent <name>' or 'agent-qa init' first.",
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
    await ensureProjectDirectories(root);
    created = true;
    changed = true;
  } else {
    const currentAgent = config.codingAgent && typeof config.codingAgent === "object" && !Array.isArray(config.codingAgent)
      ? { ...config.codingAgent }
      : null;

    if (options.agent) {
      const nextAgent = { ...(currentAgent ?? {}), name: integration?.name ?? options.agent, source: "user" };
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
        config.developmentServer && typeof config.developmentServer === "object" && !Array.isArray(config.developmentServer)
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
        config.promptCapture && typeof config.promptCapture === "object" && !Array.isArray(config.promptCapture)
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

  if (created || changed) {
    await ensureProjectDirectories(root);
    await writeProjectConfig(root, config);
  }

  let status = null;
  if (integration) {
    try {
      await integration.install({ cwd: root, config, agentName });
    } catch (error) {
      return writeFailure(output, options.json, `Could not install ${integration.name} integration: ${error.message}`);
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
      : "No dedicated integration exists for this agent. Use 'agent-qa tasks add' to capture prompts manually.",
  };

  if (!healthy && integration) {
    result.error = status?.message ?? "Integration installation did not pass its health checks.";
  }
  if (options.json) output.write(`${JSON.stringify(result, null, 2)}\n`);
  else output.write(formatSetupResult(result));
  return healthy ? 0 : 1;
}
