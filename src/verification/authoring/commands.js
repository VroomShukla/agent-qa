import { isHelpArg, parseCommandArgs } from "../../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../../cli/command-options.js";
import {
  redactEndpointFields,
  safeEndpointDisplay,
} from "../../cli/endpoints.js";
import { CliError, writeJson } from "../../cli/errors.js";
import { getHelpText, getUsage } from "../../cli/help.js";
import { readProjectConfig, writeProjectConfig } from "../../config.js";
import { getProvider, listProviders } from "../../requirements/providers/index.js";
import { describeBrowserStep, extractSyntheticData } from "../browser/recipe.js";
import { VERIFICATION_METHODS } from "../constants.js";
import { VerificationError } from "../errors.js";
import { runPlanPath } from "../store.js";
import { formatCoverageText, loadRunCoverage } from "./coverage.js";
import { generateAndSaveProposals, prepareProposalContext } from "./generate.js";
import {
  PROPOSAL_STATUS,
  acceptProposal,
  loadRunAuthoringState,
  readProposalDocument,
  rejectProposal,
} from "./proposals.js";
import {
  AUTHORING_CONFIG_KEY,
  apiKeyStatusLine,
  validateAuthoringEndpoint,
} from "./settings.js";

export const authoringHelpText = getHelpText("verify");

const PROPOSE_KEY = "verify propose";
const PROPOSALS_KEY = "verify proposals";
const PROPOSAL_SHOW_KEY = "verify proposal show";
const PROPOSAL_ACCEPT_KEY = "verify proposal accept";
const PROPOSAL_REJECT_KEY = "verify proposal reject";
const COVERAGE_KEY = "verify coverage";
const AUTHOR_CONFIGURE_KEY = "verify author configure";

