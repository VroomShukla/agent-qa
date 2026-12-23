import { readProjectConfig, writeProjectConfig } from "../../config.js";
import { RequirementsError } from "../../requirements/errors.js";
import { getProvider, listProviders } from "../../requirements/providers/index.js";
import {
  DEFAULT_GEMINI_ENDPOINT,
  DEFAULT_GEMINI_MODEL,
  GEMINI_API_KEY_ENV,
} from "../../requirements/providers/gemini.js";
import { DEFAULT_OLLAMA_ENDPOINT } from "../../requirements/providers/ollama.js";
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

export const authoringHelpText = `Usage: agent-qa verify <command>

Verification authoring commands:
  author configure [--provider <name>] [--model <model>] [--endpoint <url>]
                     Configure the AI provider and model for verification authoring
  propose <run-id> [--include <path> ...] [--preview] [--allow-cloud]
                     Draft reviewable verification proposals for a planned run.
                     Use --include to add safe project files to the context.
                     Use --preview to show the context without calling a provider.
                     Cloud providers need --allow-cloud before context is sent.
  proposals <run-id> [--json]
                     List proposals, statuses, and history for a run
  proposal show <run-id> <proposal-id> [--json]
                     Inspect one proposal, its proposed check, and its history
  proposal accept <run-id> <proposal-id>
                     Revalidate and accept one pending proposal into plan.json
  proposal reject <run-id> <proposal-id> --reason <text>
                     Reject one pending proposal and record the reason
  coverage <run-id> [--json]
                     Report executable criteria, proposals, manual review, and coverage gaps

Authoring configure usage:
  agent-qa verify author configure [--provider <name>] [--model <model>] [--endpoint <url>]

Provider setup:
  ollama   Local Ollama server. Default endpoint: ${DEFAULT_OLLAMA_ENDPOINT}
           Example: agent-qa verify author configure --provider ollama --model qwen2.5-coder:7b

  gemini   Google Gemini API. Default model: ${DEFAULT_GEMINI_MODEL}
           Default endpoint: ${DEFAULT_GEMINI_ENDPOINT}
           API key: read from the ${GEMINI_API_KEY_ENV} environment variable.
           Never put the API key in project configuration or in a command option.

Proposals are untrusted drafts until a person accepts them. Pending, rejected, and stale
proposals never run and never affect verdicts or task completion.
`;

const AUTHOR_USAGE =
  "Usage: agent-qa verify author configure [--provider <name>] [--model <model>] [--endpoint <url>]\n";
const PROPOSE_USAGE =
  "Usage: agent-qa verify propose <run-id> [--include <path> ...] [--preview] [--allow-cloud]\n";
const PROPOSALS_USAGE = "Usage: agent-qa verify proposals <run-id> [--json]\n";
const PROPOSAL_SHOW_USAGE =
  "Usage: agent-qa verify proposal show <run-id> <proposal-id> [--json]\n";
const PROPOSAL_ACCEPT_USAGE =
  "Usage: agent-qa verify proposal accept <run-id> <proposal-id>\n";
const PROPOSAL_REJECT_USAGE =
  "Usage: agent-qa verify proposal reject <run-id> <proposal-id> --reason <text>\n";
const COVERAGE_USAGE = "Usage: agent-qa verify coverage <run-id> [--json]\n";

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
      "Agent QA is not initialized in this project. Run 'agent-qa init' first.",
      "NOT_INITIALIZED",
    );
  }
  return config;
}

function parseConfigureArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--provider" || arg === "--model" || arg === "--endpoint") {
      const value = args[index + 1];
      if (value === undefined || value === "") {
        throw new VerificationError(`Missing value for ${arg}.`, "INVALID_OPTION");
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
      if (!value) {
        throw new VerificationError(`Missing value for --${key}.`, "INVALID_OPTION");
      }
      options[key] = value;
    } else if (arg.startsWith("--")) {
      const credentialHint = /key|token|secret|password/i.test(arg)
        ? " Credentials are not stored in project configuration."
        : "";
      throw new VerificationError(
        `Unknown configure option: ${arg}.${credentialHint}`,
        "INVALID_OPTION",
      );
    } else {
      throw new VerificationError(`Unexpected argument: ${arg}.`, "INVALID_OPTION");
    }
  }
  return options;
}

