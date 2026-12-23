import { redactSecrets } from "../redact.js";

export const BROWSER_ENGINE = "playwright";
export const BROWSER_NAME = "chromium";
export const BROWSER_SERVER_MODE = "existing";
export const BROWSER_SERVER_MODE_MANAGED = "managed";
export const BROWSER_SERVER_MODES = Object.freeze([
  BROWSER_SERVER_MODE,
  BROWSER_SERVER_MODE_MANAGED,
]);
export const DEFAULT_SERVER_READINESS_TIMEOUT_MS = 30000;
export const MIN_SERVER_READINESS_TIMEOUT_MS = 1000;
export const MAX_SERVER_READINESS_TIMEOUT_MS = 120000;
export const DEFAULT_BROWSER_TIMEOUT_MS = 30000;
export const MIN_BROWSER_TIMEOUT_MS = 1000;
export const MAX_BROWSER_TIMEOUT_MS = 120000;
export const MAX_BROWSER_TOTAL_MS = 180000;
export const MAX_BROWSER_STEPS = 30;
export const MAX_RECIPE_BYTES = 64 * 1024;
export const MAX_PAGE_TEXT_CHARS = 4000;
export const MAX_EVIDENCE_TEXT_CHARS = 1000;
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
export const MAX_ERROR_ENTRIES = 50;
export const MAX_LOCATOR_TEXT_LENGTH = 200;
export const MAX_FILL_VALUE_LENGTH = 1000;

export const LOCAL_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

export const BROWSER_SETUP_INSTRUCTIONS = Object.freeze([
  "Install Playwright in the project where you run Agent QA:",
  "  npm install --save-dev playwright",
  "Install the Chromium browser:",
  "  npx playwright install chromium",
  "Agent QA does not install Playwright or browsers automatically.",
]);

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateLocalBaseUrl(value) {
  if (typeof value !== "string" || value.length === 0) {
    return { valid: false, error: "Base URL must be a non-empty string." };
  }
  if (value.length > 500) {
    return { valid: false, error: "Base URL must be 500 characters or shorter." };
  }
  if (value !== value.trim() || /[\s\u0000-\u001f\u007f]/.test(value)) {
    return { valid: false, error: "Base URL must not contain whitespace or control characters." };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return { valid: false, error: "Base URL must be a valid URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { valid: false, error: "Base URL must use http:// or https://." };
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value)
  ) {
    return { valid: false, error: "Base URL must not contain credentials." };
  }
  if (!LOCAL_HOSTS.includes(url.hostname)) {
    return {
      valid: false,
      error: "Base URL must use localhost, 127.0.0.1, or ::1.",
    };
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    return {
      valid: false,
      error: "Base URL must be a local origin such as http://127.0.0.1:4173 with no path, query, or hash.",
    };
  }
  return {
    valid: true,
    normalized: url.href,
    origin: url.origin,
    url: url.href,
  };
}

export function validateLocalPath(value) {
  if (typeof value !== "string" || value.length === 0) {
    return { valid: false, error: "Path must be a non-empty string." };
  }
  if (value.length > 2000) {
    return { valid: false, error: "Path must be 2000 characters or shorter." };
  }
  if (!value.startsWith("/")) {
    return { valid: false, error: "Path must start with '/' and stay on the approved local origin." };
  }
  if (value.startsWith("//")) {
    return { valid: false, error: "Path must not start with '//'." };
  }
  if (value.includes("\\")) {
    return { valid: false, error: "Path must not contain backslashes." };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return { valid: false, error: "Path must not contain whitespace or control characters." };
  }
  return { valid: true, path: value };
}

export function resolveApprovedPath(baseUrl, path) {
  const base = validateLocalBaseUrl(baseUrl);
  if (!base.valid) return { valid: false, error: base.error };
  const localPath = validateLocalPath(path);
  if (!localPath.valid) return { valid: false, error: localPath.error };
  let url;
  try {
    url = new URL(path, base.normalized);
  } catch {
    return { valid: false, error: "Path could not be resolved against the base URL." };
  }
  if (
    url.origin !== base.origin ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return { valid: false, error: "Path must stay on the approved local origin." };
  }
  return {
    valid: true,
    url: url.href,
    path: `${url.pathname}${url.search}${url.hash}`,
  };
}

export function normalizeObservedUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    const url = new URL(rawUrl);
    return {
      url: url.href,
      origin: url.origin,
      path: `${url.pathname}${url.search}${url.hash}`,
      hasCredentials: url.username !== "" || url.password !== "",
    };
  } catch {
    return null;
  }
}

export function classifyRequestUrl(rawUrl, origin, { isNavigation = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: "invalid-url" };
  }
  if (url.username !== "" || url.password !== "") {
    return { allowed: false, reason: "credentials-in-url" };
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    if (url.origin !== origin) {
      return { allowed: false, reason: "external-origin" };
    }
    return { allowed: true, reason: "approved-origin" };
  }
  if (!isNavigation && (url.protocol === "data:" || url.protocol === "blob:")) {
    return { allowed: true, reason: "inline-local-resource" };
  }
  if (url.protocol === "file:") {
    return { allowed: false, reason: "file-url" };
  }
  return {
    allowed: false,
    reason: isNavigation ? "disallowed-navigation-scheme" : "disallowed-scheme",
  };
}

export function sanitizeText(value, secrets = []) {
  if (typeof value !== "string" || value.length === 0) return "";
  let result = value;
  const source =
    secrets instanceof Set ? [...secrets] : Array.isArray(secrets) ? secrets : [secrets];
  const ordered = [
    ...new Set(
      source.filter((secret) => typeof secret === "string" && secret.length > 0),
    ),
  ].sort((left, right) => right.length - left.length);
  for (const secret of ordered) {
    result = result.split(secret).join("[REDACTED]");
  }
  return redactSecrets(result);
}

export function truncateText(value, maxLength = MAX_EVIDENCE_TEXT_CHARS) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (text.length <= maxLength) return { text, truncated: false };
  return { text: text.slice(0, maxLength), truncated: true };
}

export function sanitizeTruncatedText(value, secrets = [], maxLength = MAX_EVIDENCE_TEXT_CHARS) {
  const sanitized = sanitizeText(value, secrets);
  const truncated = truncateText(sanitized, maxLength);
  return { text: truncated.text, truncated: truncated.truncated };
}

export function sanitizeUrlForEvidence(rawUrl, secrets = []) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return "";
  try {
    const url = new URL(rawUrl);
    if (url.username !== "" || url.password !== "") {
      url.username = "";
      url.password = "";
    }
    return sanitizeText(url.href, secrets);
  } catch {
    return sanitizeText(rawUrl, secrets);
  }
}
