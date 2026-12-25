import { basename, resolve } from "node:path";
import { validateHttpEndpoint } from "../cli/endpoints.js";
import { readProjectConfig } from "../config.js";
import { readTask } from "../tasks/store.js";
import { orderedFollowUps, sourcePromptFor } from "./context.js";
import { RequirementsError } from "./errors.js";
import { getProvider, listProviders } from "./providers/index.js";
import { isValidScopeImpact } from "./scope.js";
import {
  REQUIREMENTS_SCHEMA_VERSION,
  REQUIREMENT_SET_STATUS,
  getNextVersion,
  saveRequirementSet,
} from "./store.js";
import { validateRawExtraction, validateRequirementSet } from "./validate.js";

const RAW_SOURCE_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["original-prompt", "follow-up"] },
    followUpIndex: { type: "integer" },
    quote: { type: "string" },
  },
  required: ["type", "followUpIndex", "quote"],
};

export const EXTRACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    requirements: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          description: { type: "string" },
          source: RAW_SOURCE_SCHEMA,
          classification: { type: "string", enum: ["explicit", "inferred"] },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
          verificationApproach: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
          assumptions: { type: "array", items: { type: "string" } },
          ambiguity: { type: "string" },
          missingInformation: { type: "string" },
          ambiguityImpact: { type: "string", enum: ["", "blocking", "non-blocking"] },
          missingInformationImpact: { type: "string", enum: ["", "blocking", "non-blocking"] },
        },
        required: [
          "id",
          "description",
          "source",
          "classification",
          "acceptanceCriteria",
          "verificationApproach",
          "priority",
          "assumptions",
          "ambiguity",
          "missingInformation",
          "ambiguityImpact",
          "missingInformationImpact",
        ],
      },
    },
    ambiguities: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          description: { type: "string" },
          source: RAW_SOURCE_SCHEMA,
          relatedRequirementIds: { type: "array", items: { type: "string" } },
          question: { type: "string" },
          impact: { type: "string", enum: ["blocking", "non-blocking"] },
        },
        required: ["id", "description", "source", "relatedRequirementIds", "question", "impact"],
      },
    },
    unresolvedQuestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          question: { type: "string" },
          source: RAW_SOURCE_SCHEMA,
          relatedRequirementIds: { type: "array", items: { type: "string" } },
          impact: { type: "string", enum: ["blocking", "non-blocking"] },
        },
        required: ["id", "question", "source", "relatedRequirementIds", "impact"],
      },
    },
    conflicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          description: { type: "string" },
          originalSource: RAW_SOURCE_SCHEMA,
          followUpSource: RAW_SOURCE_SCHEMA,
          relatedRequirementIds: { type: "array", items: { type: "string" } },
          question: { type: "string" },
          impact: { type: "string", enum: ["blocking", "non-blocking"] },
        },
        required: [
          "id",
          "description",
          "originalSource",
          "followUpSource",
          "relatedRequirementIds",
          "question",
          "impact",
        ],
      },
    },
  },
  required: ["requirements", "ambiguities", "unresolvedQuestions", "conflicts"],
};

export const EXTRACTION_SYSTEM_PROMPT = `You are a requirements analyst. Convert a developer's request into a structured list of requirements for independent verification.

Rules:
1. Never invent requirements that the developer did not request.
2. Separate explicitly requested requirements from inferred requirements. Mark each requirement as "explicit" or "inferred".
3. Clearly flag assumptions. Every inferred requirement must include at least one assumption in "assumptions".
4. Break large requests into small, atomic requirements. Each requirement must describe one specific thing that can be checked independently.
5. Identify vague instructions that need clarification. Record them in "ambiguities" with an "impact". Use "blocking" when the unresolved detail could change required behavior, data, flow, destination, validation requirements, or whether the requested functionality is fulfilled. Use "non-blocking" only for details outside the explicit acceptance criteria, such as styling preferences, optional enhancements, or optional validation rules. When uncertain, use "blocking". Do not invent a target that the developer did not give. For example, if the developer says "make the website fast", record an ambiguity. Do not invent a loading-time number.
6. Identify conflicting instructions between the original prompt and follow-up instructions. Record them in "conflicts" with an "impact". Use "blocking" unless the conflict is purely cosmetic and cannot change required behavior. When uncertain, use "blocking". Do not silently pick one side.
7. Preserve important constraints and details from the developer's request.
8. Do not turn implementation suggestions into requirements unless the developer explicitly requested them. Describe what the application must do, not how the coding agent should build it.
9. For each requirement, give a clear and testable description, acceptance criteria that describe what success looks like, a suggested verification approach, and a priority of "high", "medium", or "low".
10. Make each requirement traceable. Copy a short exact quote from the source prompt into "quote". Set followUpIndex to 0 for the original prompt. Set followUpIndex to 1 for follow-up 1, 2 for follow-up 2, and so on.
11. Use an empty string for "ambiguity" or "missingInformation" when there is none. Use an empty string for "ambiguityImpact" or "missingInformationImpact" when the matching detail is empty. Classify every non-empty ambiguity or missing information as "blocking" or "non-blocking" with the same materiality rule. Use an empty array for "assumptions" on explicit requirements.
12. Never mark a scope question "non-blocking" to bypass missing direct evidence. Non-blocking means the detail is outside the explicit acceptance criteria, not that the requirement is assumed to be fulfilled.
13. Return only one JSON object that matches the given JSON Schema. Do not add extra fields or extra text.`;

