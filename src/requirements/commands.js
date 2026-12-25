import { isHelpArg, parseCommandArgs } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import {
  redactEndpointFields,
  safeEndpointDisplay,
  validateHttpEndpoint,
} from "../cli/endpoints.js";
import { CliError, writeJson } from "../cli/errors.js";
import { getHelpText, getUsage, requirementsHelpText } from "../cli/help.js";
import { readProjectConfig, writeProjectConfig } from "../config.js";
import { isStorageSafetyError } from "../storage/safe-storage.js";
import { readTask } from "../tasks/store.js";
import { RequirementsError } from "./errors.js";
import { generateRequirementSet } from "./extract.js";
import { getProvider, listProviders } from "./providers/index.js";
import {
  approveRequirementSet,
  getLatestApprovedRequirementSet,
  listRequirementSets,
  readRequirementSet,
  requirementsDirectory,
} from "./store.js";
import { validateRequirementSet } from "./validate.js";

export { requirementsHelpText };

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function apiKeyStatus(provider, env = process.env) {
  const envName = provider?.apiKeyEnvVar;
  if (!provider?.requiresApiKey || !envName) return null;
  const value = env?.[envName];
  const isSet = typeof value === "string" && value.trim().length > 0;
  return {
    envVar: envName,
    set: isSet,
    message: isSet
      ? `${envName} is set.`
      : `${envName} is not set. Set it in your environment before you run 'veriqo requirements generate'.`,
  };
}

function apiKeyStatusLine(provider, env = process.env) {
  const status = apiKeyStatus(provider, env);
  return status ? `API key: ${status.message}` : null;
}

async function loadConfig(cwd) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    throw new CliError(error.message, { code: "CONFIG_READ_FAILED", cause: error });
  }
  if (!config) {
    throw new CliError("Veriqo is not initialized in this project. Run 'veriqo init' first.", {
      code: "NOT_INITIALIZED",
      hint: "Run 'veriqo init' or 'veriqo setup --agent <name>' first.",
    });
  }
  return config;
}

async function loadTask(cwd, taskId, usage) {
  let task;
  try {
    task = await readTask(cwd, taskId);
  } catch (error) {
    if (isStorageSafetyError(error)) {
      throw new CliError(error.message, { code: error.code, cause: error, usage });
    }
    throw new CliError(error.message, { code: "TASK_READ_FAILED", cause: error, usage });
  }
  if (!task) {
    throw new CliError(`Task not found: ${taskId}`, { code: "TASK_NOT_FOUND", usage });
  }
  return task;
}

function requirementsUsage(key) {
  return getUsage(key);
}

