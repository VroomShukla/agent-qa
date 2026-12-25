function redactParsedEndpoint(url) {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

export function safeEndpointDisplay(endpoint, { fallback = "not set" } = {}) {
  if (typeof endpoint !== "string" || !endpoint.trim()) return fallback;
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash) {
      return redactParsedEndpoint(url);
    }
    return endpoint;
  } catch {
    return "invalid endpoint";
  }
}

export function redactEndpointFields(value, seen = new WeakSet()) {
  if (Array.isArray(value)) {
    return value.map((item) => redactEndpointFields(item, seen));
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "endpoint" && typeof entry === "string") {
      result[key] = safeEndpointDisplay(entry);
    } else {
      result[key] = redactEndpointFields(entry, seen);
    }
  }
  return result;
}

export function validateHttpEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return {
      error: "Invalid endpoint URL. Use a complete http:// or https:// URL without credentials.",
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Endpoint URL must start with http:// or https://." };
  }
  if (url.username || url.password) {
    return {
      error:
        "Do not put credentials in the endpoint URL. Credentials are not stored in project configuration.",
    };
  }
  if (url.search || url.hash) {
    return {
      error:
        "Endpoint URL must not include a query string or fragment. Credentials are not stored in project configuration.",
    };
  }
  return { url };
}