function apiKeyJson(provider) {
  const envName = provider?.apiKeyEnvVar;
  if (!provider?.requiresApiKey || !envName) return null;
  const value = process.env?.[envName];
  return { envVar: envName, set: typeof value === "string" && value.trim().length > 0 };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function loadProjectConfig(cwd) {
  let config;
  try {
    config = await readProjectConfig(cwd);
  } catch (error) {
    throw new VerificationError(error.message, "CONFIG_READ_FAILED");
  }
  if (!config) {
    throw new VerificationError(
      "Veriqo is not initialized in this project. Run 'veriqo init' first.",
      "NOT_INITIALIZED",
    );
  }
  return config;
}

async function runAuthorConfigureCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS[AUTHOR_CONFIGURE_KEY];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(AUTHOR_CONFIGURE_KEY),
    unknownOptionPrefix: "Unknown configure option",
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText(AUTHOR_CONFIGURE_KEY));
    return 0;
  }
  const json = parsed.options.json === true;
  const { json: _json, ...options } = parsed.options;
  const config = await loadProjectConfig(cwd);
  const current = isPlainObject(config[AUTHORING_CONFIG_KEY])
    ? config[AUTHORING_CONFIG_KEY]
    : {};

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
        : provider?.defaultEndpoint ?? null;
    const safeEndpoint = endpoint === null ? null : safeEndpointDisplay(endpoint);
    if (json) {
      writeJson(output, {
        configured: Boolean(provider && typeof current.model === "string" && current.model),
        provider: { id: provider?.id ?? null, name: provider?.name ?? null },
        model: typeof current.model === "string" && current.model ? current.model : null,
        endpoint: safeEndpoint ?? null,
        apiKey: apiKeyJson(provider),
      });
      return 0;
    }
    output.write("Verification authoring configuration:\n");
    output.write(
      `Provider: ${
        provider ? `${provider.name} (${provider.id})` : providerId
      }\n`,
    );
    output.write(
      `Model: ${typeof current.model === "string" && current.model ? current.model : "not configured"}\n`,
    );
    output.write(`Endpoint: ${safeEndpoint ?? "not set"}\n`);
    const keyLine = apiKeyStatusLine(provider);
    if (keyLine) output.write(`${keyLine}\n`);
    output.write(
      "To change it, run 'veriqo verify author configure --provider ollama --model <model>' or 'veriqo verify author configure --provider gemini --model <model>'.\n",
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
    throw new VerificationError(
      `Unknown AI provider: ${providerId}. Available providers: ${listProviders()
        .map((item) => item.id)
        .join(", ")}.`,
      "UNKNOWN_PROVIDER",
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
  if (!model) {
    throw new VerificationError(
      "A model is required. Use --model <model>.",
      "MODEL_REQUIRED",
    );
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
    const validated = validateAuthoringEndpoint(candidate);
    if (validated.error) {
      throw new VerificationError(validated.error, "INVALID_ENDPOINT");
    }
    endpoint =
      typeof provider.normalizeEndpoint === "function"
        ? provider.normalizeEndpoint(validated.url.toString())
        : validated.url.toString().replace(/\/+$/, "");
  } else if (options.endpoint !== undefined) {
    throw new VerificationError(
      `The ${provider.name} provider does not use --endpoint in this version.`,
      "INVALID_ENDPOINT",
    );
  }

  const nextProviders = {
    ...currentProviders,
    [providerId]: {
      ...currentProviderConfig,
      ...(endpoint !== undefined ? { endpoint } : {}),
    },
  };
  config[AUTHORING_CONFIG_KEY] = {
    ...current,
    provider: providerId,
    model,
    providers: nextProviders,
  };
  await writeProjectConfig(cwd, config);

  let warning = null;
  if (endpoint !== undefined) {
    const host = new URL(endpoint).hostname;
    const localHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
    if (provider.requiresApiKey) {
      const defaultHost =
        typeof provider.defaultEndpoint === "string"
          ? new URL(provider.defaultEndpoint).hostname
          : null;
      if (defaultHost && host !== defaultHost) {
        warning = `this endpoint is not the ${provider.name} address. Project context will be sent to this server.`;
      }
    } else if (!localHosts.has(host)) {
      warning = "this endpoint is not a local address. Project context will be sent to this server.";
    }
  }
  const keyLine = apiKeyStatusLine(provider);
  const safeEndpoint = endpoint === undefined ? null : safeEndpointDisplay(endpoint);
  if (json) {
    writeJson(output, {
      ok: true,
      configured: true,
      provider: { id: providerId, name: provider.name },
      model,
      endpoint: safeEndpoint,
      apiKey: apiKeyJson(provider),
      warning,
    });
    return 0;
  }
  output.write("Verification authoring configured.\n");
  output.write(`Provider: ${provider.name} (${providerId})\n`);
  output.write(`Model: ${model}\n`);
  if (safeEndpoint !== null) output.write(`Endpoint: ${safeEndpoint}\n`);
  if (keyLine) output.write(`${keyLine}\n`);
  if (provider.requiresApiKey) {
    output.write(
      `Note: Approved requirements, test catalog metadata, and included project files will be sent to the ${provider.name} API when you run 'veriqo verify propose'. The API key is not stored in project configuration.\n`,
    );
  }
  if (warning) output.write(`Warning: ${warning}\n`);
  return 0;
}

function parseProposeArgs(args) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS[PROPOSE_KEY];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(PROPOSE_KEY),
    ...parseOptions,
  });
  if (parsed.help) return { help: true };
  return {
    runId: parsed.positionals[0],
    includeFiles: parsed.options.include ?? [],
    preview: parsed.options.preview === true,
    allowCloud: parsed.options.allowCloud === true,
    json: parsed.options.json === true,
  };
}

function printContextPreview(output, prepared) {
  const meta = prepared.contextResult.metadata;
  const included = meta.includedFiles.map((file) => {
    const flags = [];
    if (file.truncated) flags.push("truncated");
    if (file.binary) flags.push("binary");
    return `${file.path}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`;
  });
  const lines = [
    "Verification authoring context",
    `  Context SHA-256: ${prepared.contextResult.hash}`,
    `  Provider: ${prepared.selected.provider.name} (${prepared.selected.provider.id}), model: ${prepared.selected.settings.model}`,
    ...(prepared.selected.settings.endpoint
      ? [`  Endpoint: ${safeEndpointDisplay(prepared.selected.settings.endpoint)}`]
      : []),
    `  Requirements: ${prepared.snapshot.requirements.length}; test candidates: ${(prepared.plan.testCatalog ?? []).length}`,
    `  Included files: ${included.length === 0 ? "none" : included.join(", ")}`,
    `  Context characters: ${meta.chars}; truncated: ${meta.truncated ? "yes" : "no"}; redacted: ${meta.redacted ? "yes" : "no"}`,
    "",
    "Context preview (redacted and truncated; this is what is sent to the provider):",
    prepared.contextResult.text,
    "End of context preview.",
  ];
  output.write(`${lines.join("\n")}\n`);
}

