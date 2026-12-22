import { createRequire } from "node:module";
import { join } from "node:path";
import {
  classifyRequestUrl,
  DEFAULT_BROWSER_TIMEOUT_MS,
  MAX_ERROR_ENTRIES,
  MAX_PAGE_TEXT_CHARS,
  MAX_SCREENSHOT_BYTES,
  normalizeObservedUrl,
  resolveApprovedPath,
  truncateText,
  validateLocalBaseUrl,
} from "./policy.js";

export class BrowserRuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "BrowserRuntimeError";
    this.code = code;
    this.details = details;
  }
}

export async function loadPlaywright({ cwd } = {}) {
  const causes = [];
  if (typeof cwd === "string" && cwd.length > 0) {
    try {
      const requireFromProject = createRequire(join(cwd, "package.json"));
      return requireFromProject("playwright");
    } catch (error) {
      causes.push(error?.code ?? error?.message ?? "project-require-error");
    }
  }
  try {
    return await import("playwright");
  } catch (error) {
    causes.push(error?.code ?? error?.message ?? "import-error");
    throw new BrowserRuntimeError(
      "PLAYWRIGHT_UNAVAILABLE",
      "Playwright is not installed or could not be loaded.",
      { cause: causes.join(", ") },
    );
  }
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

function normalizeWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function isStrictModeError(error) {
  return /strict mode violation/i.test(String(error?.message ?? ""));
}

function isTimeoutError(error) {
  return (
    error?.name === "TimeoutError" ||
    /timeout \d+ms exceeded/i.test(String(error?.message ?? ""))
  );
}

function isClosedError(error) {
  return /has been closed|target closed|browser has been closed|browser has disconnected|page was closed/i.test(
    String(error?.message ?? ""),
  );
}

function mapActionError(error, fallbackCode) {
  if (error instanceof BrowserRuntimeError) return error;
  const message = String(error?.message ?? "Browser action failed.");
  if (isStrictModeError(error)) {
    return new BrowserRuntimeError(
      "AMBIGUOUS_SELECTOR",
      "The locator matched more than one element. Use a more specific semantic locator.",
    );
  }
  if (isTimeoutError(error)) {
    return new BrowserRuntimeError("ACTION_TIMEOUT", message);
  }
  if (isClosedError(error)) {
    return new BrowserRuntimeError("BROWSER_CLOSED", message);
  }
  return new BrowserRuntimeError(fallbackCode, message);
}

function mapAssertionError(error) {
  if (error instanceof BrowserRuntimeError) return error;
  const message = String(error?.message ?? "Browser assertion failed to run.");
  if (isStrictModeError(error)) {
    return new BrowserRuntimeError(
      "AMBIGUOUS_SELECTOR",
      "The locator matched more than one element. Use a more specific semantic locator.",
    );
  }
  if (isClosedError(error)) {
    return new BrowserRuntimeError("BROWSER_CLOSED", message);
  }
  return new BrowserRuntimeError("PAGE_ERROR", message);
}

async function withTimeout(promise, milliseconds, fallback) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(fallback), milliseconds);
        timer.unref?.();
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function recordLimited(list, entry, maxEntries) {
  if (list.length < maxEntries) {
    list.push(entry);
    return true;
  }
  return false;
}