async function runAuthorConfigureCommand({ args, cwd, output }) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    output.write(authoringHelpText);
    return 0;
  }
  const config = await loadProjectConfig(cwd);
  const options = parseConfigureArgs(args);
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
        : provider?.defaultEndpoint ?? "not set";
    output.write("Verification authoring configuration:\n");
    output.write(
      `Provider: ${
        provider ? `${provider.name} (${provider.id})` : providerId
      }\n`,
    );
    output.write(
      `Model: ${typeof current.model === "string" && current.model ? current.model : "not configured"}\n`,
    );
    output.write(`Endpoint: ${endpoint}\n`);
    const keyLine = apiKeyStatusLine(provider);
    if (keyLine) output.write(`${keyLine}\n`);
    output.write(
      "To change it, run 'agent-qa verify author configure --provider ollama --model <model>' or 'agent-qa verify author configure --provider gemini --model <model>'.\n",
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
      `A model is required. Use --model <model>.\n${AUTHOR_USAGE.trimEnd()}`,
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

  output.write("Verification authoring configured.\n");
  output.write(`Provider: ${provider.name} (${providerId})\n`);
  output.write(`Model: ${model}\n`);
  if (endpoint !== undefined) output.write(`Endpoint: ${endpoint}\n`);
  const keyLine = apiKeyStatusLine(provider);
  if (keyLine) output.write(`${keyLine}\n`);
  if (provider.requiresApiKey) {
    output.write(
      `Note: Approved requirements, test catalog metadata, and included project files will be sent to the ${provider.name} API when you run 'agent-qa verify propose'. The API key is not stored in project configuration.\n`,
    );
  }
  if (endpoint !== undefined) {
    const host = new URL(endpoint).hostname;
    const localHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
    if (provider.requiresApiKey) {
      const defaultHost =
        typeof provider.defaultEndpoint === "string"
          ? new URL(provider.defaultEndpoint).hostname
          : null;
      if (defaultHost && host !== defaultHost) {
        output.write(
          `Warning: this endpoint is not the ${provider.name} address. Project context will be sent to this server.\n`,
        );
      }
    } else if (!localHosts.has(host)) {
      output.write(
        "Warning: this endpoint is not a local address. Project context will be sent to this server.\n",
      );
    }
  }
  return 0;
}

function parseProposeArgs(args) {
  if (args.length === 0 || args[0].startsWith("--")) {
    return { error: PROPOSE_USAGE };
  }
  const runId = args[0];
  const includeFiles = [];
  let preview = false;
  let allowCloud = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--include") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        return { error: "Usage: --include needs a project-relative file path.\n" };
      }
      includeFiles.push(value);
      index += 1;
    } else if (arg === "--preview") {
      preview = true;
    } else if (arg === "--allow-cloud") {
      allowCloud = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else {
      return { error: PROPOSE_USAGE };
    }
  }
  return { runId, includeFiles, preview, allowCloud };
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
      ? [`  Endpoint: ${prepared.selected.settings.endpoint}`]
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

