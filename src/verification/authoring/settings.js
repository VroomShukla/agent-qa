import { getProvider, listProviders } from "../../requirements/providers/index.js";
import { VerificationError } from "../errors.js";

export const AUTHORING_CONFIG_KEY = "verificationAuthoring";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function validateAuthoringEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { error: `Invalid endpoint URL: ${endpoint}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Endpoint URL must start with http:// or https://." };
  }
  if (url.username || url.password) {
    return {
      error:
        "Do not put credentials in the endpoint URL. Credentials are not stored in project configuration.",
    };
  }
  if (url.search || url.hash) {
    return {
      error:
        "Endpoint URL must not include a query string or fragment. Credentials are not stored in project configuration.",
    };
  }
  return { url };
}

export function isLocalAuthoringEndpoint(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) return true;
  try {
    return LOCAL_HOSTS.has(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

export function isCloudAuthoringProvider(provider, endpoint) {
  if (provider?.requiresApiKey) return true;
  return !isLocalAuthoringEndpoint(endpoint);
}

export function apiKeyStatusLine(provider, env = process.env) {
  const envName = provider?.apiKeyEnvVar;
  if (!provider?.requiresApiKey || !envName) return null;
  const value = env?.[envName];
  const isSet = typeof value === "string" && value.trim().length > 0;
  return isSet
    ? `API key: ${envName} is set.`
    : `API key: ${envName} is not set. Set it in your environment before you run 'agent-qa verify propose'.`;
}

export function resolveAuthoringSettings(config, { providerOverride = null } = {}) {
  const raw = config?.[AUTHORING_CONFIG_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VerificationError(
      "Verification authoring is not configured. Run 'agent-qa verify author configure --provider ollama --model <model>' or 'agent-qa verify author configure --provider gemini --model <model>' first.",
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  const providerId = typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!providerId || !model) {
    throw new VerificationError(
      "Verification authoring needs a provider and a model. Run 'agent-qa verify author configure --provider <provider> --model <model>' first.",
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  const provider = providerOverride ?? getProvider(providerId);
  if (!provider) {
    const available = listProviders()
      .map((item) => item.id)
      .join(", ");
    throw new VerificationError(
      `Unknown AI provider: ${providerId}. Available providers: ${available}.`,
      "UNKNOWN_PROVIDER",
    );
  }
  const providerConfigs =
    raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
      ? raw.providers
      : {};
  const providerConfig =
    providerConfigs[providerId] &&
    typeof providerConfigs[providerId] === "object" &&
    !Array.isArray(providerConfigs[providerId])
      ? providerConfigs[providerId]
      : {};
  const endpoint =
    typeof providerConfig.endpoint === "string" && providerConfig.endpoint.trim()
      ? providerConfig.endpoint.trim()
      : provider.defaultEndpoint ?? null;
  if (endpoint !== null) {
    const validated = validateAuthoringEndpoint(endpoint);
    if (validated.error) {
      throw new VerificationError(
        `The verification authoring endpoint is not valid: ${validated.error}`,
        "INVALID_ENDPOINT",
      );
    }
  }
  return { provider, settings: { provider: providerId, model, endpoint } };
}
