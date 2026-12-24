import fs from "node:fs";

const line =
  `Node ${process.version} | process.platform=${process.platform} | ` +
  `process.arch=${process.arch} | runner=${process.env.RUNNER_OS || "unknown"} ` +
  `(${process.env.RUNNER_ARCH || "unknown"})`;

console.log(line);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
}
