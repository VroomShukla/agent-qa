#!/usr/bin/env node

import { run } from "../src/cli.js";

const args = process.argv.slice(2);
process.exitCode = await run(args);
if (args[0] === "init" && process.stdin.isTTY) process.stdin.destroy();