function describeProposalCheck(proposal, plan) {
  if (proposal.method === VERIFICATION_METHODS.PROJECT_TESTS) {
    const catalog = Array.isArray(plan?.testCatalog) ? plan.testCatalog : [];
    const entry = catalog.find((item) => item?.id === proposal.testId);
    return `project test ${proposal.testId ?? "(missing)"}${
      entry?.label ? ` - ${entry.label}` : ""
    }`;
  }
  if (proposal.method === VERIFICATION_METHODS.BROWSER) {
    const steps = Array.isArray(proposal.recipe?.steps) ? proposal.recipe.steps : [];
    return `browser recipe with ${steps.length} step${steps.length === 1 ? "" : "s"}`;
  }
  if (proposal.method === VERIFICATION_METHODS.FILE_INSPECTION) {
    const check = proposal.fileCheck ?? {};
    const literal =
      check.type === "file-contains" ? ` contains ${JSON.stringify(check.text)}` : "";
    return `${check.type ?? "file-inspection"} ${check.path ?? "(missing)"}${literal}`;
  }
  return String(proposal.method ?? "unknown");
}

function contextJson(prepared) {
  const meta = prepared.contextResult.metadata;
  return {
    hash: prepared.contextResult.hash,
    chars: meta.chars,
    truncated: meta.truncated === true,
    redacted: meta.redacted === true,
    includedFiles: meta.includedFiles,
  };
}

function providerJson(prepared) {
  return {
    id: prepared.selected.provider.id,
    name: prepared.selected.provider.name,
    model: prepared.selected.settings.model,
    ...(prepared.selected.settings.endpoint
      ? { endpoint: safeEndpointDisplay(prepared.selected.settings.endpoint) }
      : {}),
  };
}