export function buildExtractionMessages(task) {
  const followUps = orderedFollowUps(task);
  const original = task.originalPrompt ?? {};
  const lines = [
    "Extract testable requirements from this development request.",
    "",
    `Task ID: ${task.id}`,
    `Project: ${task.project?.name ?? "unknown"}`,
    `Coding agent: ${task.agentName ?? task.agent ?? "unknown"}`,
    "",
    `ORIGINAL PROMPT (source type: original-prompt, followUpIndex: 0${
      original.id ? `, promptId: ${original.id}` : ""
    }):`,
    String(original.text ?? ""),
  ];

  if (followUps.length === 0) {
    lines.push("", "FOLLOW-UP INSTRUCTIONS: none");
  } else {
    lines.push("", "FOLLOW-UP INSTRUCTIONS (oldest first):");
    followUps.forEach((item, index) => {
      const meta = [
        `source type: follow-up`,
        `followUpIndex: ${index + 1}`,
        item.id ? `promptId: ${item.id}` : null,
        item.timestamp ? `timestamp: ${item.timestamp}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push("", `FOLLOW-UP ${index + 1} (${meta}):`, String(item.text ?? ""));
    });
  }

  lines.push(
    "",
    "JSON Schema for the response:",
    JSON.stringify(EXTRACTION_JSON_SCHEMA),
    "",
    "Return only one JSON object that matches this schema. Do not add extra text.",
  );

  return [
    { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") },
  ];
}

export function parseExtractionJson(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new RequirementsError(
      "Extraction failed: the AI provider returned an empty response. No requirement set was saved.",
      "INVALID_AI_RESPONSE",
    );
  }
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  throw new RequirementsError(
    "Extraction failed: the AI provider did not return valid JSON. No requirement set was saved.",
    "INVALID_AI_RESPONSE",
  );
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanNullableText(value) {
  const text = cleanText(value);
  return text ? text : null;
}

function cleanScopeImpact(value) {
  return isValidScopeImpact(value) ? value : null;
}

function enrichRawSource(source, task) {
  const type = source.type;
  const followUpIndex = type === "follow-up" ? Number(source.followUpIndex) : 0;
  const prompt = sourcePromptFor(task, type, followUpIndex);
  return {
    type,
    promptId: prompt?.id ?? null,
    followUpIndex: type === "follow-up" ? followUpIndex : null,
    quote: cleanText(source.quote),
  };
}

function normalizeRawExtraction(raw, task) {
  return {
    requirements: raw.requirements.map((requirement) => ({
      id: cleanText(requirement.id),
      description: cleanText(requirement.description),
      source: enrichRawSource(requirement.source, task),
      classification: requirement.classification,
      acceptanceCriteria: requirement.acceptanceCriteria.map((item) => cleanText(item)),
      verificationApproach: cleanText(requirement.verificationApproach),
      priority: requirement.priority,
      assumptions: Array.isArray(requirement.assumptions)
        ? requirement.assumptions.map((item) => cleanText(item))
        : [],
      ambiguity: cleanNullableText(requirement.ambiguity),
      missingInformation: cleanNullableText(requirement.missingInformation),
      ambiguityImpact: cleanScopeImpact(requirement.ambiguityImpact),
      missingInformationImpact: cleanScopeImpact(requirement.missingInformationImpact),
    })),
    ambiguities: raw.ambiguities.map((item) => ({
      id: cleanText(item.id),
      description: cleanText(item.description),
      source: enrichRawSource(item.source, task),
      relatedRequirementIds: [...item.relatedRequirementIds],
      question: cleanText(item.question),
      impact: cleanScopeImpact(item.impact),
    })),
    unresolvedQuestions: raw.unresolvedQuestions.map((item) => ({
      id: cleanText(item.id),
      question: cleanText(item.question),
      source: enrichRawSource(item.source, task),
      relatedRequirementIds: [...item.relatedRequirementIds],
      impact: cleanScopeImpact(item.impact),
    })),
    conflicts: raw.conflicts.map((item) => ({
      id: cleanText(item.id),
      description: cleanText(item.description),
      originalSource: enrichRawSource(item.originalSource, task),
      followUpSource: enrichRawSource(item.followUpSource, task),
      relatedRequirementIds: [...item.relatedRequirementIds],
      question: cleanText(item.question),
      impact: cleanScopeImpact(item.impact),
    })),
  };
}

export async function extractRequirements({
  task,
  provider,
  settings,
  fetchImpl = globalThis.fetch,
  env = process.env,
}) {
  if (!provider) {
    throw new RequirementsError("No AI provider is available for extraction.", "UNKNOWN_PROVIDER");
  }
  await provider.check({ endpoint: settings.endpoint, model: settings.model, fetchImpl, env });
  const messages = buildExtractionMessages(task);
  const result = await provider.generate({
    endpoint: settings.endpoint,
    model: settings.model,
    messages,
    schema: EXTRACTION_JSON_SCHEMA,
    fetchImpl,
    env,
  });
  if (!result || typeof result.text !== "string") {
    throw new RequirementsError(
      "Extraction failed: the AI provider returned no text. No requirement set was saved.",
      "INVALID_AI_RESPONSE",
    );
  }
  const parsed = parseExtractionJson(result.text);
  const validation = validateRawExtraction(parsed, { task });
  if (!validation.valid) {
    const details = validation.errors.slice(0, 5).join(" ");
    const more =
      validation.errors.length > 5 ? ` (${validation.errors.length - 5} more errors)` : "";
    throw new RequirementsError(
      `Extraction failed: the AI provider returned invalid requirement data. ${details}${more} No requirement set was saved.`,
      "INVALID_AI_RESPONSE",
    );
  }
  const extraction = normalizeRawExtraction(parsed, task);
  return {
    extraction,
    model: typeof result.model === "string" && result.model.trim() ? result.model.trim() : settings.model,
    endpoint: settings.endpoint,
  };
}

function resolveRequirementSettings(config, providerOverride) {
  const raw = config?.requirementsExtraction;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RequirementsError(
      "Requirement extraction is not configured. Run 'veriqo requirements configure --provider ollama --model <model>' or 'veriqo requirements configure --provider gemini --model <model>' first.",
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  const providerId = typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!providerId || !model) {
    throw new RequirementsError(
      "Requirement extraction needs a provider and a model. Run 'veriqo requirements configure --provider <provider> --model <model>' first.",
      "PROVIDER_NOT_CONFIGURED",
    );
  }
  const provider = providerOverride ?? getProvider(providerId);
  if (!provider) {
    const available = listProviders()
      .map((item) => item.id)
      .join(", ");
    throw new RequirementsError(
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
    const validated = validateHttpEndpoint(endpoint);
    if (validated.error) {
      throw new RequirementsError(
        `The requirement extraction endpoint is not valid: ${validated.error}`,
        "INVALID_ENDPOINT",
      );
    }
  }
  return { provider, settings: { provider: providerId, model, endpoint } };
}

export async function generateRequirementSet({
  cwd,
  taskId,
  config = null,
  provider = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = () => new Date(),
} = {}) {
  let projectConfig = config;
  if (!projectConfig) {
    try {
      projectConfig = await readProjectConfig(cwd);
    } catch (error) {
      throw new RequirementsError(error.message, "CONFIG_READ_FAILED");
    }
  }
  if (!projectConfig) {
    throw new RequirementsError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  const task = await readTask(cwd, taskId);
  if (!task) {
    throw new RequirementsError(`Task not found: ${taskId}`, "TASK_NOT_FOUND");
  }
  const selected = resolveRequirementSettings(projectConfig, provider);
  const result = await extractRequirements({
    task,
    provider: selected.provider,
    settings: selected.settings,
    fetchImpl,
    env,
  });
  const version = await getNextVersion(cwd, taskId);
  const timestamp = typeof now === "function" ? now() : new Date();
  const set = {
    schemaVersion: REQUIREMENTS_SCHEMA_VERSION,
    taskId: task.id,
    version,
    project: {
      name:
        typeof task.project?.name === "string" && task.project.name.trim()
          ? task.project.name
          : basename(resolve(cwd)),
      directory:
        typeof task.project?.directory === "string" && task.project.directory.trim()
          ? task.project.directory
          : resolve(cwd),
    },
    extractedAt: (timestamp instanceof Date ? timestamp : new Date()).toISOString(),
    provider: {
      id: selected.provider.id,
      name: selected.provider.name,
      model: result.model,
      ...(result.endpoint ? { endpoint: result.endpoint } : {}),
    },
    status: REQUIREMENT_SET_STATUS.DRAFT,
    approvedAt: null,
    requirements: result.extraction.requirements,
    ambiguities: result.extraction.ambiguities,
    unresolvedQuestions: result.extraction.unresolvedQuestions,
    conflicts: result.extraction.conflicts,
  };
  const validation = validateRequirementSet(set, { task });
  if (!validation.valid) {
    throw new RequirementsError(
      `Extraction failed validation: ${validation.errors.join(" ")} No requirement set was saved.`,
      "INVALID_AI_RESPONSE",
    );
  }
  const path = await saveRequirementSet(cwd, set);
  return { set, path, task };
}
