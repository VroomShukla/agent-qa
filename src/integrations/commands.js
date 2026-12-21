import { findIntegration, listIntegrations, resolveProjectIntegration } from "./index.js";

function describeStatus(status) {
  const lines = [
    `Integration: ${status.name ?? status.id} (${status.id})`,
    `Installed: ${status.installed ? "yes" : "no"}`,
  ];
  if (typeof status.working === "boolean") lines.push(`Working: ${status.working ? "yes" : "no"}`);
  if (status.activation) lines.push(`Activation: ${status.activation}`);
  lines.push(`State: ${status.state}`);
  if (status.message) lines.push(`Message: ${status.message}`);
  return `${lines.join("\n")}\n`;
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
  if (args.length > 1) {
    output.write("Usage: agent-qa integrations status [agent]\n");
    return 1;
  }

  if (args.length === 1) {
    const agentName = args[0];
    const integration = findIntegration(agentName);
    if (!integration) {
      output.write(`No dedicated integration exists for "${agentName}". Agent QA still works with custom or unknown agents.\n`);
      return 0;
    }
    const status = await integration.status({ cwd, config: null, agentName });
    output.write(describeStatus({ ...status, id: integration.id, name: integration.name }));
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
    output.write(`No dedicated integration exists for "${project.agentName}". Agent QA still works with custom or unknown agents.\n`);
    return 0;
  }

  const { integration } = project;
  const status = await integration.status({ cwd, config: project.config, agentName: project.agentName });
  output.write(describeStatus({ ...status, id: integration.id, name: integration.name }));
  return 0;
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