async function runProposeCommand({ args, cwd, output, errorOutput }) {
  const errors = errorOutput ?? output;
  const parsed = parseProposeArgs(args);
  if (parsed.help) {
    output.write(getHelpText(PROPOSE_KEY));
    return 0;
  }
  const prepared = await prepareProposalContext({
    cwd,
    runId: parsed.runId,
    includeFiles: parsed.includeFiles,
  });
  const progress = parsed.json ? errors : output;
  printContextPreview(progress, prepared);
  if (prepared.cloudWarning) progress.write(`${prepared.cloudWarning}\n`);
  if (parsed.preview) {
    if (parsed.json) {
      writeJson(output, {
        runId: parsed.runId,
        preview: true,
        provider: providerJson(prepared),
        context: contextJson(prepared),
        requirements: prepared.snapshot.requirements.length,
        testCandidates: (prepared.plan.testCatalog ?? []).length,
        cloud: prepared.cloud,
        cloudWarning: prepared.cloudWarning,
      });
      return 0;
    }
    output.write(
      "Preview only. No provider request was sent and no proposal file was written.\n",
    );
    return 0;
  }
  if (prepared.cloud && !parsed.allowCloud) {
    const message = `The provider was not called and no proposals were saved. Review the context preview, then rerun 'veriqo verify propose ${parsed.runId}${
      parsed.includeFiles.length > 0
        ? ` ${parsed.includeFiles.map((file) => `--include ${file}`).join(" ")}`
        : ""
    } --allow-cloud' to send this context to ${prepared.selected.provider.name}.`;
    if (parsed.json) {
      writeJson(output, {
        runId: parsed.runId,
        preview: false,
        consentRequired: true,
        provider: providerJson(prepared),
        context: contextJson(prepared),
        cloudWarning: prepared.cloudWarning,
        message,
      });
      return 1;
    }
    output.write(`${message}\n`);
    return 1;
  }
  if (prepared.cloud && parsed.allowCloud) {
    progress.write(
      `Sending project context to ${prepared.selected.provider.name} because --allow-cloud was given.\n`,
    );
  }
  const generated = await generateAndSaveProposals({
    cwd,
    runId: parsed.runId,
    prepared,
  });
  const pending = generated.doc.proposals.filter(
    (proposal) => proposal.status === PROPOSAL_STATUS.PENDING,
  );
  if (parsed.json) {
    writeJson(output, {
      runId: parsed.runId,
      total: generated.total,
      pending: generated.added,
      rejected: generated.rejected,
      context: contextJson(prepared),
      provider: providerJson(prepared),
      requirements: prepared.snapshot.requirements.length,
      testCandidates: (prepared.plan.testCatalog ?? []).length,
      proposalsPath: generated.path,
      pendingProposalIds: pending.map((proposal) => proposal.id),
      document: redactEndpointFields(generated.doc),
    });
    return 0;
  }
  const lines = [
    `Verification proposals generated for run ${parsed.runId}.`,
    `Model proposals: ${generated.total}; pending: ${generated.added}; rejected by validator: ${generated.rejected}`,
    `Context SHA-256: ${generated.contextResult.hash}`,
    `Requirements: ${prepared.snapshot.requirements.length}; test candidates: ${(prepared.plan.testCatalog ?? []).length}`,
    `Proposals file: ${generated.path}`,
  ];
  if (pending.length > 0) {
    lines.push("Pending proposals:");
    for (const proposal of pending) {
      lines.push(
        `  [${proposal.id}] ${proposal.requirementId} criterion ${proposal.criterionIndex + 1} (${proposal.method}): ${describeProposalCheck(proposal, prepared.plan)}`,
      );
    }
  }
  lines.push(
    `Review proposals with 'veriqo verify proposals ${parsed.runId}'.`,
    `Inspect one with 'veriqo verify proposal show ${parsed.runId} <proposal-id>'.`,
    `Accept one with 'veriqo verify proposal accept ${parsed.runId} <proposal-id>', or reject it with 'veriqo verify proposal reject ${parsed.runId} <proposal-id> --reason "<text>"'.`,
    "Pending proposals are not in plan.json. Only accepted proposals become executable checks.",
  );
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

function parseListJsonArgs(args, key) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS[key];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(key),
    ...parseOptions,
  });
  if (parsed.help) return { help: true };
  return { runId: parsed.positionals[0], json: parsed.options.json === true };
}

function formatProposalHistoryEntry(entry) {
  const target = entry.proposalId ?? "batch";
  const reason = entry.reason ? ` - ${entry.reason}` : "";
  return `${entry.at ?? "unknown"} ${entry.action ?? "event"} (${entry.by ?? "unknown"}) ${target}${reason}`;
}

