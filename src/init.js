import { access, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { findIntegration } from "./integrations/index.js";
import {
  ensureSafeDirectory,
  isStorageSafetyError,
  readStorageFile,
  writeFileExclusive,
} from "./storage/safe-storage.js";

export const projectDirectories = Object.freeze([
  "tasks",
  "requirements",
  "verification-runs",
  "evidence",
  "reports",
]);
const directories = projectDirectories;

export const agentQaIgnoreText = `# Veriqo local state can contain private prompts, requirements, and evidence.
# Keep this file under version control and leave all other local state untracked.
*
!.gitignore
`;

export async function ensureAgentQaIgnore(cwd) {
  const root = resolve(cwd);
  const agentQaDir = join(root, ".agent-qa");
  await ensureSafeDirectory(root, agentQaDir);
  try {
    await writeFileExclusive(root, join(agentQaDir, ".gitignore"), agentQaIgnoreText);
    return true;
  } catch (error) {
    if (
      error.code === "EEXIST" ||
      error.code === "EISDIR" ||
      error.code === "STORAGE_UNSAFE_TARGET"
    ) {
      return false;
    }
    throw error;
  }
}

export async function ensureProjectDirectories(cwd) {
  const root = resolve(cwd);
  const agentQaDir = join(root, ".agent-qa");
  await ensureSafeDirectory(root, agentQaDir);
  for (const directory of directories) {
    await ensureSafeDirectory(root, join(agentQaDir, directory));
  }
  await ensureAgentQaIgnore(root);
  return agentQaDir;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function readJson(path) {
  if (!(await exists(path))) return null;

  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    const readError = new Error(`Could not read ${path}: The file is not valid JSON.`);
    readError.code = "CONFIG_READ_FAILED";
    throw readError;
  }
}

async function readStorageJson(cwd, path) {
  let text;
  try {
    text = await readStorageFile(resolve(cwd), path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, value: null };
    const readError = new Error(
      isStorageSafetyError(error)
        ? `Could not read .agent-qa/config.json safely. ${error.message}`
        : `Could not read ${path}: The file is not valid JSON.`,
    );
    readError.code = "CONFIG_READ_FAILED";
    throw readError;
  }
  try {
    return { exists: true, value: JSON.parse(text) };
  } catch {
    const readError = new Error(`Could not read ${path}: The file is not valid JSON.`);
    readError.code = "CONFIG_READ_FAILED";
    throw readError;
  }
}

function projectNameFromToml(text, section) {
  const sectionPattern = new RegExp(`\\[${section}\\]([\\s\\S]*?)(?=\\n\\[|$)`);
  const contents = text.match(sectionPattern)?.[1] ?? "";
  return contents.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1];
}

export function serverCommandsFromScripts(scripts, packageManager) {
  const commandByManager = {
    npm: (script) => `npm run ${script}`,
    pnpm: (script) => `pnpm run ${script}`,
    yarn: (script) => `yarn ${script}`,
    bun: (script) => `bun run ${script}`,
  };
  const manager = commandByManager[packageManager] ? packageManager : "npm";
  const serverNames = Object.keys(scripts).filter((name) =>
    /^(?:dev|develop|serve|server|start|preview)(?::|$)/i.test(name),
  );
  const priority = (name) => {
    if (/^dev(?::|$)/i.test(name)) return 0;
    if (/^develop(?::|$)/i.test(name)) return 1;
    if (/^(?:serve|server)(?::|$)/i.test(name)) return 2;
    if (/^start(?::|$)/i.test(name)) return 3;
    return 4;
  };

  return serverNames
    .sort((left, right) => priority(left) - priority(right))
    .map((script) => commandByManager[manager](script));
}

