import { join, resolve } from "node:path";
import {
  isStorageSafetyError,
  readStorageFile,
  writeFileAtomic,
} from "./storage/safe-storage.js";

export const configRelativePath = join(".agent-qa", "config.json");

export async function readProjectConfig(cwd = process.cwd()) {
  const path = join(cwd, configRelativePath);
  let text;

  try {
    text = await readStorageFile(resolve(cwd), path, { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (isStorageSafetyError(error)) {
      throw new Error(`Could not read .agent-qa/config.json safely. ${error.message}`);
    }
    throw error;
  }

  try {
    const config = JSON.parse(text);
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("does not contain a valid configuration object");
    }
    return config;
  } catch {
    throw new Error("Could not read .agent-qa/config.json. The file is not valid JSON.");
  }
}

export async function writeProjectConfig(cwd = process.cwd(), config) {
  const path = join(cwd, configRelativePath);
  await writeFileAtomic(resolve(cwd), path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

export function isPromptCaptureEnabled(config) {
  return config?.promptCapture?.enabled === true;
}