async function runProposeCommand({ args, cwd, output }) {
  const parsed = parseProposeArgs(args);
  if (parsed.help) {
    output.write(authoringHelpText);
    return 0;
  }
  if (parsed.error) {
    throw new VerificationError(parsed.error.trim(), "INVALID_ARGUMENTS");
  }
  const prepared = await prepareProposalContext({
    cwd,
    runId: parsed.runId,
    includeFiles: parsed.includeFiles,
  });
  printContextPreview(output, prepared);
  if (prepared.cloudWarning) output.write(`${prepared.cloudWarning}\n`);
  if (parsed.preview) {
    output.write(
      "Preview only. No provider request was sent and no proposal file was written.\n",
    );
    return 0;
  }
  if (prepared.cloud && !parsed.allowCloud) {
    output.write(
      `The provider was not called and no proposals were saved.\nReview the context preview, then rerun 'agent-qa verify propose ${parsed.runId}${
        parsed.includeFiles.length > 0
          ? ` ${parsed.includeFiles.map((file) => `--include ${file}`).join(" ")}`
          : ""
      } --allow-cloud' to send this context to ${prepared.selected.provider.name}.\n`,
    );
    return 1;
  }
  if (prepared.cloud && parsed.allowCloud) {
    output.write(
      `Sending project context to ${prepared.selected.provider.name} because --allow-cloud was given.\n`,
    );
  }
  const generated = await generateAndSaveProposals({
    cwd,
    runId: parsed.runId,
    prepared,
  });
  const lines = [
    `Verification proposals generated for run ${parsed.runId}.`,
    `Model proposals: ${generated.total}; pending: ${generated.added}; rejected by validator: ${generated.rejected}`,
    `Context SHA-256: ${generated.contextResult.hash}`,
    `Requirements: ${prepared.snapshot.requirements.length}; test candidates: ${(prepared.plan.testCatalog ?? []).length}`,
    `Proposals file: ${generated.path}`,
  ];
  const pending = generated.doc.proposals.filter(
    (proposal) => proposal.status === PROPOSAL_STATUS.PENDING,
  );
  if (pending.length > 0) {
    lines.push("Pending proposals:");
    for (const proposal of pending) {
      lines.push(
        `  [${proposal.id}] ${proposal.requirementId} criterion ${proposal.criterionIndex + 1} (${proposal.method}): ${describeProposalCheck(proposal, prepared.plan)}`,
      );
    }
  }
  lines.push(
    `Review proposals with 'agent-qa verify proposals ${parsed.runId}'.`,
    `Inspect one with 'agent-qa verify proposal show ${parsed.runId} <proposal-id>'.`,
    `Accept one with 'agent-qa verify proposal accept ${parsed.runId} <proposal-id>', or reject it with 'agent-qa verify proposal reject ${parsed.runId} <proposal-id> --reason "<text>"'.`,
    "Pending proposals are not in plan.json. Only accepted proposals become executable checks.",
  );
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

function parseListJsonArgs(args, usage) {
  let runId = null;
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      if (json) return { error: usage };
      json = true;
    } else if (arg.startsWith("--")) {
      return { error: usage };
    } else if (runId === null) {
      runId = arg;
    } else {
      return { error: usage };
    }
  }
  if (!runId) return { error: usage };
  return { runId, json };
}

function formatProposalHistoryEntry(entry) {
  const target = entry.proposalId ?? "batch";
  const reason = entry.reason ? ` - ${entry.reason}` : "";
  return `${entry.at ?? "unknown"} ${entry.action ?? "event"} (${entry.by ?? "unknown"}) ${target}${reason}`;
}

async function runProposalsCommand({ args, cwd, output }) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    output.write(authoringHelpText);
    return 0;
  }
  const parsed = parseListJsonArgs(args, PROPOSALS_USAGE);
  if (parsed.error) throw new VerificationError(parsed.error.trim(), "INVALID_ARGUMENTS");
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
    output.write(`${JSON.stringify(doc, null, 2)}\n`);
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
      `No proposals have been generated for this run. Run 'agent-qa verify propose ${parsed.runId}'.`,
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

function parseShowArgs(args, usage) {
  if (args.length < 2) return { error: usage };
  const [runId, proposalId, ...options] = args;
  let json = false;
  for (const option of options) {
    if (option === "--json") {
      if (json) return { error: usage };
      json = true;
    } else {
      return { error: usage };
    }
  }
  if (runId.startsWith("--") || proposalId.startsWith("--")) return { error: usage };
  return { runId, proposalId, json };
}

async function runProposalShowCommand({ args, cwd, output }) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    output.write(authoringHelpText);
    return 0;
  }
  const parsed = parseShowArgs(args, PROPOSAL_SHOW_USAGE);
  if (parsed.error) throw new VerificationError(parsed.error.trim(), "INVALID_ARGUMENTS");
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
        {
          runId: parsed.runId,
          proposal,
          context: doc.context,
          history,
        },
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
  if (args.length < 2 || args.length > 2 || args.some((arg) => arg.startsWith("--"))) {
    throw new VerificationError(PROPOSAL_ACCEPT_USAGE.trim(), "INVALID_ARGUMENTS");
  }
  const [runId, proposalId] = args;
  const result = await acceptProposal({ cwd, runId, proposalId });
  const lines = [
    `Accepted proposal ${proposalId} as check ${result.checkId}.`,
    `Requirement: ${result.proposal.requirementId} criterion ${result.proposal.criterionIndex + 1}`,
    `Method: ${result.proposal.method}`,
    `Plan: ${runPlanPath(cwd, runId)}`,
    `Run 'agent-qa verify run ${runId}' to execute the plan.`,
    "Each accepted check still needs fresh permission and fresh evidence. Approval and evidence are never reused.",
  ];
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

