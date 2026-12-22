import { RequirementsError } from "../errors.js";

export const DEFAULT_OLLAMA_ENDPOINT = "http://localhost:11434";

const REACHABILITY_TIMEOUT_MS = 5000;
const GENERATION_TIMEOUT_MS = 120000;

export function normalizeEndpoint(endpoint) {
  const value =
    typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : DEFAULT_OLLAMA_ENDPOINT;
  return value.replace(/\/+$/, "");
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function installedModelNames(data) {
  if (!data || !Array.isArray(data.models)) return [];
  return data.models
    .map((model) => {
      if (typeof model?.name === "string" && model.name) return model.name;
      if (typeof model?.model === "string" && model.model) return model.model;
      return null;
    })
    .filter(Boolean);
}

export function modelIsInstalled(installedModels, wantedModel) {
  const wanted = String(wantedModel ?? "").trim();
  if (!wanted) return false;
  const candidates = new Set([wanted]);
  if (!wanted.includes(":")) candidates.add(`${wanted}:latest`);
  if (wanted.endsWith(":latest")) candidates.add(wanted.slice(0, -":latest".length));
  return installedModels.some((name) => candidates.has(name));
}

async function checkAvailability({ endpoint, model, fetchImpl = globalThis.fetch }) {
  const base = normalizeEndpoint(endpoint);
  let response;
  try {
    response = await fetchImpl(`${base}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: timeoutSignal(REACHABILITY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new RequirementsError(
      `Ollama is not reachable at ${base}. Start Ollama and check the endpoint, then try again.`,
      "PROVIDER_UNAVAILABLE",
      { cause: error },
    );
  }

  if (!response.ok) {
    throw new RequirementsError(
      `Ollama returned HTTP ${response.status} from ${base}/api/tags.`,
      "PROVIDER_REQUEST_FAILED",
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new RequirementsError(
      `Ollama returned an invalid model list from ${base}/api/tags.`,
      "PROVIDER_REQUEST_FAILED",
      { cause: error },
    );
  }

  const installed = installedModelNames(data);
  if (model && !modelIsInstalled(installed, model)) {
    const list = installed.length > 0 ? installed.join(", ") : "none";
    throw new RequirementsError(
      `Model "${model}" is not installed in Ollama at ${base}. Installed models: ${list}. Run "ollama pull ${model}" and try again.`,
      "MODEL_NOT_INSTALLED",
    );
  }
  return { available: true, models: installed };
}

async function generate({ endpoint, model, messages, schema, fetchImpl = globalThis.fetch }) {
  const base = normalizeEndpoint(endpoint);
  const body = {
    model,
    messages,
    stream: false,
    format: schema,
    options: { temperature: 0 },
  };

  let response;
  try {
    response = await fetchImpl(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: timeoutSignal(GENERATION_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      const seconds = Math.round(GENERATION_TIMEOUT_MS / 1000);
      throw new RequirementsError(
        `Ollama did not answer within ${seconds} seconds at ${base}. Try again or use a smaller model.`,
        "PROVIDER_TIMEOUT",
        { cause: error },
      );
    }
    throw new RequirementsError(
      `Could not reach Ollama at ${base}. Start Ollama and check the endpoint, then try again.`,
      "PROVIDER_UNAVAILABLE",
      { cause: error },
    );
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail = data && typeof data.error === "string" && data.error ? `: ${data.error}` : ".";
    throw new RequirementsError(
      `Ollama returned HTTP ${response.status} from ${base}/api/chat${detail}`,
      "PROVIDER_REQUEST_FAILED",
    );
  }
  if (!data || typeof data !== "object") {
    throw new RequirementsError(
      `Ollama returned an invalid JSON response from ${base}/api/chat.`,
      "INVALID_AI_RESPONSE",
    );
  }

  const content = typeof data.message?.content === "string" ? data.message.content.trim() : "";
  if (!content) {
    throw new RequirementsError(
      `Ollama returned an empty response for model "${model}".`,
      "INVALID_AI_RESPONSE",
    );
  }
  return {
    text: content,
    model: typeof data.model === "string" && data.model ? data.model : model,
  };
}

const ollamaProvider = {
  id: "ollama",
  name: "Ollama",
  requiresApiKey: false,
  defaultEndpoint: DEFAULT_OLLAMA_ENDPOINT,
  normalizeEndpoint,
  check: checkAvailability,
  generate,
};

export default ollamaProvider;