async function runConfigureCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["requirements configure"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: requirementsUsage("requirements configure"),
    unknownOptionPrefix: "Unknown configure option",
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText("requirements configure"));
    return 0;
  }
  const config = await loadConfig(cwd);
  const options = parsed.options;
  const current = isPlainObject(config.requirementsExtraction) ? config.requirementsExtraction : {};
  const hasUpdate =
    options.provider !== undefined || options.model !== undefined || options.endpoint !== undefined;

  if (!hasUpdate) {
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
    const configuredEndpoint =
      typeof providerConfig.endpoint === "string" && providerConfig.endpoint.trim()
        ? providerConfig.endpoint
        : provider?.defaultEndpoint ?? null;
    const keyStatus = apiKeyStatus(provider);
    const safeConfiguredEndpoint =
      configuredEndpoint === null ? null : safeEndpointDisplay(configuredEndpoint);
    if (options.json) {
      writeJson(output, {
        configured: Boolean(provider),
        provider: { id: provider?.id ?? (provider ? providerId : null), name: provider?.name ?? null },
        model: typeof current.model === "string" && current.model ? current.model : null,
        endpoint: safeConfiguredEndpoint,
        apiKey: keyStatus
          ? { envVar: keyStatus.envVar, set: keyStatus.set }
          : null,
      });
      return 0;
    }
    const endpoint = safeConfiguredEndpoint ?? "not set";
    output.write("Requirement extraction configuration:\n");
    output.write(`Provider: ${providerId}\n`);
    output.write(
      `Model: ${typeof current.model === "string" && current.model ? current.model : "not configured"}\n`,
    );
    output.write(`Endpoint: ${endpoint}\n`);
    if (keyStatus) output.write(`API key: ${keyStatus.message}\n`);
    output.write(
      "To change it, run 'veriqo requirements configure --provider ollama --model <model>' or 'veriqo requirements configure --provider gemini --model <model>'.\n",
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
    throw new CliError(
      `Unknown AI provider: ${providerId}. Available providers: ${listProviders()
        .map((item) => item.id)
        .join(", ")}.`,
      {
        code: "UNKNOWN_PROVIDER",
        usage: requirementsUsage("requirements configure"),
      },
    );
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
  if (!model?.trim()) {
    throw new CliError("A model is required. Use --model <model>.", {
      code: "MODEL_REQUIRED",
      usage: requirementsUsage("requirements configure"),
    });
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
    const validated = validateHttpEndpoint(candidate);
    if (validated.error) {
      throw new CliError(validated.error, {
        code: "INVALID_ENDPOINT",
        usage: requirementsUsage("requirements configure"),
      });
    }
    endpoint =
      typeof provider.normalizeEndpoint === "function"
        ? provider.normalizeEndpoint(validated.url.toString())
        : validated.url.toString().replace(/\/+$/, "");
  } else if (options.endpoint !== undefined) {
    throw new CliError(`The ${provider.name} provider does not use --endpoint in this version.`, {
      code: "INVALID_ENDPOINT",
      usage: requirementsUsage("requirements configure"),
    });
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

  const keyStatus = apiKeyStatus(provider);
  let warning = null;
  if (endpoint !== undefined) {
    const host = new URL(endpoint).hostname;
    const localHosts = ["localhost", "127.0.0.1", "::1", "[::1]"];
    if (provider.requiresApiKey) {
      const defaultHost =
        typeof provider.defaultEndpoint === "string"
          ? new URL(provider.defaultEndpoint).hostname
          : null;
      if (defaultHost && host !== defaultHost) {
        warning = `this endpoint is not the ${provider.name} address. Task prompts will be sent to this server.`;
      }
    } else if (!localHosts.includes(host)) {
      warning = "this endpoint is not a local address. Task prompts will be sent to this server.";
    }
  }

  const safeEndpoint = endpoint === undefined ? null : safeEndpointDisplay(endpoint);
  if (options.json) {
    writeJson(output, {
      ok: true,
      configured: true,
      provider: { id: providerId, name: provider.name },
      model,
      endpoint: safeEndpoint,
      apiKey: keyStatus ? { envVar: keyStatus.envVar, set: keyStatus.set } : null,
      warning,
    });
    return 0;
  }
  output.write("Requirement extraction configured.\n");
  output.write(`Provider: ${provider.name} (${providerId})\n`);
  output.write(`Model: ${model}\n`);
  if (safeEndpoint !== null) output.write(`Endpoint: ${safeEndpoint}\n`);
  if (keyStatus) output.write(`API key: ${keyStatus.message}\n`);
  if (provider.requiresApiKey) {
    output.write(
      `Note: Task prompts and follow-up instructions will be sent to the ${provider.name} API when you generate requirements. The API key is not stored in project configuration.\n`,
    );
  }
  if (warning) output.write(`Warning: ${warning}\n`);
  return 0;
}

function parseOnePositional(args, key, helpText) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS[key];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(key),
    ...parseOptions,
  });
  if (parsed.help) return { helpText };
  return { ...parsed, json: parsed.options.json === true, positional: parsed.positionals[0] };
}

async function runGenerateCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["requirements generate"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: requirementsUsage("requirements generate"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText("requirements generate"));
    return 0;
  }
  const config = await loadConfig(cwd);
  const taskId = parsed.positionals[0];
  const { set, path } = await generateRequirementSet({ cwd, taskId, config });
  if (parsed.options.json) {
    writeJson(output, {
      taskId: set.taskId,
      version: set.version,
      status: set.status,
      counts: {
        requirements: set.requirements.length,
        ambiguities: set.ambiguities.length,
        unresolvedQuestions: set.unresolvedQuestions.length,
        conflicts: set.conflicts.length,
      },
      provider: redactEndpointFields(set.provider),
      path,
      set: redactEndpointFields(set),
    });
    return 0;
  }
  output.write(`Generated requirement set v${set.version} for task ${set.taskId}.\n`);
  output.write(`Status: ${set.status}\n`);
  output.write(`Requirements: ${set.requirements.length}\n`);
  output.write(`Ambiguities: ${set.ambiguities.length}\n`);
  output.write(`Unresolved questions: ${set.unresolvedQuestions.length}\n`);
  output.write(`Conflicts: ${set.conflicts.length}\n`);
  output.write(`Provider: ${set.provider.name} (${set.provider.id}), model: ${set.provider.model}\n`);
  output.write(`Saved: ${path}\n`);
  output.write(
    `Review the JSON file, then run 'veriqo requirements validate ${set.taskId}' and 'veriqo requirements approve ${set.taskId}'.\n`,
  );
  return 0;
}