function parseRejectArgs(args) {
  if (args.length < 3) return { error: PROPOSAL_REJECT_USAGE };
  const [runId, proposalId, ...options] = args;
  if (runId.startsWith("--") || proposalId.startsWith("--")) {
    return { error: PROPOSAL_REJECT_USAGE };
  }
  let reason = null;
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === "--reason") {
      const value = options[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: "Usage: --reason needs a non-empty text value.\n" };
      }
      reason = value;
      index += 1;
    } else if (option.startsWith("--reason=")) {
      reason = option.slice("--reason=".length);
    } else {
      return { error: PROPOSAL_REJECT_USAGE };
    }
  }
  if (!reason || !reason.trim()) {
    return { error: "Usage: --reason needs a non-empty text value.\n" };
  }
  return { runId, proposalId, reason };
}

async function runProposalRejectCommand({ args, cwd, output }) {
  const parsed = parseRejectArgs(args);
  if (parsed.error) throw new VerificationError(parsed.error.trim(), "INVALID_ARGUMENTS");
  const result = await rejectProposal({
    cwd,
    runId: parsed.runId,
    proposalId: parsed.proposalId,
    reason: parsed.reason,
  });
  const lines = [
    `Rejected proposal ${parsed.proposalId}.`,
    `Reason: ${result.proposal.rejectionReason}`,
    "The plan was not changed. Rejected proposals stay outside plan.json.",
  ];
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runCoverageCommand({ args, cwd, output }) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    output.write(authoringHelpText);
    return 0;
  }
  const parsed = parseListJsonArgs(args, COVERAGE_USAGE);
  if (parsed.error) throw new VerificationError(parsed.error.trim(), "INVALID_ARGUMENTS");
  const coverage = await loadRunCoverage({
    cwd,
    runId: parsed.runId,
    persist: true,
  });
  if (parsed.json) {
    output.write(`${JSON.stringify(coverage, null, 2)}\n`);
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
  try {
    if (command === "author") {
      if (args.length === 0) {
        errors.write(`${AUTHOR_USAGE}Run 'agent-qa verify --help' to see all authoring commands.\n`);
        return 1;
      }
      if (args[0] === "--help" || args[0] === "-h") {
        output.write(authoringHelpText);
        return 0;
      }
      if (args[0] !== "configure") {
        errors.write(
          `Unknown author command or option: ${args.join(" ")}\nRun 'agent-qa verify author configure --help' for usage.\n`,
        );
        return 1;
      }
      return await runAuthorConfigureCommand({ args: args.slice(1), cwd, output });
    }
    if (command === "propose") {
      return await runProposeCommand({ args, cwd, output });
    }
    if (command === "proposals") {
      return await runProposalsCommand({ args, cwd, output });
    }
    if (command === "proposal") {
      const [subcommand, ...rest] = args;
      if (subcommand === "--help" || subcommand === "-h") {
        output.write(authoringHelpText);
        return 0;
      }
      if (subcommand === "show") return await runProposalShowCommand({ args: rest, cwd, output });
      if (subcommand === "accept") {
        return await runProposalAcceptCommand({ args: rest, cwd, output });
      }
      if (subcommand === "reject") {
        return await runProposalRejectCommand({ args: rest, cwd, output });
      }
      errors.write(
        `Unknown proposal command or option: ${args.join(" ")}\nUsage: agent-qa verify proposal <show|accept|reject> ...\n`,
      );
      return 1;
    }
    if (command === "coverage") {
      return await runCoverageCommand({ args, cwd, output });
    }
    errors.write(`Unknown authoring command: ${command}\n`);
    return 1;
  } catch (error) {
    if (error instanceof VerificationError || error instanceof RequirementsError) {
      errors.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