async function runProposalsCommand({ args, cwd, output }) {
  const parsed = parseListJsonArgs(args, PROPOSALS_KEY);
  if (parsed.help) {
    output.write(getHelpText(PROPOSALS_KEY));
    return 0;
  }
  const state = await loadRunAuthoringState({ cwd, runId: parsed.runId });
  const loaded = await readProposalDocument({
    cwd,
    runId: parsed.runId,
    run: state.run,
    snapshot: state.snapshot,
    plan: state.plan,
    persist: true,
  });
  const doc = loaded.doc;
  if (parsed.json) {
    output.write(`${JSON.stringify(redactEndpointFields(doc), null, 2)}\n`);
    return 0;
  }
  const counts = {
    pending: 0,
    accepted: 0,
    rejected: 0,
    stale: 0,
  };
  for (const proposal of doc.proposals) {
    if (Object.prototype.hasOwnProperty.call(counts, proposal.status)) {
      counts[proposal.status] += 1;
    }
  }
  const lines = [
    `Verification proposals: ${parsed.runId}`,
    `Task: ${doc.taskId}`,
    `Proposals file: ${loaded.path}`,
    `Context SHA-256: ${doc.context?.hash ?? "none recorded"}`,
    `Provider: ${
      doc.context?.provider
        ? `${doc.context.provider.name} (${doc.context.provider.id}), model: ${doc.context.provider.model}`
        : "not recorded"
    }`,
    `Proposals: total ${doc.proposals.length}, pending ${counts.pending}, accepted ${counts.accepted}, rejected ${counts.rejected}, stale ${counts.stale}`,
  ];
  if (doc.proposals.length === 0) {
    lines.push(
      `No proposals have been generated for this run. Run 'veriqo verify propose ${parsed.runId}'.`,
    );
  } else {
    for (const proposal of doc.proposals) {
      const active =
        proposal.status === PROPOSAL_STATUS.PENDING ||
        proposal.status === PROPOSAL_STATUS.ACCEPTED ||
        proposal.status === PROPOSAL_STATUS.REJECTED ||
        proposal.status === PROPOSAL_STATUS.STALE;
      lines.push(
        `[${proposal.id}] ${proposal.status} - ${proposal.requirementId ?? "unknown"} criterion ${
          Number.isInteger(proposal.criterionIndex) ? proposal.criterionIndex + 1 : "unknown"
        } (${proposal.method ?? "unknown"})`,
      );
      lines.push(`  Proposed check: ${describeProposalCheck(proposal, state.plan)}`);
      if (proposal.rationale) lines.push(`  Rationale: ${proposal.rationale}`);
      if (proposal.rejectionReason) {
        lines.push(
          `  Rejected by ${proposal.rejectedBy ?? "unknown"}: ${proposal.rejectionReason}`,
        );
      }
      if (proposal.staleReason) lines.push(`  Stale: ${proposal.staleReason}`);
      if (proposal.appliedCheckId) {
        lines.push(`  Applied check: ${proposal.appliedCheckId}`);
      }
      if (!active) lines.push("  Status is not recognized.");
    }
  }
  if (doc.history.length > 0) {
    lines.push("", "Recent history:");
    for (const entry of doc.history.slice(-20)) {
      lines.push(`  - ${formatProposalHistoryEntry(entry)}`);
    }
  }
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

function parseShowArgs(args) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS[PROPOSAL_SHOW_KEY];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(PROPOSAL_SHOW_KEY),
    ...parseOptions,
  });
  if (parsed.help) return { help: true };
  return {
    runId: parsed.positionals[0],
    proposalId: parsed.positionals[1],
    json: parsed.options.json === true,
  };
}