export async function detectProject(cwd) {
  const packageJson = await readJson(join(cwd, "package.json"));
  const manifests = [];
  const languageByFile = new Map([
    ["package.json", "JavaScript"],
    ["pyproject.toml", "Python"],
    ["requirements.txt", "Python"],
    ["Cargo.toml", "Rust"],
    ["go.mod", "Go"],
    ["composer.json", "PHP"],
    ["Gemfile", "Ruby"],
  ]);

  for (const file of languageByFile.keys()) {
    if (await exists(join(cwd, file))) manifests.push(file);
  }

  let name = packageJson?.name;
  if (!name && (await exists(join(cwd, "pyproject.toml")))) {
    name = projectNameFromToml(await readFile(join(cwd, "pyproject.toml"), "utf8"), "project");
  }
  if (!name && (await exists(join(cwd, "Cargo.toml")))) {
    name = projectNameFromToml(await readFile(join(cwd, "Cargo.toml"), "utf8"), "package");
  }
  if (!name && (await exists(join(cwd, "go.mod")))) {
    const module = (await readFile(join(cwd, "go.mod"), "utf8")).match(/^module\s+([^\s]+)/m)?.[1];
    name = module?.split("/").at(-1);
  }

  let packageManager = packageJson?.packageManager?.split("@")[0];
  if (!packageManager) {
    for (const [lockfile, manager] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]]) {
      if (await exists(join(cwd, lockfile))) {
        packageManager = manager;
        break;
      }
    }
  }
  if (!packageManager && packageJson) packageManager = "npm";

  const scripts = packageJson?.scripts ?? {};
  const languages = [...new Set(manifests.map((file) => languageByFile.get(file)))];

  return {
    name: name || basename(resolve(cwd)),
    setup: {
      languages,
      manifests,
      packageManager: packageManager ?? null,
      scripts,
    },
    serverCommands: serverCommandsFromScripts(scripts, packageManager),
  };
}

async function detectCodingAgents(cwd) {
  const markers = [
    ["Claude Code", [".claude", "CLAUDE.md"]],
    ["OpenAI Codex", [".codex"]],
    ["Cursor", [".cursor", ".cursorrules"]],
    ["Gemini CLI", [".gemini", "GEMINI.md"]],
    ["Google Antigravity", [".agents"]],
    ["GitHub Copilot", [".github/copilot-instructions.md"]],
    ["Windsurf", [".windsurfrules", ".windsurf"]],
  ];
  const detected = [];

  for (const [agent, files] of markers) {
    for (const file of files) {
      if (await exists(join(cwd, file))) {
        detected.push(agent);
        break;
      }
    }
  }
  return detected;
}

async function ask(readline, question, defaultValue = "") {
  const answer = (await readline.question(question)).trim();
  return answer || defaultValue;
}

export async function selectOption({ input, output, title, description, options, defaultIndex = 0, prompt, keepRawMode = false }) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    output.write(`${title}\n`);
    if (description) output.write(`${description}\n`);
    options.forEach((option, index) => output.write(`  ${index + 1}. ${option.label}\n`));
    const answer = await prompt(`Choose an option by number [${defaultIndex + 1}]: `);
    const index = Number.parseInt(answer, 10) - 1;
    return options[index] ?? options[defaultIndex];
  }

  const lines = [title, ...(description ? [description] : []), ...options.map((option) => option.label)];
  let selectedIndex = defaultIndex;
  let wasRaw;
  const draw = (first = false) => {
    if (!first) output.write(`\u001b[${lines.length}A\r\u001b[J`);
    output.write(`${title}\n`);
    if (description) output.write(`${description}\n`);
    options.forEach((option, index) => {
      output.write(`${index === selectedIndex ? ">" : " "} ${option.label}\n`);
    });
  };

  return new Promise((resolveSelection, rejectSelection) => {
    const finish = (error, option) => {
      input.off("keypress", onKeypress);
      if (!keepRawMode) {
        input.setRawMode(false);
        input.pause?.();
      }
      output.write("\u001b[?25h\n");
      if (error) rejectSelection(error);
      else resolveSelection(option);
    };
    const onKeypress = (_character, key = {}) => {
      if (key.ctrl && key.name === "c") {
        finish(new Error("Setup cancelled."));
      } else if (key.name === "up") {
        selectedIndex = (selectedIndex + options.length - 1) % options.length;
        draw();
      } else if (key.name === "down") {
        selectedIndex = (selectedIndex + 1) % options.length;
        draw();
      } else if (key.name === "return" || key.name === "enter") {
        finish(null, options[selectedIndex]);
      }
    };

    try {
      wasRaw = input.isRaw;
      emitKeypressEvents(input);
      if (!wasRaw) input.setRawMode(true);
      input.resume();
      output.write("\u001b[?25l");
      draw(true);
      input.on("keypress", onKeypress);
    } catch (error) {
      finish(error);
    }
  });
}

