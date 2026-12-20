import { readFileSync } from "node:fs";

const packageJsonUrl = new URL("../package.json", import.meta.url);
const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8"));

export const helpText = `Usage: agent-qa [options]

Options:
  -h, --help       Show this help message
  -v, --version    Show the installed version
`;

export function run(args, io = process) {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(helpText);
    return 0;
  }

  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }

  io.stderr.write(`Unknown option: ${args[0]}\nRun 'agent-qa --help' to see available options.\n`);
  return 1;
}
