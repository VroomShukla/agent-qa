import { isHelpArg, parseCommandArgs, positionalRange } from "../cli/args.js";
import { COMMAND_ARGUMENT_SPECS } from "../cli/command-options.js";
import { CliError, writeJson } from "../cli/errors.js";
import {
  getHelpText,
  getUsage,
  taskAddHelpText,
  taskDisableHelpText,
  taskEnableHelpText,
  taskListHelpText,
  taskShowHelpText,
  taskStatusHelpText,
  tasksHelpText,
} from "../cli/help.js";
import { isPromptCaptureEnabled, readProjectConfig, writeProjectConfig } from "../config.js";
import { findIntegration } from "../integrations/index.js";
import { ensureSafeDirectory, isStorageSafetyError } from "../storage/safe-storage.js";
import {
  associateExistingEvents,
  listTasks,
  readTask,
  recordPrompt,
  tasksDirectory,
} from "./store.js";

export { tasksHelpText };

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function preview(text, maxLength = 80) {
  const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, maxLength - 3)}...`;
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

function parseSimpleArgs(args, key) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS[key];
  return parseCommandArgs(args, optionSpec, { usage: getUsage(key), ...parseOptions });
}

async function runEnableCommand({ args, cwd, output }) {
  const parsed = parseSimpleArgs(args, "tasks enable");
  if (parsed.help) {
    output.write(taskEnableHelpText);
    return 0;
  }
  const config = await loadConfig(cwd);
  const current = isPlainObject(config.promptCapture) ? config.promptCapture : {};
  config.promptCapture = { ...current, enabled: true };
  await writeProjectConfig(cwd, config);
  await ensureSafeDirectory(cwd, tasksDirectory(cwd));
  if (parsed.options.json) {
    writeJson(output, {
      ok: true,
      promptCaptureEnabled: true,
      tasksFolder: tasksDirectory(cwd),
    });
    return 0;
  }
  output.write("Prompt capture enabled.\n");
  output.write("Prompts are stored only in .agent-qa/tasks/ on this machine.\n");
  return 0;
}

async function runDisableCommand({ args, cwd, output }) {
  const parsed = parseSimpleArgs(args, "tasks disable");
  if (parsed.help) {
    output.write(taskDisableHelpText);
    return 0;
  }
  const config = await loadConfig(cwd);
  const current = isPlainObject(config.promptCapture) ? config.promptCapture : {};
  config.promptCapture = { ...current, enabled: false };
  await writeProjectConfig(cwd, config);
  if (parsed.options.json) {
    writeJson(output, {
      ok: true,
      promptCaptureEnabled: false,
      tasksFolder: tasksDirectory(cwd),
      tasksKept: true,
    });
    return 0;
  }
  output.write("Prompt capture disabled.\n");
  output.write("Existing tasks were kept in .agent-qa/tasks/.\n");
  return 0;
}

async function runStatusCommand({ args, cwd, output }) {
  const parsed = parseSimpleArgs(args, "tasks status");
  if (parsed.help) {
    output.write(taskStatusHelpText);
    return 0;
  }
  const config = await loadConfig(cwd);
  const enabled = isPromptCaptureEnabled(config);
  const tasks = await listTasks(cwd);
  if (parsed.options.json) {
    writeJson(output, {
      promptCaptureEnabled: enabled,
      tasksCount: tasks.length,
      tasksFolder: tasksDirectory(cwd),
    });
    return 0;
  }
  const lines = [
    `Prompt capture: ${enabled ? "enabled" : "disabled"}`,
    `Tasks: ${tasks.length}`,
    `Tasks folder: ${tasksDirectory(cwd)}`,
  ];
  if (!enabled) lines.push("Run 'veriqo tasks enable' to capture prompts.");
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runListCommand({ args, cwd, output }) {
  const parsed = parseSimpleArgs(args, "tasks list");
  if (parsed.help) {
    output.write(taskListHelpText);
    return 0;
  }
  const config = await loadConfig(cwd);
  try {
    await associateExistingEvents(cwd);
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    // Listing still works if old event files cannot be updated.
  }
  const tasks = await listTasks(cwd);
  const enabled = isPromptCaptureEnabled(config);
  if (parsed.options.json) {
    writeJson(output, { promptCaptureEnabled: enabled, tasks });
    return 0;
  }
  if (tasks.length === 0) {
    output.write("No captured tasks.\n");
    if (!enabled) {
      output.write("Prompt capture is disabled. Run 'veriqo tasks enable' to capture prompts.\n");
    }
    return 0;
  }

  output.write(`Captured tasks (${tasks.length}):\n`);
  for (const task of tasks) {
    const followUps = Array.isArray(task.followUps) ? task.followUps.length : 0;
    output.write(`${task.id}\n`);
    output.write(`  Agent: ${task.agentName ?? task.agent} (${task.agent})\n`);
    output.write(`  Status: ${task.status}\n`);
    output.write(`  Created: ${task.createdAt}\n`);
    output.write(`  Updated: ${task.updatedAt}\n`);
    output.write(`  Preview: ${preview(task.originalPrompt?.text)}\n`);
    output.write(`  Follow-ups: ${followUps}\n`);
  }
  if (!enabled) {
    output.write("Prompt capture is disabled. Run 'veriqo tasks enable' to capture new prompts.\n");
  }
  return 0;
}

async function runShowCommand({ args, cwd, output }) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS["tasks show"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("tasks show"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(taskShowHelpText);
    return 0;
  }
  await loadConfig(cwd);
  try {
    await associateExistingEvents(cwd);
  } catch (error) {
    if (isStorageSafetyError(error)) throw error;
    // Showing a task still works if old event files cannot be updated.
  }
  const taskId = parsed.positionals[0];
  const task = await readTask(cwd, taskId);
  if (!task) {
    throw new CliError(`Task not found: ${taskId}`, {
      code: "TASK_NOT_FOUND",
      usage: getUsage("tasks show"),
    });
  }
  if (parsed.options.json) {
    writeJson(output, { task });
    return 0;
  }

  const events = Array.isArray(task.events) ? task.events : [];
  const lines = [
    `Task: ${task.id}`,
    `Agent: ${task.agentName ?? task.agent} (${task.agent})`,
    `Project: ${task.project?.name ?? "unknown"}`,
    `Directory: ${task.project?.directory ?? "unknown"}`,
    `Session: ${task.sessionId ?? "none"}`,
    `Status: ${task.status}`,
    `Source: ${task.source ?? "automatic"}`,
    `Created: ${task.createdAt}`,
    `Updated: ${task.updatedAt}`,
    `Associated events: ${events.length}${events.length ? ` (${events.map((event) => event.type).join(", ")})` : ""}`,
  ];

  const original = task.originalPrompt ?? {};
  const originalMeta = [
    original.timestamp,
    original.promptId ? `prompt ID: ${original.promptId}` : null,
    original.turnId ? `turn ID: ${original.turnId}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  lines.push(
    "",
    `Original prompt${originalMeta ? ` (${originalMeta})` : ""}:`,
    String(original.text ?? ""),
  );

  const followUps = Array.isArray(task.followUps) ? task.followUps : [];
  if (followUps.length === 0) {
    lines.push("", "Follow-up instructions: none");
  } else {
    lines.push("", `Follow-up instructions (${followUps.length}):`);
    followUps.forEach((item, index) => {
      const meta = [
        item.timestamp,
        item.promptId ? `prompt ID: ${item.promptId}` : null,
        item.turnId ? `turn ID: ${item.turnId}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`${index + 1}.${meta ? ` ${meta}` : ""}`, String(item.text ?? ""));
    });
  }

  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function readStdinText(input) {
  if (!input || typeof input[Symbol.asyncIterator] !== "function") return "";
  let text = "";
  for await (const chunk of input) text += chunk.toString();
  return text;
}

async function runAddCommand({ args, cwd, output, input }) {
  const { options: optionSpec, ...parseOptions } = COMMAND_ARGUMENT_SPECS["tasks add"];
  const parsed = parseCommandArgs(args, optionSpec, {
    usage: getUsage("tasks add"),
    ...parseOptions,
  });
  if (parsed.help) {
    output.write(taskAddHelpText);
    return 0;
  }
  const sessionId = parsed.options.session ?? null;
  const agentArg = parsed.options.agent ?? null;
  let prompt = parsed.positionals.join(" ");
  if (!prompt.trim()) {
    if (input?.isTTY) {
      throw new CliError("A prompt is required.", {
        code: "INVALID_ARGUMENTS",
        hint: "Pass prompt text as an argument or pipe it on standard input.",
        usage: getUsage("tasks add"),
      });
    }
    prompt = (await readStdinText(input)).replace(/\r?\n$/, "");
  }
  if (!prompt.trim()) {
    throw new CliError("A prompt is required.", {
      code: "INVALID_ARGUMENTS",
      hint: "Pass prompt text as an argument or pipe it on standard input.",
      usage: getUsage("tasks add"),
    });
  }

  const config = await loadConfig(cwd);
  const configuredId =
    typeof config.codingAgent?.id === "string" && config.codingAgent.id.trim()
      ? config.codingAgent.id
      : null;
  const configuredName =
    typeof config.codingAgent?.name === "string" && config.codingAgent.name.trim()
      ? config.codingAgent.name
      : null;
  const selectedName = agentArg || configuredId || configuredName || "manual";
  const integration = findIntegration(selectedName);
  const agent = integration?.id ?? selectedName;
  const agentName = integration?.name ?? selectedName;

  const result = await recordPrompt(cwd, {
    agent,
    agentName,
    sessionId,
    prompt,
    config,
    source: "manual",
  });
  if (parsed.options.json) {
    writeJson(output, {
      added: !result.duplicate,
      duplicate: result.duplicate === true,
      original: result.original === true,
      task: result.task,
    });
    return 0;
  }
  if (result.duplicate) {
    output.write(`Prompt was already saved in task ${result.task.id}.\n`);
    return 0;
  }
  output.write(
    `Saved prompt in task ${result.task.id} (${result.original ? "original request" : "follow-up instruction"}).\n`,
  );
  return 0;
}

export async function runTasksCommand({ args = [], cwd = process.cwd(), output, input }) {
  if (args.length === 0 || (args.length === 1 && isHelpArg(args[0]))) {
    output.write(tasksHelpText);
    return 0;
  }
  if (isHelpArg(args[0])) {
    throw new CliError(`Unexpected argument: ${args[1]}`, {
      code: "INVALID_ARGUMENTS",
      usage: getUsage("tasks"),
    });
  }
  const [command, ...rest] = args;
  if (command === "enable") return runEnableCommand({ args: rest, cwd, output });
  if (command === "disable") return runDisableCommand({ args: rest, cwd, output });
  if (command === "status") return runStatusCommand({ args: rest, cwd, output });
  if (command === "list") return runListCommand({ args: rest, cwd, output });
  if (command === "show") return runShowCommand({ args: rest, cwd, output });
  if (command === "add") return runAddCommand({ args: rest, cwd, output, input });

  throw new CliError(`Unknown tasks command or option: ${args.join(" ")}`, {
    code: "UNKNOWN_COMMAND",
    hint: "Run 'veriqo tasks --help' to see task commands.",
    usage: getUsage("tasks"),
  });
}
