import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const configRelativePath = join(".agent-qa", "config.json");

export async function readProjectConfig(cwd = process.cwd()) {
  const path = join(cwd, configRelativePath);
  let text;

  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }

  try {
    const config = JSON.parse(text);
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("does not contain a valid configuration object");
    }
    return config;
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error.message}`);
  }
}
