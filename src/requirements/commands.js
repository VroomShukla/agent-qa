import { readProjectConfig, writeProjectConfig } from "../config.js";
import { readTask } from "../tasks/store.js";
import { RequirementsError } from "./errors.js";
import { generateRequirementSet } from "./extract.js";
import { getProvider, listProviders } from "./providers/index.js";
import {
  DEFAULT_GEMINI_ENDPOINT,
  DEFAULT_GEMINI_MODEL,
  GEMINI_API_KEY_ENV,
} from "./providers/gemini.js";
import { DEFAULT_OLLAMA_ENDPOINT } from "./providers/ollama.js";
import {
  approveRequirementSet,
  getLatestApprovedRequirementSet,
  listRequirementSets,
  readRequirementSet,
  requirementsDirectory,
} from "./store.js";
import { validateRequirementSet } from "./validate.js";

export const requirementsHelpText = `Usage: agent-qa requirements <command>

Commands:
  configure [options]              Configure the AI provider and model
  generate <task-id>               Extract requirements from a captured task
  list                             List generated requirement sets
  show <task-id>                   Show the latest requirement set for a task
  validate <task-id>               Validate the saved requirement set
  approve <task-id>                Approve a reviewed requirement set
  status <task-id>                 Show the requirement set status

Configure usage:
  agent-qa requirements configure [--provider <name>] [--model <model>] [--endpoint <url>]

Configure options:
  --provider <name>                AI provider: ollama (default) or gemini
  --model <model>                  Model name for the provider
  --endpoint <url>                 Provider endpoint (default depends on the provider)

Provider setup:
  ollama   Local Ollama server. Default endpoint: ${DEFAULT_OLLAMA_ENDPOINT}
           Example: agent-qa requirements configure --provider ollama --model qwen2.5-coder:7b

  gemini   Google Gemini API. Default model: ${DEFAULT_GEMINI_MODEL}
           Default endpoint: ${DEFAULT_GEMINI_ENDPOINT}
           API key: read from the ${GEMINI_API_KEY_ENV} environment variable.
           Never put the API key in project configuration or in a command option.
           1. Get an API key from https://aistudio.google.com/apikey
           2. Set ${GEMINI_API_KEY_ENV} in your environment
           3. Run: agent-qa requirements configure --provider gemini --model ${DEFAULT_GEMINI_MODEL}
           4. Run: agent-qa requirements generate <task-id>
`;

const configureUsage =
  "Usage: agent-qa requirements configure [--provider <name>] [--model <model>] [--endpoint <url>]";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateEndpointUrl(endpoint) {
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

function apiKeyStatusLine(provider, env = process.env) {
  const envName = provider?.apiKeyEnvVar;
  if (!provider?.requiresApiKey || !envName) return null;
  const value = env?.[envName];
  const isSet = typeof value === "string" && value.trim().length > 0;
  return isSet
    ? `API key: ${envName} is set.`
    : `API key: ${envName} is not set. Set it in your environment before you run 'agent-qa requirements generate'.`;
}

async function loadConfig(cwd, output) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    output.write(`${error.message}\n`);
    return { code: 1, config: null };
  }
  if (!config) {
    output.write("Agent QA is not initialized in this project. Run 'agent-qa init' first.\n");
    return { code: 1, config: null };
  }
  return { code: 0, config };
}

async function loadTask(cwd, taskId, output) {
  let task;
  try {
    task = await readTask(cwd, taskId);
  } catch (error) {
    output.write(`${error.message}\n`);
    return null;
  }
  if (!task) {
    output.write(`Task not found: ${taskId}\n`);
    return null;
  }
  return task;
}

function parseConfigureArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--provider" || arg === "--model" || arg === "--endpoint") {
      const value = args[index + 1];
      if (value === undefined || value === "") {
        return { error: `Missing value for ${arg}.` };
      }
      options[arg.slice(2)] = value;
      index += 1;
    } else if (
      arg.startsWith("--provider=") ||
      arg.startsWith("--model=") ||
      arg.startsWith("--endpoint=")
    ) {
      const equals = arg.indexOf("=");
      const key = arg.slice(2, equals);
      const value = arg.slice(equals + 1);
      if (!value) return { error: `Missing value for --${key}.` };
      options[key] = value;
    } else if (arg.startsWith("--")) {
      const credentialHint = /key|token|secret|password/i.test(arg)
        ? " Credentials are not stored in project configuration."
        : "";
      return { error: `Unknown configure option: ${arg}.${credentialHint}` };
    } else {
      return { error: `Unexpected argument: ${arg}.` };
    }
  }
  return { options };
}