async function runListCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS["requirements list"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: requirementsUsage("requirements list"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText("requirements list"));
    return 0;
  }
  await loadConfig(cwd);
  const sets = await listRequirementSets(cwd);
  if (parsed.options.json) {
    writeJson(output, { requirementSets: sets.map((set) => redactEndpointFields(set)) });
    return 0;
  }
  if (sets.length === 0) {
    output.write("No requirement sets.\n");
    output.write(
      "Run 'veriqo requirements generate <task-id>' to extract requirements from a captured task.\n",
    );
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
  const parsed = parseOnePositional(args, "requirements show", getHelpText("requirements show"));
  if (parsed.helpText) {
    output.write(parsed.helpText);
    return 0;
  }
  await loadConfig(cwd);
  const taskId = parsed.positional;
  await loadTask(cwd, taskId, requirementsUsage("requirements show"));
  let set;
  try {
    set = await readRequirementSet(cwd, taskId);
  } catch (error) {
    if (error instanceof RequirementsError) throw error;
    throw error;
  }
  if (!set) {
    throw new CliError(`No requirement set found for task ${taskId}.`, {
      code: "REQUIREMENT_SET_NOT_FOUND",
      hint: `Run 'veriqo requirements generate ${taskId}' to create one.`,
      usage: requirementsUsage("requirements show"),
    });
  }
  if (parsed.json) {
    writeJson(output, { set: redactEndpointFields(set) });
    return 0;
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
    }${set.provider?.endpoint ? `, endpoint: ${safeEndpointDisplay(set.provider.endpoint)}` : ""}`,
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
    const ambiguityImpact = requirement?.ambiguityImpact
      ? ` [impact: ${requirement.ambiguityImpact}]`
      : "";
    const missingImpact = requirement?.missingInformationImpact
      ? ` [impact: ${requirement.missingInformationImpact}]`
      : "";
    lines.push(`   Ambiguity: ${requirement?.ambiguity ?? "none"}${ambiguityImpact}`);
    lines.push(
      `   Missing information: ${requirement?.missingInformation ?? "none"}${missingImpact}`,
    );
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

async function loadRequirementSetOrThrow(cwd, taskId, usage) {
  try {
    const set = await readRequirementSet(cwd, taskId);
    if (!set) {
      throw new CliError(`No requirement set found for task ${taskId}.`, {
        code: "REQUIREMENT_SET_NOT_FOUND",
        hint: `Run 'veriqo requirements generate ${taskId}' to create one.`,
        usage,
      });
    }
    return set;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw error;
  }
}

async function runValidateCommand({ args, cwd, output }) {
  const parsed = parseOnePositional(
    args,
    "requirements validate",
    getHelpText("requirements validate"),
  );
  if (parsed.helpText) {
    output.write(parsed.helpText);
    return 0;
  }
  await loadConfig(cwd);
  const taskId = parsed.positional;
  const task = await loadTask(cwd, taskId, requirementsUsage("requirements validate"));
  const set = await loadRequirementSetOrThrow(
    cwd,
    taskId,
    requirementsUsage("requirements validate"),
  );
  const validation = validateRequirementSet(set, { task });
  if (!validation.valid) {
    if (parsed.json) {
      writeJson(output, {
        taskId,
        version: set.version ?? null,
        valid: false,
        status: set.status ?? null,
        errors: validation.errors,
        set: redactEndpointFields(set),
      });
      return 1;
    }
    output.write(
      `Requirement set validation failed for task ${taskId} (version ${set.version ?? "unknown"}):\n`,
    );
    for (const error of validation.errors) output.write(`  - ${error}\n`);
    return 1;
  }
  if (parsed.json) {
    writeJson(output, {
      taskId,
      version: set.version,
      valid: true,
      status: set.status,
      requirementsCount: set.requirements.length,
      errors: [],
      set: redactEndpointFields(set),
    });
    return 0;
  }
  output.write(`Requirement set for task ${taskId} (version ${set.version}) is valid.\n`);
  output.write(`Status: ${set.status}\n`);
  output.write(`Requirements: ${set.requirements.length}\n`);
  return 0;
}

async function runApproveCommand({ args, cwd, output }) {
  const parsed = parseOnePositional(args, "requirements approve", getHelpText("requirements approve"));
  if (parsed.helpText) {
    output.write(parsed.helpText);
    return 0;
  }
  await loadConfig(cwd);
  const taskId = parsed.positional;
  const task = await loadTask(cwd, taskId, requirementsUsage("requirements approve"));
  const result = await approveRequirementSet(cwd, taskId, { task });

  if (!result.approved) {
    if (parsed.json) {
      writeJson(output, {
        approved: false,
        alreadyApproved: false,
        reapproved: false,
        taskId,
        version: result.set?.version ?? null,
        errors: result.validation?.errors ?? [],
      });
      return 1;
    }
    output.write(
      `Requirement set validation failed for task ${taskId} (version ${result.set.version ?? "unknown"}). Approval was not granted:\n`,
    );
    for (const error of result.validation.errors) output.write(`  - ${error}\n`);
    return 1;
  }
  if (parsed.json) {
    writeJson(output, {
      approved: true,
      alreadyApproved: result.alreadyApproved === true,
      reapproved: result.reapproved === true,
      taskId,
      version: result.set.version,
      approvedAt: result.set.approvedAt,
      set: redactEndpointFields(result.set),
    });
    return 0;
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
  const parsed = parseOnePositional(args, "requirements status", getHelpText("requirements status"));
  if (parsed.helpText) {
    output.write(parsed.helpText);
    return 0;
  }
  await loadConfig(cwd);
  const taskId = parsed.positional;
  await loadTask(cwd, taskId, requirementsUsage("requirements status"));

  let set;
  try {
    set = await readRequirementSet(cwd, taskId);
  } catch (error) {
    if (error instanceof RequirementsError) throw error;
    throw error;
  }
  if (!set) {
    if (parsed.json) {
      writeJson(output, {
        taskId,
        requirementSet: null,
        status: "not-generated",
        latestApprovedVersion: null,
      });
      return 0;
    }
    output.write(`Task: ${taskId}\n`);
    output.write("Requirement set: none\n");
    output.write("Status: not-generated\n");
    output.write(`Run 'veriqo requirements generate ${taskId}' to extract requirements.\n`);
    return 0;
  }

  let latestApproved = null;
  try {
    latestApproved = await getLatestApprovedRequirementSet(cwd, taskId);
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    // Status still works if older files cannot be listed.
  }

  if (parsed.json) {
    writeJson(output, {
      taskId: set.taskId,
      requirementSet: redactEndpointFields(set),
      status: set.status,
      latestApprovedVersion: latestApproved?.version ?? null,
      counts: {
        requirements: Array.isArray(set.requirements) ? set.requirements.length : 0,
        ambiguities: Array.isArray(set.ambiguities) ? set.ambiguities.length : 0,
        unresolvedQuestions: Array.isArray(set.unresolvedQuestions)
          ? set.unresolvedQuestions.length
          : 0,
        conflicts: Array.isArray(set.conflicts) ? set.conflicts.length : 0,
      },
      requirementSetsFolder: requirementsDirectory(cwd),
    });
    return 0;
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

export async function runRequirementsCommand({ args = [], cwd = process.cwd(), output }) {
  if (args.length === 0 || (args.length === 1 && isHelpArg(args[0]))) {
    output.write(requirementsHelpText);
    return 0;
  }
  if (isHelpArg(args[0])) {
    throw new CliError(`Unexpected argument: ${args[1]}`, {
      code: "INVALID_ARGUMENTS",
      usage: requirementsUsage("requirements"),
    });
  }

  const [command, ...rest] = args;
  if (command === "configure") return runConfigureCommand({ args: rest, cwd, output });
  if (command === "generate") return runGenerateCommand({ args: rest, cwd, output });
  if (command === "list") return runListCommand({ args: rest, cwd, output });
  if (command === "show") return runShowCommand({ args: rest, cwd, output });
  if (command === "validate") return runValidateCommand({ args: rest, cwd, output });
  if (command === "approve") return runApproveCommand({ args: rest, cwd, output });
  if (command === "status") return runStatusCommand({ args: rest, cwd, output });

  throw new CliError(`Unknown requirements command or option: ${args.join(" ")}`, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'veriqo requirements --help' to see requirement commands.",
    usage: requirementsUsage("requirements"),
  });
}