export async function initializeProject({ cwd = process.cwd(), input = process.stdin, output = process.stdout }) {
  cwd = resolve(cwd);
  const agentQaDir = join(cwd, ".agent-qa");
  const configPath = join(agentQaDir, "config.json");

  const existing = await readStorageJson(cwd, configPath);
  if (existing.exists) {
    const existingConfig = existing.value;
    if (!existingConfig || typeof existingConfig !== "object") {
      throw new Error(`${configPath} does not contain a valid configuration object. It was left unchanged.`);
    }
    for (const directory of directories) {
      await ensureSafeDirectory(cwd, join(agentQaDir, directory));
    }
    await ensureAgentQaIgnore(cwd);
    output.write(`Veriqo is already initialized for ${existingConfig.project?.name ?? "this project"}. Existing configuration was left unchanged.\n`);
    return existingConfig;
  }

  const project = await detectProject(cwd);
  const agents = await detectCodingAgents(cwd);
  let readline;
  let nonInteractiveAnswers;
  const prompt = async (question, defaultValue = "") => {
    if (!input.isTTY) {
      if (!nonInteractiveAnswers) {
        const chunks = [];
        for await (const chunk of input) chunks.push(chunk.toString());
        nonInteractiveAnswers = chunks.join("").split(/\r?\n/);
      }
      output.write(question);
      return nonInteractiveAnswers.shift()?.trim() || defaultValue;
    }

    readline ??= createInterface({ input, output });
    return ask(readline, question, defaultValue);
  };
  const agentOptions = ["Claude Code", "OpenAI Codex", "Cursor", "Gemini CLI", "Google Antigravity", "Other"]
    .map((name) => ({ label: name, name, kind: name === "Other" ? "other" : "agent" }));
  const detectedAgent = agentOptions.find((option) => agents.includes(option.name))?.name;
  const customDetectedAgent = agents.find((agent) => !agentOptions.some((option) => option.name === agent));
  const defaultAgentIndex = Math.max(0, agentOptions.findIndex((option) => option.name === (detectedAgent ?? "Other")));
  const agentChoice = await selectOption({
    input,
    output,
    title: "Which coding agent do you use in this project?",
    options: agentOptions,
    defaultIndex: defaultAgentIndex,
    prompt,
    keepRawMode: true,
  });

  const serverOptions = project.serverCommands.map((command) => ({ label: command, command, kind: "detected" }));
  serverOptions.push({ label: "Other", kind: "other" }, { label: "Not sure / Skip", kind: "skip" });
  const defaultServerIndex = project.serverCommands.length ? 0 : serverOptions.length - 1;
  const serverChoice = await selectOption({
    input,
    output,
    title: "How can Veriqo start your app for a check?",
    description: "This runs your app locally so Veriqo can check it during task verification.",
    options: serverOptions,
    defaultIndex: defaultServerIndex,
    prompt,
  });
  const agentName = agentChoice.kind === "other"
    ? await prompt(`Enter your coding agent name [${customDetectedAgent ?? "Other"}]: `, customDetectedAgent ?? "Other")
    : agentChoice.name;
  const matchedIntegration = findIntegration(agentName);
  const codingAgent = {
    name: agentName,
    ...(matchedIntegration ? { id: matchedIntegration.id } : {}),
    source: agents.includes(agentName) ? "detected" : "user",
  };
  const serverCommand = serverChoice.kind === "other"
    ? await prompt("Enter the development server command: ")
    : serverChoice.kind === "detected" ? serverChoice.command : null;
  const serverCommandSource = serverChoice.kind === "detected" ? "detected" : serverCommand ? "user" : "not provided";
  readline?.close();
  input.pause?.();

  const config = {
    schemaVersion: 1,
    project: {
      name: project.name,
      root: cwd,
      setup: project.setup,
    },
    codingAgent,
    developmentServer: {
      command: serverCommand || null,
      source: serverCommandSource,
    },
  };

  await ensureSafeDirectory(cwd, agentQaDir);
  for (const directory of directories) {
    await ensureSafeDirectory(cwd, join(agentQaDir, directory));
  }
  await ensureAgentQaIgnore(cwd);

  try {
    await writeFileExclusive(cwd, configPath, `${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    if (error.code === "EEXIST") {
      output.write("Veriqo was initialized in this project while setup was running. Existing configuration was left unchanged.\n");
      return (await readStorageJson(cwd, configPath)).value;
    }
    throw error;
  }

  output.write(`Initialized Veriqo for ${project.name} in ${agentQaDir}\n`);
  return config;
}