async function runConfigureCommand({ args, cwd, output }) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    output.write(requirementsHelpText);
    return 0;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const parsed = parseConfigureArgs(args);
  if (parsed.error) {
    output.write(`${parsed.error}\n${configureUsage}\n`);
    return 1;
  }
  const options = parsed.options;
  const current = isPlainObject(config.requirementsExtraction) ? config.requirementsExtraction : {};

  if (Object.keys(options).length === 0) {
    const providerId =
      typeof current.provider === "string" && current.provider.trim()
        ? current.provider
        : "not configured";
    const providerConfig =
      typeof current.provider === "string" &&
      isPlainObject(current.providers) &&
      isPlainObject(current.providers[current.provider])
        ? current.providers[current.provider]
        : {};
    const provider =
      typeof current.provider === "string" && current.provider.trim()
        ? getProvider(current.provider)
        : null;
    const endpoint =
      typeof providerConfig.endpoint === "string" && providerConfig.endpoint.trim()
        ? providerConfig.endpoint
        : provider?.defaultEndpoint ?? "not set";
    output.write("Requirement extraction configuration:\n");
    output.write(`Provider: ${providerId}\n`);
    output.write(`Model: ${typeof current.model === "string" && current.model ? current.model : "not configured"}\n`);
    output.write(`Endpoint: ${endpoint}\n`);
    const keyLine = apiKeyStatusLine(provider);
    if (keyLine) output.write(`${keyLine}\n`);
    output.write(
      "To change it, run 'agent-qa requirements configure --provider ollama --model <model>' or 'agent-qa requirements configure --provider gemini --model <model>'.\n",
    );
    return 0;
  }

  const currentProviderId =
    typeof current.provider === "string" && current.provider.trim()
      ? current.provider.trim().toLowerCase()
      : "";
  const providerId = (
    options.provider !== undefined ? options.provider : currentProviderId || "ollama"
  )
    .trim()
    .toLowerCase();
  const provider = getProvider(providerId);
  if (!provider) {
    output.write(
      `Unknown AI provider: ${providerId}. Available providers: ${listProviders()
        .map((item) => item.id)
        .join(", ")}.\n`,
    );
    return 1;
  }

  const currentProviders = isPlainObject(current.providers) ? current.providers : {};
  const currentProviderConfig = isPlainObject(currentProviders[providerId])
    ? currentProviders[providerId]
    : {};
  const model =
    options.model !== undefined
      ? options.model.trim()
      : currentProviderId === providerId && typeof current.model === "string"
        ? current.model.trim()
        : typeof provider.defaultModel === "string"
          ? provider.defaultModel
          : "";
  if (!model) {
    output.write(`A model is required. Use --model <model>.\n${configureUsage}\n`);
    return 1;
  }

  const supportsEndpoint =
    typeof provider.defaultEndpoint === "string" && provider.defaultEndpoint.length > 0;
  let endpoint;
  if (supportsEndpoint) {
    const candidate =
      options.endpoint !== undefined
        ? options.endpoint.trim()
        : typeof currentProviderConfig.endpoint === "string" &&
            currentProviderConfig.endpoint.trim()
          ? currentProviderConfig.endpoint.trim()
          : provider.defaultEndpoint;
    const validated = validateEndpointUrl(candidate);
    if (validated.error) {
      output.write(`${validated.error}\n`);
      return 1;
    }
    endpoint =
      typeof provider.normalizeEndpoint === "function"
        ? provider.normalizeEndpoint(validated.url.toString())
        : validated.url.toString().replace(/\/+$/, "");
  } else if (options.endpoint !== undefined) {
    output.write(`The ${provider.name} provider does not use --endpoint in this version.\n`);
    return 1;
  }

  const nextProviders = {
    ...currentProviders,
    [providerId]: {
      ...currentProviderConfig,
      ...(endpoint !== undefined ? { endpoint } : {}),
    },
  };
  config.requirementsExtraction = {
    ...current,
    provider: providerId,
    model,
    providers: nextProviders,
  };
  await writeProjectConfig(cwd, config);

  output.write("Requirement extraction configured.\n");
  output.write(`Provider: ${provider.name} (${providerId})\n`);
  output.write(`Model: ${model}\n`);
  if (endpoint !== undefined) output.write(`Endpoint: ${endpoint}\n`);
  const keyLine = apiKeyStatusLine(provider);
  if (keyLine) output.write(`${keyLine}\n`);
  if (provider.requiresApiKey) {
    output.write(
      `Note: Task prompts and follow-up instructions will be sent to the ${provider.name} API when you generate requirements. The API key is not stored in project configuration.\n`,
    );
  }
  if (endpoint !== undefined) {
    const host = new URL(endpoint).hostname;
    const localHosts = ["localhost", "127.0.0.1", "::1", "[::1]"];
    if (provider.requiresApiKey) {
      const defaultHost =
        typeof provider.defaultEndpoint === "string"
          ? new URL(provider.defaultEndpoint).hostname
          : null;
      if (defaultHost && host !== defaultHost) {
        output.write(
          `Warning: this endpoint is not the ${provider.name} address. Task prompts will be sent to this server.\n`,
        );
      }
    } else if (!localHosts.includes(host)) {
      output.write(
        "Warning: this endpoint is not a local address. Task prompts will be sent to this server.\n",
      );
    }
  }
  return 0;
}

