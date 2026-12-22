import { RequirementsError } from "../errors.js";
import geminiProvider from "./gemini.js";
import ollamaProvider from "./ollama.js";

const registry = new Map([
  [ollamaProvider.id, ollamaProvider],
  [geminiProvider.id, geminiProvider],
]);

export function listProviders() {
  return [...registry.values()];
}

export function getProvider(id) {
  if (typeof id !== "string") return null;
  return registry.get(id.trim().toLowerCase()) ?? null;
}

export function registerProvider(provider, { replace = false } = {}) {
  if (
    !provider ||
    typeof provider.id !== "string" ||
    !provider.id.trim() ||
    typeof provider.name !== "string" ||
    !provider.name.trim()
  ) {
    throw new RequirementsError("An AI provider needs a non-empty id and name.", "INVALID_PROVIDER");
  }
  if (typeof provider.check !== "function" || typeof provider.generate !== "function") {
    throw new RequirementsError(
      "An AI provider needs check() and generate() functions.",
      "INVALID_PROVIDER",
    );
  }
  const id = provider.id.trim().toLowerCase();
  if (registry.has(id) && !replace) {
    throw new RequirementsError(`AI provider "${id}" is already registered.`, "INVALID_PROVIDER");
  }
  const registered = { ...provider, id };
  registry.set(id, registered);
  return registered;
}
