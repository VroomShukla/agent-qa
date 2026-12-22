import { RequirementsError } from "../errors.js";

export const DEFAULT_GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_API_KEY_ENV = "GEMINI_API_KEY";

const REACHABILITY_TIMEOUT_MS = 10000;
const GENERATION_TIMEOUT_MS = 120000;
const MAX_DETAIL_LENGTH = 300;

export function normalizeEndpoint(endpoint) {
  const value =
    typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : DEFAULT_GEMINI_ENDPOINT;
  return value.replace(/\/+$/, "");
}

function normalizeModel(model) {
  const value = String(model ?? "")
    .trim()
    .replace(/^models\//, "");
  if (!value) {
    throw new RequirementsError(
      "A Gemini model is required. Run 'agent-qa requirements configure --provider gemini --model <model>' first.",
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  return value;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function requireApiKey(env) {
  const value = env?.[GEMINI_API_KEY_ENV];
  if (typeof value !== "string" || !value.trim()) {
    throw new RequirementsError(
      `${GEMINI_API_KEY_ENV} is not set. Set it in your environment and try again. Do not store the API key in project configuration.`,
      "MISSING_API_KEY",
    );
  }
  return value.trim();
}

function redact(text, secret) {
  const value = String(text ?? "");
  if (!secret) return value;
  return value.split(secret).join("[redacted]");
}

function truncateDetail(text, secret) {
  const clean = redact(text, secret).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > MAX_DETAIL_LENGTH ? `${clean.slice(0, MAX_DETAIL_LENGTH)}...` : clean;
}

function errorDetail(data) {
  const error = data?.error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const parts = [];
    if (typeof error.code === "string" && error.code.trim()) parts.push(error.code.trim());
    else if (typeof error.status === "string" && error.status.trim()) {
      parts.push(error.status.trim());
    }
    if (typeof error.message === "string" && error.message.trim()) parts.push(error.message.trim());
    return parts.join(": ");
  }
  if (typeof data?.message === "string") return data.message;
  return "";
}

function detailSuffix(detail, secret) {
  const clean = truncateDetail(detail, secret);
  return clean ? ` Detail: ${clean}` : "";
}

function looksLikeInvalidKey(detail) {
  return /api[_ ]?key|API_KEY_INVALID|unauthenticated|permission_denied/i.test(detail ?? "");
}

function failureForStatus(status, { url, model, detail, apiKey, checkingModel = false }) {
  const suffix = detailSuffix(detail, apiKey);
  if (status === 401 || status === 403 || (status === 400 && looksLikeInvalidKey(detail))) {
    let message;
    if (status === 401) {
      message = `Gemini API rejected the API key (HTTP 401). Check ${GEMINI_API_KEY_ENV} and try again.${suffix}`;
    } else if (status === 403) {
      message = `Gemini API denied access (HTTP 403). Check ${GEMINI_API_KEY_ENV}, API key permissions, project verification, and billing.${suffix}`;
    } else {
      message = `Gemini API rejected the API key (HTTP 400). Check ${GEMINI_API_KEY_ENV} and try again.${suffix}`;
    }
    return new RequirementsError(message, "INVALID_API_KEY");
  }
  if (status === 402) {
    return new RequirementsError(
      `Gemini API returned HTTP 402 (payment required). Add credits or check your billing.${suffix}`,
      "PROVIDER_REQUEST_FAILED",
    );
  }
  if (status === 404) {
    if (checkingModel) {
      return new RequirementsError(
        `Model "${model}" is not available in the Gemini API (HTTP 404 from ${url}). Check the model name with 'agent-qa requirements configure --provider gemini --model <model>' and try again.${suffix}`,
        "MODEL_NOT_AVAILABLE",
      );
    }
    return new RequirementsError(
      `Gemini API returned HTTP 404 from ${url}. Check the model name "${model}" and the endpoint.${suffix}`,
      "MODEL_NOT_AVAILABLE",
    );
  }
  if (status === 429) {
    return new RequirementsError(
      `Gemini API rate limit or quota exceeded (HTTP 429). Wait and try again, or check your Gemini API quota and billing.${suffix}`,
      "RATE_LIMITED",
    );
  }
  if (status >= 500) {
    return new RequirementsError(
      `Gemini API is temporarily unavailable (HTTP ${status} from ${url}). Try again later.${suffix}`,
      "PROVIDER_UNAVAILABLE",
    );
  }
  if (status === 400) {
    return new RequirementsError(
      `Gemini API rejected the request (HTTP 400 from ${url}). Check the model name "${model}", the endpoint, and the request.${suffix}`,
      "PROVIDER_REQUEST_FAILED",
    );
  }
  return new RequirementsError(
    `Gemini API returned HTTP ${status} from ${url}.${suffix}`,
    "PROVIDER_REQUEST_FAILED",
  );
}

function requestError(error, { base, timeoutMs }) {
  const seconds = Math.round(timeoutMs / 1000);
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return new RequirementsError(
      `Gemini API did not answer within ${seconds} seconds at ${base}. Try again later.`,
      "PROVIDER_TIMEOUT",
      { cause: error },
    );
  }
  return new RequirementsError(
    `Could not reach the Gemini API at ${base}. Check your network connection and endpoint, then try again.`,
    "PROVIDER_UNAVAILABLE",
    { cause: error },
  );
}

async function readJson(response) {
  try {
    return { data: await response.json(), valid: true };
  } catch (error) {
    return { data: null, valid: false, error };
  }
}

async function checkAvailability({
  endpoint,
  model,
  fetchImpl = globalThis.fetch,
  env = process.env,
}) {
  const apiKey = requireApiKey(env);
  const base = normalizeEndpoint(endpoint);
  const modelId = normalizeModel(model);
  const url = `${base}/models/${encodeURIComponent(modelId)}`;

  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "x-goog-api-key": apiKey },
      signal: timeoutSignal(REACHABILITY_TIMEOUT_MS),
    });
  } catch (error) {
    throw requestError(error, { base, timeoutMs: REACHABILITY_TIMEOUT_MS });
  }

  const { data, valid } = await readJson(response);
  if (!response.ok) {
    throw failureForStatus(response.status, {
      url,
      model: modelId,
      detail: errorDetail(data),
      apiKey,
      checkingModel: true,
    });
  }
  if (!valid || !data || typeof data !== "object" || Array.isArray(data)) {
    throw new RequirementsError(
      `Gemini API returned an invalid model response from ${url}.`,
      "PROVIDER_REQUEST_FAILED",
    );
  }

  const returnedName =
    typeof data.name === "string" && data.name.trim()
      ? data.name.trim().replace(/^models\//, "")
      : modelId;
  return { available: true, models: [returnedName] };
}

function systemAndUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const system = [];
  const user = [];
  for (const message of list) {
    if (!message || typeof message.content !== "string") continue;
    if (message.role === "system") system.push(message.content);
    else user.push(message.content);
  }
  return { system: system.join("\n\n"), user: user.join("\n\n") };
}

function outputText(data) {
  if (typeof data.output_text === "string") return data.output_text.trim();
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const chunks = [];
  for (const step of steps) {
    if (!step || typeof step !== "object" || step.type !== "model_output") continue;
    const content = Array.isArray(step.content) ? step.content : [];
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block.type === undefined || block.type === "text") &&
        typeof block.text === "string"
      ) {
        chunks.push(block.text);
      }
    }
  }
  return chunks.join("").trim();
}

async function generate({
  endpoint,
  model,
  messages,
  schema,
  fetchImpl = globalThis.fetch,
  env = process.env,
}) {
  const apiKey = requireApiKey(env);
  const base = normalizeEndpoint(endpoint);
  const modelId = normalizeModel(model);
  const url = `${base}/interactions`;
  const { system, user } = systemAndUserText(messages);
  const body = {
    model: modelId,
    input: user,
    response_format: { type: "text", mime_type: "application/json", schema },
    store: false,
  };
  if (system) body.system_instruction = system;

  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: timeoutSignal(GENERATION_TIMEOUT_MS),
    });
  } catch (error) {
    throw requestError(error, { base, timeoutMs: GENERATION_TIMEOUT_MS });
  }

  const { data, valid } = await readJson(response);
  if (!response.ok) {
    throw failureForStatus(response.status, {
      url,
      model: modelId,
      detail: errorDetail(data),
      apiKey,
    });
  }
  if (!valid || !data || typeof data !== "object" || Array.isArray(data)) {
    throw new RequirementsError(
      `Gemini API returned an invalid JSON response from ${url}. No requirement set was saved.`,
      "INVALID_AI_RESPONSE",
    );
  }
  if (data.status === "failed") {
    const detail = truncateDetail(errorDetail(data), apiKey);
    throw new RequirementsError(
      `Gemini API failed to complete the request${detail ? `: ${detail}` : "."} No requirement set was saved.`,
      "PROVIDER_REQUEST_FAILED",
    );
  }
  if (
    data.status === "incomplete" ||
    data.status === "cancelled" ||
    data.status === "requires_action"
  ) {
    throw new RequirementsError(
      `Gemini API did not complete the response (status: ${data.status}). No requirement set was saved.`,
      "INVALID_AI_RESPONSE",
    );
  }

  const text = outputText(data);
  if (!text) {
    throw new RequirementsError(
      `Gemini API returned an empty response for model "${modelId}". No requirement set was saved.`,
      "INVALID_AI_RESPONSE",
    );
  }
  return {
    text,
    model: typeof data.model === "string" && data.model.trim() ? data.model.trim() : modelId,
  };
}

const geminiProvider = {
  id: "gemini",
  name: "Google Gemini",
  requiresApiKey: true,
  apiKeyEnvVar: GEMINI_API_KEY_ENV,
  defaultEndpoint: DEFAULT_GEMINI_ENDPOINT,
  defaultModel: DEFAULT_GEMINI_MODEL,
  normalizeEndpoint,
  check: checkAvailability,
  generate,
};

export default geminiProvider;
