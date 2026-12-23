import { mkdir } from "node:fs/promises";
import { isPromptCaptureEnabled, readProjectConfig, writeProjectConfig } from "../config.js";
import { findIntegration } from "../integrations/index.js";
import {
  associateExistingEvents,
  listTasks,
  readTask,
  recordPrompt,
  tasksDirectory,
} from "./store.js";

export const tasksHelpText = `Usage: agent-qa tasks <command>

Commands:
  enable                 Enable prompt capture for this project
  disable                Disable prompt capture for this project
  status                 Show prompt capture status
  list                   List captured tasks
  show <id>              Show the original request and follow-up instructions
  add [--session id] [--agent name] [text]
                         Add a prompt manually (manual fallback)
`;

const addUsage = "Usage: agent-qa tasks add [--session <id>] [--agent <name>] <prompt>";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function preview(text, maxLength = 80) {
  const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, maxLength - 3)}...`;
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

async function runEnableCommand({ args, cwd, output }) {
  if (args.length > 0) {
    output.write("Usage: agent-qa tasks enable\n");
    return 1;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const current = isPlainObject(config.promptCapture) ? config.promptCapture : {};
  config.promptCapture = { ...current, enabled: true };
  await writeProjectConfig(cwd, config);
  await mkdir(tasksDirectory(cwd), { recursive: true });
  output.write("Prompt capture enabled.\n");
  output.write("Prompts are stored only in .agent-qa/tasks/ on this machine.\n");
  return 0;
}

async function runDisableCommand({ args, cwd, output }) {
  if (args.length > 0) {
    output.write("Usage: agent-qa tasks disable\n");
    return 1;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const current = isPlainObject(config.promptCapture) ? config.promptCapture : {};
  config.promptCapture = { ...current, enabled: false };
  await writeProjectConfig(cwd, config);
  output.write("Prompt capture disabled.\n");
  output.write("Existing tasks were kept in .agent-qa/tasks/.\n");
  return 0;
}

async function runStatusCommand({ args, cwd, output }) {
  if (args.length > 0) {
    output.write("Usage: agent-qa tasks status\n");
    return 1;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  const enabled = isPromptCaptureEnabled(config);
  const tasks = await listTasks(cwd);
  const lines = [
    `Prompt capture: ${enabled ? "enabled" : "disabled"}`,
    `Tasks: ${tasks.length}`,
    `Tasks folder: ${tasksDirectory(cwd)}`,
  ];
  if (!enabled) lines.push("Run 'agent-qa tasks enable' to capture prompts.");
  output.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runListCommand({ args, cwd, output }) {
  if (args.length > 0) {
    output.write("Usage: agent-qa tasks list\n");
    return 1;
  }
  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  try {
    await associateExistingEvents(cwd);
  } catch {
    // Listing still works if old event files cannot be updated.
  }
  const tasks = await listTasks(cwd);
  if (tasks.length === 0) {
    output.write("No captured tasks.\n");
    if (!isPromptCaptureEnabled(config)) {
      output.write("Prompt capture is disabled. Run 'agent-qa tasks enable' to capture prompts.\n");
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
  if (!isPromptCaptureEnabled(config)) {
    output.write("Prompt capture is disabled. Run 'agent-qa tasks enable' to capture new prompts.\n");
  }
  return 0;
}

async function runShowCommand({ args, cwd, output }) {
  if (args.length !== 1) {
    output.write("Usage: agent-qa tasks show <id>\n");
    return 1;
  }
  const { code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

  try {
    await associateExistingEvents(cwd);
  } catch {
    // Showing a task still works if old event files cannot be updated.
  }
  const task = await readTask(cwd, args[0]);
  if (!task) {
    output.write(`Task not found: ${args[0]}\n`);
    return 1;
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
  lines.push("", `Original prompt${originalMeta ? ` (${originalMeta})` : ""}:`, String(original.text ?? ""));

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
  const promptParts = [];
  let sessionId = null;
  let agentArg = null;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--session") {
      sessionId = args[index + 1] ?? null;
      index += 1;
      if (!sessionId) {
        output.write(`${addUsage}\n`);
        return 1;
      }
    } else if (arg.startsWith("--session=")) {
      sessionId = arg.slice("--session=".length);
      if (!sessionId) {
        output.write(`${addUsage}\n`);
        return 1;
      }
    } else if (arg === "--agent") {
      agentArg = args[index + 1] ?? null;
      index += 1;
      if (!agentArg) {
        output.write(`${addUsage}\n`);
        return 1;
      }
    } else if (arg.startsWith("--agent=")) {
      agentArg = arg.slice("--agent=".length);
      if (!agentArg) {
        output.write(`${addUsage}\n`);
        return 1;
      }
    } else if (arg === "--") {
      promptParts.push(...args.slice(index + 1));
      break;
    } else if (arg.startsWith("--")) {
      output.write(`Unknown option for tasks add: ${arg}\n${addUsage}\n`);
      return 1;
    } else {
      promptParts.push(arg);
    }
  }

  let prompt = promptParts.join(" ");
  if (!prompt.trim()) {
    if (input?.isTTY) {
      output.write(`${addUsage}\n`);
      return 1;
    }
    prompt = (await readStdinText(input)).replace(/\r?\n$/, "");
  }
  if (!prompt.trim()) {
    output.write(`${addUsage}\n`);
    return 1;
  }

  const { config, code } = await loadConfig(cwd, output);
  if (code !== 0) return code;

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
  if (result.duplicate) {
    output.write(`Prompt was already saved in task ${result.task.id}.\n`);
    return 0;
  }
  output.write(
    `Saved prompt in task ${result.task.id} (${result.original ? "original request" : "follow-up instruction"}).\n`,
  );
  return 0;
}

export async function runTasksCommand({ args = [], cwd = process.cwd(), output, input, errorOutput }) {
  const errors = errorOutput ?? output;
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    output.write(tasksHelpText);
    return 0;
  }

  const [command, ...rest] = args;
  if (command === "enable") return runEnableCommand({ args: rest, cwd, output });
  if (command === "disable") return runDisableCommand({ args: rest, cwd, output });
  if (command === "status") return runStatusCommand({ args: rest, cwd, output });
  if (command === "list") return runListCommand({ args: rest, cwd, output });
  if (command === "show") return runShowCommand({ args: rest, cwd, output });
  if (command === "add") return runAddCommand({ args: rest, cwd, output, input });

  errors.write(`Unknown tasks command or option: ${args.join(" ")}\nRun 'agent-qa --help' to see available commands.\n`);
  return 1;
}
