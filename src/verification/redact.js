const STD_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
];

const KEY_VALUE_PATTERN =
  /((?:["']?[\w.-]*(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|private[_-]?key|authorization)[\w.-]*["']?)\s*[:=]\s*)(["'`]?)([^"'`\s,;}\]]+)\2/gi;

export function redactSecrets(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  let result = text;
  for (const [pattern, replacement] of STD_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  result = result.replace(KEY_VALUE_PATTERN, (_match, prefix, quote) => {
    return `${prefix}${quote}[REDACTED]${quote}`;
  });
  return result;
}

export function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactSecrets(value);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, seen));
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = redactDeep(entry, seen);
  }
  return result;
}