export async function createPlaywrightSession({
  playwright,
  baseUrl,
  timeoutMs = DEFAULT_BROWSER_TIMEOUT_MS,
  maxPageTextChars = MAX_PAGE_TEXT_CHARS,
  maxEntries = MAX_ERROR_ENTRIES,
}) {
  const base = validateLocalBaseUrl(baseUrl);
  if (!base.valid) {
    throw new BrowserRuntimeError("INVALID_BASE_URL", base.error);
  }
  if (
    !playwright ||
    !playwright.chromium ||
    typeof playwright.chromium.launch !== "function"
  ) {
    throw new BrowserRuntimeError(
      "PLAYWRIGHT_UNAVAILABLE",
      "Playwright is not available or does not provide Chromium.",
    );
  }

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    throw new BrowserRuntimeError(
      "BROWSER_UNAVAILABLE",
      `Chromium could not start: ${error?.message ?? "unknown error"}`,
    );
  }

  let context;
  let page;
  try {
    context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    page = await context.newPage();
  } catch (error) {
    await Promise.resolve(browser.close?.()).catch(() => {});
    throw new BrowserRuntimeError(
      "BROWSER_UNAVAILABLE",
      `A fresh browser context could not be created: ${error?.message ?? "unknown error"}`,
    );
  }

  const events = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    blockedRequests: [],
    policyViolations: [],
  };
  const blockedRequests = new WeakSet();
  const seenPopupPages = new WeakSet();
  const origin = base.origin;

  function addPolicyViolation(entry) {
    recordLimited(events.policyViolations, entry, maxEntries);
  }

  async function handleRoute(route) {
    try {
      const request = route.request();
      const url = typeof request?.url === "function" ? request.url() : "";
      const isNavigation =
        typeof request?.isNavigationRequest === "function"
          ? request.isNavigationRequest()
          : false;
      const decision = classifyRequestUrl(url, origin, { isNavigation });
      if (decision.allowed) {
        await route.continue();
        return;
      }
      if (request && typeof request === "object") blockedRequests.add(request);
      recordLimited(
        events.blockedRequests,
        {
          url,
          method: typeof request?.method === "function" ? request.method() : "GET",
          resourceType:
            typeof request?.resourceType === "function" ? request.resourceType() : "unknown",
          isNavigation,
          reason: decision.reason,
        },
        maxEntries,
      );
      await route.abort("blockedbyclient");
    } catch {
      // The page or context may already be closed.
    }
  }

  try {
    page.on?.("console", (message) => {
      try {
        if (message?.type?.() === "error") {
          recordLimited(
            events.consoleErrors,
            { text: String(message.text?.() ?? "").slice(0, 2000) },
            maxEntries,
          );
        }
      } catch {
        // Ignore malformed console events.
      }
    });
    page.on?.("pageerror", (error) => {
      try {
        recordLimited(
          events.pageErrors,
          {
            name: String(error?.name ?? "Error"),
            message: String(error?.message ?? error ?? "Uncaught page error").slice(0, 2000),
          },
          maxEntries,
        );
      } catch {
        // Ignore malformed page error events.
      }
    });
    page.on?.("requestfailed", (request) => {
      try {
        if (blockedRequests.has(request)) return;
        recordLimited(
          events.failedRequests,
          {
            url: String(request?.url?.() ?? ""),
            method: String(request?.method?.() ?? "GET"),
            resourceType: String(request?.resourceType?.() ?? "unknown"),
            failure: String(request?.failure?.()?.errorText ?? "request failed"),
          },
          maxEntries,
        );
      } catch {
        // Ignore malformed request events.
      }
    });
    page.on?.("response", (response) => {
      try {
        const status = Number(response?.status?.() ?? 0);
        if (status >= 400) {
          recordLimited(
            events.httpErrors,
            {
              url: String(response?.url?.() ?? ""),
              status,
              method: String(response?.request?.()?.method?.() ?? "GET"),
            },
            maxEntries,
          );
        }
      } catch {
        // Ignore malformed response events.
      }
    });
    page.on?.("download", (download) => {
      addPolicyViolation({
        type: "download",
        url: String(download?.url?.() ?? ""),
        suggestedFilename: String(download?.suggestedFilename?.() ?? ""),
      });
      Promise.resolve(download?.cancel?.()).catch(() => {});
    });
    page.on?.("filechooser", (chooser) => {
      addPolicyViolation({ type: "upload-file-chooser" });
      Promise.resolve(chooser?.setFiles?.([])).catch(() => {});
    });
    page.on?.("popup", (popup) => {
      try {
        if (popup && !seenPopupPages.has(popup)) {
          seenPopupPages.add(popup);
          addPolicyViolation({ type: "popup-or-new-tab", url: String(popup.url?.() ?? "") });
          Promise.resolve(popup.close?.()).catch(() => {});
        }
      } catch {
        // Ignore popup close failures.
      }
    });
    context.on?.("page", (newPage) => {
      try {
        if (!newPage || newPage === page || seenPopupPages.has(newPage)) return;
        seenPopupPages.add(newPage);
        addPolicyViolation({ type: "popup-or-new-tab", url: String(newPage.url?.() ?? "") });
        Promise.resolve(newPage.close?.()).catch(() => {});
      } catch {
        // Ignore popup close failures.
      }
    });
    if (typeof context.route === "function") {
      await context.route("**/*", handleRoute);
    }
  } catch (error) {
    await Promise.resolve(context.close?.()).catch(() => {});
    await Promise.resolve(browser.close?.()).catch(() => {});
    throw new BrowserRuntimeError(
      "BROWSER_UNAVAILABLE",
      `The browser session could not be prepared: ${error?.message ?? "unknown error"}`,
    );
  }

  function buildLocator(spec) {
    const exact = spec.exact === true ? { exact: true } : {};
    if (Object.prototype.hasOwnProperty.call(spec, "role")) {
      return page.getByRole(spec.role, {
        ...(typeof spec.name === "string" ? { name: spec.name } : {}),
        ...exact,
      });
    }
    if (Object.prototype.hasOwnProperty.call(spec, "label")) {
      return page.getByLabel(spec.label, exact);
    }
    if (Object.prototype.hasOwnProperty.call(spec, "placeholder")) {
      return page.getByPlaceholder(spec.placeholder, exact);
    }
    if (Object.prototype.hasOwnProperty.call(spec, "text")) {
      return page.getByText(spec.text, exact);
    }
    if (Object.prototype.hasOwnProperty.call(spec, "altText")) {
      return page.getByAltText(spec.altText, exact);
    }
    if (Object.prototype.hasOwnProperty.call(spec, "title")) {
      return page.getByTitle(spec.title, exact);
    }
    if (Object.prototype.hasOwnProperty.call(spec, "testId")) {
      return page.getByTestId(spec.testId);
    }
    throw new BrowserRuntimeError("INVALID_LOCATOR", "Unsupported browser locator.");
  }

  async function runAction(action, fallbackCode) {
    try {
      return await action();
    } catch (error) {
      throw mapActionError(error, fallbackCode);
    }
  }

  function currentPageUrl() {
    try {
      return String(page.url());
    } catch {
      return "";
    }
  }

  const session = {
    baseUrl: base.normalized,
    origin,
    async goto(path) {
      const resolved = resolveApprovedPath(base.normalized, path);
      if (!resolved.valid) {
        throw new BrowserRuntimeError("INVALID_URL", resolved.error);
      }
      await runAction(
        () => page.goto(resolved.url, { waitUntil: "load", timeout: timeoutMs }),
        "NAVIGATION_FAILED",
      );
      return { url: currentPageUrl() };
    },
    async fill(locator, value) {
      const target = buildLocator(locator);
      return runAction(async () => {
        const type = await target.getAttribute("type", { timeout: timeoutMs });
        const sensitive = String(type ?? "").toLowerCase() === "password";
        await target.fill(value, { timeout: timeoutMs });
        return { sensitive };
      }, "ACTION_FAILED");
    },
    async click(locator) {
      const target = buildLocator(locator);
      await runAction(() => target.click({ timeout: timeoutMs }), "ACTION_FAILED");
    },
    async selectOption(locator, values) {
      const target = buildLocator(locator);
      await runAction(
        () => target.selectOption(values, { timeout: timeoutMs }),
        "ACTION_FAILED",
      );
    },
    async check(locator) {
      const target = buildLocator(locator);
      await runAction(() => target.check({ timeout: timeoutMs }), "ACTION_FAILED");
    },
    async uncheck(locator) {
      const target = buildLocator(locator);
      await runAction(() => target.uncheck({ timeout: timeoutMs }), "ACTION_FAILED");
    },
    async expectVisible(locator, { timeoutMs: stepTimeout = timeoutMs } = {}) {
      const target = buildLocator(locator);
      try {
        await target.waitFor({ state: "visible", timeout: stepTimeout });
        return { passed: true, observed: "visible" };
      } catch (error) {
        if (isStrictModeError(error)) throw mapAssertionError(error);
        if (isClosedError(error)) throw mapAssertionError(error);
        if (!isTimeoutError(error)) throw mapAssertionError(error);
        let count = null;
        try {
          count = await target.count();
        } catch {
          // The page may have closed.
        }
        if (count === 0 || count === null) return { passed: false, observed: "not-found" };
        if (count > 1) {
          throw new BrowserRuntimeError(
            "AMBIGUOUS_SELECTOR",
            "The locator matched more than one element. Use a more specific semantic locator.",
          );
        }
        return { passed: false, observed: "hidden" };
      }
    },
    async expectHidden(locator, { timeoutMs: stepTimeout = timeoutMs } = {}) {
      const target = buildLocator(locator);
      try {
        await target.waitFor({ state: "hidden", timeout: stepTimeout });
        return { passed: true, observed: "hidden" };
      } catch (error) {
        if (isStrictModeError(error)) throw mapAssertionError(error);
        if (isClosedError(error)) throw mapAssertionError(error);
        if (!isTimeoutError(error)) throw mapAssertionError(error);
        let count = null;
        try {
          count = await target.count();
        } catch {
          // The page may have closed.
        }
        if (count === 0) return { passed: true, observed: "not-found" };
        return { passed: false, observed: "visible" };
      }
    },
    async expectText(locator, { text, exact = false, timeoutMs: stepTimeout = timeoutMs } = {}) {
      const target = buildLocator(locator);
      const deadline = Date.now() + stepTimeout;
      const expected = normalizeWhitespace(text);
      let observed = null;
      while (true) {
        let count;
        try {
          count = await target.count();
        } catch (error) {
          throw mapAssertionError(error);
        }
        if (count > 1) {
          throw new BrowserRuntimeError(
            "AMBIGUOUS_SELECTOR",
            "The locator matched more than one element. Use a more specific semantic locator.",
          );
        }
        if (count === 1) {
          try {
            observed = await target.innerText({
              timeout: Math.max(1, Math.min(1000, deadline - Date.now())),
            });
          } catch (error) {
            if (isStrictModeError(error)) throw mapAssertionError(error);
            if (isClosedError(error)) throw mapAssertionError(error);
            observed = null;
          }
          if (observed !== null) {
            const normalized = normalizeWhitespace(observed);
            const matches = exact ? normalized === expected : normalized.includes(expected);
            if (matches) {
              return {
                passed: true,
                observed: truncateText(String(observed).trim(), 1000).text,
              };
            }
          }
        }
        if (Date.now() >= deadline) {
          return {
            passed: false,
            observed:
              observed === null ? null : truncateText(String(observed).trim(), 1000).text,
          };
        }
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    },
    async expectValue(locator, { value, timeoutMs: stepTimeout = timeoutMs } = {}) {
      const target = buildLocator(locator);
      const deadline = Date.now() + stepTimeout;
      let observed = null;
      let sensitive = false;
      while (true) {
        let count;
        try {
          count = await target.count();
        } catch (error) {
          throw mapAssertionError(error);
        }
        if (count > 1) {
          throw new BrowserRuntimeError(
            "AMBIGUOUS_SELECTOR",
            "The locator matched more than one element. Use a more specific semantic locator.",
          );
        }
        if (count === 1) {
          try {
            const type = await target.getAttribute("type", {
              timeout: Math.max(1, Math.min(1000, deadline - Date.now())),
            });
            sensitive = String(type ?? "").toLowerCase() === "password";
            observed = await target.inputValue({
              timeout: Math.max(1, Math.min(1000, deadline - Date.now())),
            });
          } catch (error) {
            if (isStrictModeError(error)) throw mapAssertionError(error);
            if (isClosedError(error)) throw mapAssertionError(error);
            observed = null;
          }
          if (observed !== null && observed === value) {
            return { passed: true, observed: sensitive ? null : observed, sensitive };
          }
        }
        if (Date.now() >= deadline) {
          return { passed: false, observed: sensitive ? null : observed, sensitive };
        }
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    },
    async expectUrl({ path, timeoutMs: stepTimeout = timeoutMs } = {}) {
      const resolved = resolveApprovedPath(base.normalized, path);
      if (!resolved.valid) {
        throw new BrowserRuntimeError("INVALID_URL", resolved.error);
      }
      const deadline = Date.now() + stepTimeout;
      let observedUrl = "";
      let observedPath = null;
      while (true) {
        try {
          observedUrl = currentPageUrl();
        } catch (error) {
          throw mapAssertionError(error);
        }
        const normalized = normalizeObservedUrl(observedUrl);
        observedPath = normalized ? normalized.path : null;
        if (normalized && normalized.path === resolved.path && !normalized.hasCredentials) {
          return { passed: true, observedUrl, observedPath };
        }
        if (Date.now() >= deadline) {
          return { passed: false, observedUrl, observedPath };
        }
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    },
    async screenshot() {
      try {
        const passwordMask = page.locator('input[type="password"]');
        const output = await page.screenshot({
          type: "png",
          fullPage: false,
          mask: [passwordMask],
          timeout: timeoutMs,
        });
        const buffer = Buffer.isBuffer(output)
          ? output
          : output instanceof Uint8Array
            ? Buffer.from(output)
            : null;
        if (!buffer || buffer.length === 0) {
          throw new BrowserRuntimeError(
            "SCREENSHOT_FAILED",
            "The browser returned an empty screenshot.",
          );
        }
        if (buffer.length > MAX_SCREENSHOT_BYTES) {
          throw new BrowserRuntimeError(
            "SCREENSHOT_TOO_LARGE",
            `The screenshot exceeded the ${MAX_SCREENSHOT_BYTES} byte limit.`,
          );
        }
        return buffer;
      } catch (error) {
        if (error instanceof BrowserRuntimeError) throw error;
        throw new BrowserRuntimeError(
          "SCREENSHOT_FAILED",
          `The screenshot could not be captured: ${error?.message ?? "unknown error"}`,
        );
      }
    },
    async snapshot() {
      const url = currentPageUrl();
      const title = await withTimeout(
        Promise.resolve().then(() => page.title()),
        2000,
        "",
      );
      const pageText = await withTimeout(
        Promise.resolve()
          .then(() => page.locator("body").innerText({ timeout: 2000 }))
          .catch(() => ""),
        2500,
        "",
      );
      const truncatedPageText = truncateText(String(pageText ?? ""), maxPageTextChars);
      return {
        url,
        title: String(title ?? ""),
        pageText: truncatedPageText.text,
        pageTextTruncated: truncatedPageText.truncated,
        consoleErrors: events.consoleErrors.slice(0, maxEntries),
        pageErrors: events.pageErrors.slice(0, maxEntries),
        failedRequests: events.failedRequests.slice(0, maxEntries),
        httpErrors: events.httpErrors.slice(0, maxEntries),
        blockedRequests: events.blockedRequests.slice(0, maxEntries),
        policyViolations: events.policyViolations.slice(0, maxEntries),
      };
    },
    async close() {
      await Promise.resolve(context.close?.()).catch(() => {});
      await Promise.resolve(browser.close?.()).catch(() => {});
    },
  };

  return session;
}
