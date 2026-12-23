import { readProjectConfig } from "../config.js";
import claudeCodeAdapter from "./adapters/claude-code.js";
import cursorAdapter from "./adapters/cursor.js";
import geminiCliAdapter from "./adapters/gemini-cli.js";
import googleAntigravityAdapter from "./adapters/google-antigravity.js";
import openaiCodexAdapter from "./adapters/openai-codex.js";

export const integrations = Object.freeze([
  claudeCodeAdapter,
  openaiCodexAdapter,
  cursorAdapter,
  geminiCliAdapter,
  googleAntigravityAdapter,
]);

function normalize(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

export function listIntegrations() {
  return [...integrations];
}

export function findIntegration(agentName) {
  const key = normalize(agentName);
  if (!key) return null;

  return (
    integrations.find((adapter) =>
      [adapter.id, adapter.name, ...adapter.aliases].some((name) => normalize(name) === key),
    ) ?? null
  );
}

export async function resolveProjectIntegration(cwd = process.cwd()) {
  const config = await readProjectConfig(cwd);
  if (!config) return { config: null, agentName: null, integration: null };

  const agentName = typeof config.codingAgent?.name === "string" ? config.codingAgent.name : null;
  const agentId = typeof config.codingAgent?.id === "string" ? config.codingAgent.id : null;
  return {
    config,
    agentName,
    integration: (agentId ? findIntegration(agentId) : null) ?? findIntegration(agentName),
  };
}