async function runGenerateCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa requirements generate <task-id>\n");
    return 1;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  try {
    const { set, path } = await generateRequirementSet({ cwd, taskId: args[0], config });
    output.write(`Generated requirement set v${set.version} for task ${set.taskId}.\n`);
    output.write(`Status: ${set.status}\n`);
    output.write(`Requirements: ${set.requirements.length}\n`);
    output.write(`Ambiguities: ${set.ambiguities.length}\n`);
    output.write(`Unresolved questions: ${set.unresolvedQuestions.length}\n`);
    output.write(`Conflicts: ${set.conflicts.length}\n`);
    output.write(`Provider: ${set.provider.name} (${set.provider.id}), model: ${set.provider.model}\n`);
    output.write(`Saved: ${path}\n`);
    output.write(
      `Review the JSON file, then run 'agent-qa requirements validate ${set.taskId}' and 'agent-qa requirements approve ${set.taskId}'.\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof RequirementsError) {
      output.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function runListCommand({ args, cwd, output }) {
  if (args.length > 0) {
    output.write("Usage: agent-qa requirements list\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const sets = await listRequirementSets(cwd);
  if (sets.length === 0) {
    output.write("No requirement sets.\n");
    output.write("Run 'agent-qa requirements generate <task-id>' to extract requirements from a captured task.\n");
    return 0;
  }
  output.write(`Requirement sets (${sets.length}):\n`);
  for (const set of sets) {
    output.write(`${set.taskId} (version ${set.version})\n`);
    output.write(`  Status: ${set.status}\n`);
    output.write(
      `  Requirements: ${Array.isArray(set.requirements) ? set.requirements.length : 0}\n`,
    );
    output.write(
      `  Ambiguities: ${Array.isArray(set.ambiguities) ? set.ambiguities.length : 0}\n`,
    );
    output.write(
      `  Provider: ${set.provider?.name ?? set.provider?.id ?? "unknown"}${
        set.provider?.model ? `, model: ${set.provider.model}` : ""
      }\n`,
    );
    output.write(`  Extracted: ${set.extractedAt ?? "unknown"}\n`);
  }
  return 0;
}

function formatSource(source) {
  if (!source || typeof source !== "object") return "unknown";
  const parts = [source.type ?? "unknown"];
  if (source.promptId) parts.push(`promptId: ${source.promptId}`);
  if (source.followUpIndex !== null && source.followUpIndex !== undefined) {
    parts.push(`followUpIndex: ${source.followUpIndex}`);
  }
  const quote = typeof source.quote === "string" ? source.quote : "";
  return `${parts.join(", ")}${quote ? ` | quote: "${quote}"` : ""}`;
}

async function runShowCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa requirements show <task-id>\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const taskId = args[0];
  const task = await loadTask(cwd, taskId, output);
  if (!task) return 1;

  let set;
  try {
    set = await readRequirementSet(cwd, taskId);
  } catch (error) {
    if (error instanceof RequirementsError) {
      output.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
  if (!set) {
    output.write(`No requirement set found for task ${taskId}.\n`);
    output.write(`Run 'agent-qa requirements generate ${taskId}' to create one.\n`);
    return 1;
  }

  const requirements = Array.isArray(set.requirements) ? set.requirements : [];
  const lines = [
    `Requirement set: ${set.taskId} v${set.version}`,
    `Project: ${set.project?.name ?? "unknown"}`,
    `Status: ${set.status}`,
  ];
  if (set.status === "approved") lines.push(`Approved at: ${set.approvedAt ?? "unknown"}`);
  lines.push(`Extracted: ${set.extractedAt ?? "unknown"}`);
  lines.push(
    `Provider: ${set.provider?.name ?? "unknown"} (${set.provider?.id ?? "unknown"}), model: ${
      set.provider?.model ?? "unknown"
    }${set.provider?.endpoint ? `, endpoint: ${set.provider.endpoint}` : ""}`,
  );
  lines.push(`Requirements (${requirements.length}):`);

  requirements.forEach((requirement, index) => {
    lines.push(`${index + 1}. [${requirement?.id ?? "unknown"}] ${requirement?.description ?? ""}`);
    lines.push(`   Priority: ${requirement?.priority ?? "unknown"}`);
    lines.push(`   Classification: ${requirement?.classification ?? "unknown"}`);
    lines.push(`   Source: ${formatSource(requirement?.source)}`);
    lines.push("   Acceptance criteria:");
    for (const criterion of Array.isArray(requirement?.acceptanceCriteria)
      ? requirement.acceptanceCriteria
      : []) {
      lines.push(`     - ${criterion}`);
    }
    lines.push(`   Verification approach: ${requirement?.verificationApproach ?? "unknown"}`);
    if (Array.isArray(requirement?.assumptions) && requirement.assumptions.length > 0) {
      lines.push("   Assumptions:");
      for (const assumption of requirement.assumptions) lines.push(`     - ${assumption}`);
    }
    const ambiguityImpact = requirement?.ambiguityImpact ? ` [impact: ${requirement.ambiguityImpact}]` : "";
    const missingImpact = requirement?.missingInformationImpact
      ? ` [impact: ${requirement.missingInformationImpact}]`
      : "";
    lines.push(`   Ambiguity: ${requirement?.ambiguity ?? "none"}${ambiguityImpact}`);
    lines.push(`   Missing information: ${requirement?.missingInformation ?? "none"}${missingImpact}`);
  });

  const ambiguities = Array.isArray(set.ambiguities) ? set.ambiguities : [];
  if (ambiguities.length > 0) {
    lines.push("", `Ambiguities (${ambiguities.length}):`);
    ambiguities.forEach((ambiguity, index) => {
      lines.push(`${index + 1}. [${ambiguity?.id ?? "unknown"}] ${ambiguity?.description ?? ""}`);
      lines.push(`   Question: ${ambiguity?.question ?? ""}`);
      lines.push(`   Source: ${formatSource(ambiguity?.source)}`);
      const related = Array.isArray(ambiguity?.relatedRequirementIds)
        ? ambiguity.relatedRequirementIds
        : [];
      lines.push(`   Related requirements: ${related.length > 0 ? related.join(", ") : "none"}`);
    });
  } else {
    lines.push("", "Ambiguities: none");
  }

  const questions = Array.isArray(set.unresolvedQuestions) ? set.unresolvedQuestions : [];
  if (questions.length > 0) {
    lines.push("", `Unresolved questions (${questions.length}):`);
    questions.forEach((item, index) => {
      lines.push(`${index + 1}. [${item?.id ?? "unknown"}] ${item?.question ?? ""}`);
      lines.push(`   Source: ${formatSource(item?.source)}`);
      const related = Array.isArray(item?.relatedRequirementIds) ? item.relatedRequirementIds : [];
      lines.push(`   Related requirements: ${related.length > 0 ? related.join(", ") : "none"}`);
    });
  } else {
    lines.push("", "Unresolved questions: none");
  }

  const conflicts = Array.isArray(set.conflicts) ? set.conflicts : [];
  if (conflicts.length > 0) {
    lines.push("", `Conflicts (${conflicts.length}):`);
    conflicts.forEach((conflict, index) => {
      lines.push(`${index + 1}. [${conflict?.id ?? "unknown"}] ${conflict?.description ?? ""}`);
      lines.push(`   Question: ${conflict?.question ?? ""}`);
      lines.push(`   Original source: ${formatSource(conflict?.originalSource)}`);
      lines.push(`   Follow-up source: ${formatSource(conflict?.followUpSource)}`);
      const related = Array.isArray(conflict?.relatedRequirementIds)
        ? conflict.relatedRequirementIds
        : [];
      lines.push(`   Related requirements: ${related.length > 0 ? related.join(", ") : "none"}`);
    });
  } else {
    lines.push("", "Conflicts: none");
  }

  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runValidateCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa requirements validate <task-id>\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const taskId = args[0];
  const task = await loadTask(cwd, taskId, output);
  if (!task) return 1;

  let set;
  try {
    set = await readRequirementSet(cwd, taskId);
  } catch (error) {
    if (error instanceof RequirementsError) {
      output.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
  if (!set) {
    output.write(`No requirement set found for task ${taskId}.\n`);
    output.write(`Run 'agent-qa requirements generate ${taskId}' to create one.\n`);
    return 1;
  }

  const validation = validateRequirementSet(set, { task });
  if (!validation.valid) {
    output.write(
      `Requirement set validation failed for task ${taskId} (version ${set.version ?? "unknown"}):\n`,
    );
    for (const error of validation.errors) output.write(`  - ${error}\n`);
    return 1;
  }
  output.write(`Requirement set for task ${taskId} (version ${set.version}) is valid.\n`);
  output.write(`Status: ${set.status}\n`);
  output.write(`Requirements: ${set.requirements.length}\n`);
  return 0;
}

async function runApproveCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa requirements approve <task-id>\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const taskId = args[0];
  const task = await loadTask(cwd, taskId, output);
  if (!task) return 1;

  let result;
  try {
    result = await approveRequirementSet(cwd, taskId, { task });
  } catch (error) {
    if (error instanceof RequirementsError) {
      output.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }

  if (!result.approved) {
    output.write(
      `Requirement set validation failed for task ${taskId} (version ${result.set.version ?? "unknown"}). Approval was not granted:\n`,
    );
    for (const error of result.validation.errors) output.write(`  - ${error}\n`);
    return 1;
  }
  if (result.alreadyApproved) {
    output.write(
      `Requirement set for task ${taskId} (version ${result.set.version}) is already approved.\n`,
    );
    return 0;
  }
  if (result.reapproved) {
    output.write(
      `Requirement set for task ${taskId} (version ${result.set.version}) was already approved, but its approval record was missing or invalid. The set was approved again.\n`,
    );
  }
  output.write(`Approved requirement set v${result.set.version} for task ${taskId}.\n`);
  output.write(`Approved at: ${result.set.approvedAt}\n`);
  output.write("Earlier versions were preserved.\n");
  return 0;
}

async function runStatusCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa requirements status <task-id>\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const taskId = args[0];
  const task = await loadTask(cwd, taskId, output);
  if (!task) return 1;

  let set;
  try {
    set = await readRequirementSet(cwd, taskId);
  } catch (error) {
    if (error instanceof RequirementsError) {
      output.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
  if (!set) {
    output.write(`Task: ${taskId}\n`);
    output.write("Requirement set: none\n");
    output.write("Status: not-generated\n");
    output.write(`Run 'agent-qa requirements generate ${taskId}' to extract requirements.\n`);
    return 0;
  }

  let latestApproved = null;
  try {
    latestApproved = await getLatestApprovedRequirementSet(cwd, taskId);
  } catch {
    // Status still works if older files cannot be listed.
  }

  const lines = [
    `Task: ${set.taskId}`,
    `Requirement set: version ${set.version}`,
    `Status: ${set.status}`,
    `Approved at: ${set.status === "approved" ? set.approvedAt ?? "unknown" : "not approved"}`,
    `Latest approved version: ${latestApproved ? latestApproved.version : "none"}`,
    `Requirements: ${Array.isArray(set.requirements) ? set.requirements.length : 0}`,
    `Ambiguities: ${Array.isArray(set.ambiguities) ? set.ambiguities.length : 0}`,
    `Unresolved questions: ${Array.isArray(set.unresolvedQuestions) ? set.unresolvedQuestions.length : 0}`,
    `Conflicts: ${Array.isArray(set.conflicts) ? set.conflicts.length : 0}`,
    `Provider: ${set.provider?.name ?? "unknown"} (${set.provider?.id ?? "unknown"}), model: ${
      set.provider?.model ?? "unknown"
    }`,
    `Extracted: ${set.extractedAt ?? "unknown"}`,
    `Requirement sets folder: ${requirementsDirectory(cwd)}`,
  ];
  if (set.status !== "approved" && latestApproved) {
    lines.push(
      `Note: version ${latestApproved.version} is approved. The latest version ${set.version} is not approved.`,
    );
  }
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

export async function runRequirementsCommand({
  args = [],
  cwd = process.cwd(),
  output,
  input,
  errorOutput,
}) {
  const errors = errorOutput ?? output;
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    output.write(requirementsHelpText);
    return 0;
  }

  const [command, ...rest] = args;
  if (command === "configure") return runConfigureCommand({ args: rest, cwd, output });
  if (command === "generate") return runGenerateCommand({ args: rest, cwd, output });
  if (command === "list") return runListCommand({ args: rest, cwd, output });
  if (command === "show") return runShowCommand({ args: rest, cwd, output });
  if (command === "validate") return runValidateCommand({ args: rest, cwd, output });
  if (command === "approve") return runApproveCommand({ args: rest, cwd, output });
  if (command === "status") return runStatusCommand({ args: rest, cwd, output });

  errors.write(
    `Unknown requirements command or option: ${args.join(" ")}\nRun 'agent-qa --help' to see available commands.\n`,
  );
  return 1;
}