async function runProposalShowCommand({ args, cwd, output }) {
  const parsed = parseShowArgs(args);
  if (parsed.help) {
    output.write(getHelpText(PROPOSAL_SHOW_KEY));
    return 0;
  }
  const state = await loadRunAuthoringState({ cwd, runId: parsed.runId });
  const loaded = await readProposalDocument({
    cwd,
    runId: parsed.runId,
    run: state.run,
    snapshot: state.snapshot,
    plan: state.plan,
    persist: true,
  });
  const doc = loaded.doc;
  const proposal = doc.proposals.find((entry) => entry.id === parsed.proposalId);
  if (!proposal) {
    throw new VerificationError(
      `Proposal not found: ${parsed.proposalId} for run ${parsed.runId}.`,
      "PROPOSAL_NOT_FOUND",
    );
  }
  const history = doc.history.filter((entry) => entry.proposalId === proposal.id);
  if (parsed.json) {
    output.write(
      `${JSON.stringify(
        redactEndpointFields({
          runId: parsed.runId,
          proposal,
          context: doc.context,
          history,
        }),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const lines = [
    `Proposal: ${proposal.id}`,
    `Run: ${parsed.runId}`,
    `Task: ${doc.taskId}`,
    `Status: ${proposal.status}`,
    `Requirement: ${proposal.requirementId ?? "unknown"} criterion ${
      Number.isInteger(proposal.criterionIndex) ? proposal.criterionIndex + 1 : "unknown"
    }`,
    `Criterion: ${proposal.targetCriterion ?? "unknown"}`,
    `Method: ${proposal.method ?? "unknown"}`,
    `Rationale: ${proposal.rationale ?? "none"}`,
    `Created: ${proposal.createdAt ?? "unknown"}`,
    `Updated: ${proposal.updatedAt ?? "unknown"}`,
    `Reviewed: ${proposal.reviewedAt ?? "not reviewed"}`,
    `Proposed check: ${describeProposalCheck(proposal, state.plan)}`,
  ];
  if (proposal.method === VERIFICATION_METHODS.PROJECT_TESTS) {
    lines.push(`  Test ID: ${proposal.testId ?? "unknown"}`);
    lines.push(`  Test identity: ${proposal.baseTestIdentity ?? "unknown"}`);
  }
  if (proposal.method === VERIFICATION_METHODS.BROWSER) {
    const steps = Array.isArray(proposal.recipe?.steps) ? proposal.recipe.steps : [];
    lines.push("  Browser recipe steps:");
    steps.forEach((step, index) => {
      lines.push(`    ${index + 1}. ${describeBrowserStep(step)}`);
    });
    const synthetic = extractSyntheticData(proposal.recipe);
    if (synthetic.length > 0) {
      lines.push("  Synthetic test data:");
      for (const entry of synthetic) {
        if (entry.action === "fill") {
          lines.push(
            `    - fill ${entry.target} = ${JSON.stringify(entry.value)}${entry.sensitive ? " (sensitive)" : ""}`,
          );
        } else {
          lines.push(
            `    - select-option ${entry.target} = ${JSON.stringify(entry.values)}`,
          );
        }
      }
    }
    if (proposal.validation?.browserBaseUrlConfigured === false) {
      lines.push(
        "  Plan note: browser.baseUrl is not set in plan.json. Set browser.baseUrl to a local URL before accepting this browser proposal.",
      );
    }
  }
  if (proposal.method === VERIFICATION_METHODS.FILE_INSPECTION) {
    const check = proposal.fileCheck ?? {};
    lines.push(`  Check type: ${check.type ?? "unknown"}`);
    lines.push(`  Path: ${check.path ?? "unknown"}`);
    if (check.type === "file-contains") {
      lines.push(`  Required text: ${JSON.stringify(check.text ?? "")}`);
    }
  }
  if (proposal.appliedCheckId) {
    lines.push(`Applied check: ${proposal.appliedCheckId}`);
  }
  if (proposal.staleReason) lines.push(`Stale reason: ${proposal.staleReason}`);
  if (proposal.rejectionReason) {
    lines.push(
      `Rejection reason (${proposal.rejectedBy ?? "unknown"}): ${proposal.rejectionReason}`,
    );
  }
  lines.push(
    `Validation: ${proposal.validation?.valid ? "valid" : "invalid"}${
      Array.isArray(proposal.validation?.errors) && proposal.validation.errors.length > 0
        ? ` - ${proposal.validation.errors.join(" ")}`
        : ""
    }`,
  );
  lines.push("", `History (${history.length}):`);
  if (history.length === 0) {
    lines.push("  None.");
  } else {
    for (const entry of history) {
      lines.push(`  - ${formatProposalHistoryEntry(entry)}`);
    }
  }
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runProposalAcceptCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS[PROPOSAL_ACCEPT_KEY];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(PROPOSAL_ACCEPT_KEY),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(getHelpText(PROPOSAL_ACCEPT_KEY));
    return 0;
  }
  const [runId, proposalId] = parsed.positionals;
  const result = await acceptProposal({ cwd, runId, proposalId });
  const planPath = runPlanPath(cwd, runId);
  if (parsed.options.json) {
    writeJson(output, {
      runId,
      proposalId,
      checkId: result.checkId,
      proposal: result.proposal,
      planPath,
    });
    return 0;
  }
  const lines = [
    `Accepted proposal ${proposalId} as check ${result.checkId}.`,
    `Requirement: ${result.proposal.requirementId} criterion ${result.proposal.criterionIndex + 1}`,
    `Method: ${result.proposal.method}`,
    `Plan: ${planPath}`,
    `Run 'veriqo verify run ${runId}' to execute the plan.`,
    "Each accepted check still needs fresh permission and fresh evidence. Approval and evidence are never reused.",
  ];
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

function parseRejectArgs(args) {
  const { options: optionSpec, ...parseOptions } =
    COMMAND_ARGUMENT_SPECS[PROPOSAL_REJECT_KEY];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage(PROPOSAL_REJECT_KEY),
    ...parseOptions,
  });
  if (parsed.help) return { help: true };
  const reason = typeof parsed.options.reason === "string" ? parsed.options.reason.trim() : "";
  if (!reason) {
    throw new CliError("Usage: --reason needs a non-empty text value.", {
      code: "INVALID_ARGUMENTS",
      usage: getUsage(PROPOSAL_REJECT_KEY),
    });
  }
  return {
    runId: parsed.positionals[0],
    proposalId: parsed.positionals[1],
    reason,
    json: parsed.options.json === true,
  };
}

async function runProposalRejectCommand({ args, cwd, output }) {
  const parsed = parseRejectArgs(args);
  if (parsed.help) {
    output.write(getHelpText(PROPOSAL_REJECT_KEY));
    return 0;
  }
  const result = await rejectProposal({
    cwd,
    runId: parsed.runId,
    proposalId: parsed.proposalId,
    reason: parsed.reason,
  });
  if (parsed.json) {
    writeJson(output, {
      runId: parsed.runId,
      proposalId: parsed.proposalId,
      proposal: result.proposal,
      reason: result.proposal.rejectionReason,
    });
    return 0;
  }
  const lines = [
    `Rejected proposal ${parsed.proposalId}.`,
    `Reason: ${result.proposal.rejectionReason}`,
    "The plan was not changed. Rejected proposals stay outside plan.json.",
  ];
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runCoverageCommand({ args, cwd, output }) {
  const parsed = parseListJsonArgs(args, COVERAGE_KEY);
  if (parsed.help) {
    output.write(getHelpText(COVERAGE_KEY));
    return 0;
  }
  const coverage = await loadRunCoverage({
    cwd,
    runId: parsed.runId,
    persist: true,
  });
  if (parsed.json) {
    writeJson(output, redactEndpointFields(coverage));
  } else {
    output.write(formatCoverageText(coverage));
  }
  return 0;
}

export async function runAuthoringVerifyCommand({
  command,
  args = [],
  cwd = process.cwd(),
  output,
  errorOutput,
}) {
  const errors = errorOutput ?? output;
  if (command === "author") {
    if (args.length === 0) {
      output.write(getHelpText("verify author"));
      return 0;
    }
    if (isHelpArg(args[0])) {
      if (args.length === 1) {
        output.write(getHelpText("verify author"));
        return 0;
      }
      throw new CliError(`Unexpected argument: ${args[1]}`, {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify author"),
      });
    }
    if (args[0] !== "configure") {
      throw new CliError(`Unknown author command or option: ${args.join(" ")}`, {
        code: "UNKNOWN_COMMAND",
        hint: "Run 'veriqo verify author --help' for usage.",
        usage: getUsage("verify author"),
      });
    }
    return runAuthorConfigureCommand({ args: args.slice(1), cwd, output });
  }
  if (command === "propose") {
    return runProposeCommand({ args, cwd, output, errorOutput: errors });
  }
  if (command === "proposals") {
    return runProposalsCommand({ args, cwd, output });
  }
  if (command === "proposal") {
    const [subcommand, ...rest] = args;
    if (!subcommand) {
      output.write(getHelpText("verify proposal"));
      return 0;
    }
    if (isHelpArg(subcommand)) {
      if (args.length === 1) {
        output.write(getHelpText("verify proposal"));
        return 0;
      }
      throw new CliError(`Unexpected argument: ${args[1]}`, {
        code: "INVALID_ARGUMENTS",
        usage: getUsage("verify proposal"),
      });
    }
    if (subcommand === "show") return runProposalShowCommand({ args: rest, cwd, output });
    if (subcommand === "accept") return runProposalAcceptCommand({ args: rest, cwd, output });
    if (subcommand === "reject") return runProposalRejectCommand({ args: rest, cwd, output });
    throw new CliError(`Unknown proposal command or option: ${args.join(" ")}`, {
      code: "UNKNOWN_COMMAND",
      hint: "Run 'veriqo verify proposal --help' for usage.",
      usage: getUsage("verify proposal"),
    });
  }
  if (command === "coverage") {
    return runCoverageCommand({ args, cwd, output });
  }
  throw new CliError(`Unknown authoring command: ${command}`, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'veriqo verify --help' for usage.",
    usage: getUsage("verify"),
  });
}
