import { VERIFICATION_METHODS } from "../constants.js";
import {
  BROWSER_ENGINE,
  BROWSER_NAME,
  BROWSER_SERVER_MODE,
  BROWSER_SERVER_MODES,
  BROWSER_SETUP_INSTRUCTIONS,
  DEFAULT_BROWSER_TIMEOUT_MS,
  MAX_BROWSER_TIMEOUT_MS,
  MAX_BROWSER_TOTAL_MS,
  MAX_EVIDENCE_TEXT_CHARS,
  MAX_ERROR_ENTRIES,
  MAX_PAGE_TEXT_CHARS,
  MAX_SCREENSHOT_BYTES,
  MIN_BROWSER_TIMEOUT_MS,
  isPlainObject,
  resolveApprovedPath,
  sanitizeText,
  sanitizeTruncatedText,
  sanitizeUrlForEvidence,
  validateLocalBaseUrl,
} from "../browser/policy.js";
import {
  BrowserRuntimeError,
  createPlaywrightSession,
  loadPlaywright as loadDefaultPlaywright,
} from "../browser/adapter.js";
import {
  describeBrowserStep,
  describeLocator,
  extractSyntheticData,
  isBrowserAssertion,
  isSensitiveFillStep,
  isSensitiveLocator,
  sanitizeRecipeForEvidence,
  validateBrowserRecipe,
} from "../browser/recipe.js";

function toIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function describeStepSafely(step) {
  if (!isPlainObject(step)) return "unknown step";
  if (step.action === "fill" && isSensitiveFillStep(step)) {
    return describeBrowserStep({ ...step, value: "[REDACTED]", sensitive: true });
  }
  if (step.action === "expect-value" && isSensitiveLocator(step.locator)) {
    return describeBrowserStep({ ...step, value: "[REDACTED]" });
  }
  return describeBrowserStep(step);
}

function recordDescription(step, record) {
  if (step.action === "fill") {
    return `fill ${describeLocator(step.locator)} = ${JSON.stringify(record.value)}${
      record.sensitive === true ? " (sensitive)" : ""
    }`;
  }
  if (step.action === "expect-value") {
    return `expect-value ${describeLocator(step.locator)} = ${JSON.stringify(
      record.expected,
    )}${record.redacted === true ? " (sensitive)" : ""}`;
  }
  return describeBrowserStep(step);
}

export const browserMethod = {
  id: VERIFICATION_METHODS.BROWSER,
  name: "Browser verification",
  async execute({
    projectRoot = null,
    requirement,
    criterionIndex,
    criterionText,
    planCriterion,
    check,
    plan,
    authorizeBrowser = null,
    now = () => new Date(),
    loadPlaywright = loadDefaultPlaywright,
    browserSessionFactory = null,
    maxTotalMs = MAX_BROWSER_TOTAL_MS,
    serverFailure = null,
    serverInfo = null,
  }) {
    const clock = typeof now === "function" ? now : () => new Date();
    const startedIso = toIso(clock);
    const startedWall = Date.now();
    const requirementId = requirement.id;
    const browserSection =
      isPlainObject(plan?.browser) ? plan.browser : {};
    const engine = browserSection.engine ?? BROWSER_ENGINE;
    const browserName = browserSection.browser ?? BROWSER_NAME;
    const serverMode = browserSection.server?.mode ?? BROWSER_SERVER_MODE;
    const timeoutMs = Number.isInteger(check?.timeoutMs)
      ? check.timeoutMs
      : Number.isInteger(browserSection.timeoutMs)
        ? browserSection.timeoutMs
        : DEFAULT_BROWSER_TIMEOUT_MS;
    const baseValidation = validateLocalBaseUrl(browserSection.baseUrl);
    const recipeValidation = validateBrowserRecipe(check?.recipe);
    const recipeShape =
      isPlainObject(check?.recipe) && Array.isArray(check.recipe.steps)
        ? check.recipe
        : { steps: [] };
    const recipeSteps = recipeShape.steps;
    const initialSensitiveOrders = new Set();
    const initialSecrets = new Set();
    recipeSteps.forEach((step, index) => {
      if (isPlainObject(step) && isSensitiveFillStep(step)) {
        initialSensitiveOrders.add(index + 1);
        if (typeof step.value === "string" && step.value.length > 0) {
          initialSecrets.add(step.value);
        }
      }
    });
    const initialSafeRecipe = sanitizeRecipeForEvidence(recipeShape, initialSensitiveOrders);
    const permission = {
      required: true,
      requested: false,
      granted: false,
      mode: "not-requested",
      decidedAt: null,
    };

    function makeExecution(executed) {
      return {
        startedAt: startedIso,
        completedAt: toIso(clock),
        durationMs: Math.max(0, Date.now() - startedWall),
        executed: executed === true,
        totalTimeoutMs: maxTotalMs,
        totalTimeoutExceeded: false,
      };
    }

    function baseData(overrides = {}) {
      const { executed = false, ...rest } = overrides;
      return {
        requirementId,
        criterionIndex,
        criterion: criterionText,
        checkId: check?.id ?? "unknown",
        browser: { engine, name: browserName, serverMode },
        ...(serverInfo ? { server: serverInfo } : {}),
        baseUrl: baseValidation.valid
          ? baseValidation.normalized
          : typeof browserSection.baseUrl === "string"
            ? browserSection.baseUrl
            : null,
        origin: baseValidation.valid ? baseValidation.origin : null,
        timeoutMs,
        recipe: initialSafeRecipe,
        permission: { ...permission },
        execution: makeExecution(executed),
        page: { url: "", title: "" },
        steps: [],
        assertions: [],
        pageText: { snippet: "", truncated: false },
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        httpErrors: [],
        blockedRequests: [],
        policyViolations: [],
        screenshotErrors: [],
        artifacts: { screenshots: [] },
        result: "unknown",
        ...rest,
      };
    }

    function blockedReturn({
      result,
      summary,
      policy = null,
      error = null,
      setupInstructions = null,
      executed = false,
      extra = {},
    }) {
      const data = baseData({
        result,
        executed,
        ...(policy ? { policy } : {}),
        ...(error ? { error } : {}),
        ...(setupInstructions ? { setupInstructions } : {}),
        ...extra,
      });
      return {
        outcome: "blocked",
        kind: "browser-check-blocked",
        summary,
        data,
        artifacts: [],
      };
    }

    function skippedStepsFrom(index, reason) {
      const skipped = [];
      for (let position = index; position < recipeSteps.length; position += 1) {
        const step = recipeSteps[position];
        skipped.push({
          order: position + 1,
          action: isPlainObject(step) ? step.action : "unknown",
          description: describeStepSafely(step),
          status: "skipped",
          reason,
        });
      }
      return skipped;
    }

    if (!isPlainObject(check)) {
      return blockedReturn({
        result: "missing-prerequisite",
        summary: "Browser check was not run because the check entry is missing.",
        policy: { rule: "missing-check", message: "The browser check entry is missing." },
      });
    }
    if (engine !== BROWSER_ENGINE || browserName !== BROWSER_NAME) {
      return blockedReturn({
        result: "missing-prerequisite",
        summary: `Browser check was not run because ${engine}/${browserName} is not supported. Stage 6.3 uses Playwright with Chromium.`,
        policy: {
          rule: "unsupported-browser",
          message: "Only Playwright with Chromium is supported.",
        },
      });
    }
    if (!BROWSER_SERVER_MODES.includes(serverMode)) {
      return blockedReturn({
        result: "missing-prerequisite",
        summary:
          "Browser check was not run because browser.server.mode must be \"existing\" or \"managed\".",
        policy: {
          rule: "unsupported-server-mode",
          message: "Only server.mode \"existing\" and \"managed\" are supported.",
        },
      });
    }
    if (!recipeValidation.valid) {
      const message = recipeValidation.errors.join(" ");
      return blockedReturn({
        result: "invalid-recipe",
        summary: `Browser check was not run because the browser recipe is not valid: ${recipeValidation.errors[0]}`,
        policy: { rule: "invalid-recipe", message },
        error: { code: "INVALID_BROWSER_RECIPE", message },
      });
    }
    if (!baseValidation.valid) {
      return blockedReturn({
        result: "missing-prerequisite",
        summary: `Browser check was not run because browser.baseUrl is not valid: ${baseValidation.error}`,
        policy: { rule: "invalid-base-url", message: baseValidation.error },
      });
    }
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < MIN_BROWSER_TIMEOUT_MS ||
      timeoutMs > MAX_BROWSER_TIMEOUT_MS
    ) {
      return blockedReturn({
        result: "missing-prerequisite",
        summary: `Browser check was not run because the timeout must be an integer from ${MIN_BROWSER_TIMEOUT_MS} to ${MAX_BROWSER_TIMEOUT_MS} ms.`,
        policy: { rule: "invalid-timeout", message: "The browser check timeout is not valid." },
      });
    }

    if (serverFailure && typeof serverFailure === "object") {
      const result =
        typeof serverFailure.result === "string"
          ? serverFailure.result
          : "server-unavailable";
      const outcome = serverFailure.outcome === "blocked" ? "blocked" : "inconclusive";
      const baseSummary =
        typeof serverFailure.summary === "string" && serverFailure.summary.length > 0
          ? serverFailure.summary
          : "Browser check was not run because the development server is not available.";
      const summary = `${baseSummary.replace(/\.\s*$/, "")} for ${requirementId} criterion ${criterionIndex + 1}.`;
      const policy = {
        rule: serverFailure.policy?.rule ?? result,
        message: serverFailure.policy?.message ?? summary,
      };
      const data = baseData({
        result,
        policy,
        ...(serverFailure.error ? { error: serverFailure.error } : {}),
        ...(serverInfo ? { server: serverInfo } : {}),
        steps: skippedStepsFrom(0, "The development server was not available."),
      });
      return {
        outcome,
        kind:
          outcome === "blocked"
            ? "browser-check-blocked"
            : "browser-check-inconclusive",
        summary,
        data,
        artifacts: [],
      };
    }

    const firstGoto = recipeSteps.find((step) => step?.action === "goto");
    const firstResolved =
      baseValidation.valid && firstGoto
        ? resolveApprovedPath(baseValidation.normalized, firstGoto.path)
        : { valid: false };
    const permissionRequest = {
      checkId: check.id,
      requirementId,
      requirementDescription: requirement.description,
      criterionIndex,
      criterionText,
      url: firstResolved.valid
        ? firstResolved.url
        : baseValidation.valid
          ? baseValidation.normalized
          : "",
      baseUrl: baseValidation.normalized,
      timeoutMs,
      engine,
      browserName,
      serverMode,
      managedServer: serverMode === "managed",
      recipe: recipeShape,
      syntheticData: extractSyntheticData(recipeShape),
    };

    let decision = { granted: false, mode: "no-handler" };
    if (typeof authorizeBrowser === "function") {
      try {
        const answer = await authorizeBrowser(permissionRequest);
        if (answer === true) {
          decision = { granted: true, mode: "callback" };
        } else if (answer === false) {
          decision = { granted: false, mode: "callback" };
        } else if (answer && typeof answer === "object") {
          decision = {
            granted: answer.granted === true,
            mode: typeof answer.mode === "string" ? answer.mode : "callback",
          };
        }
      } catch {
        decision = { granted: false, mode: "prompt-error" };
      }
    }
    permission.requested = true;
    permission.granted = decision.granted;
    permission.mode = decision.mode;
    permission.decidedAt = toIso(clock);

    if (!permission.granted) {
      return blockedReturn({
        result: "permission-denied",
        summary: `Browser check was not run because permission was denied: ${requirementId} criterion ${criterionIndex + 1}.`,
        policy: {
          rule: "permission-denied",
          message: "Permission was denied, so no browser actions were executed.",
        },
        extra: {
          steps: skippedStepsFrom(0, "Permission was denied."),
        },
      });
    }

    let playwright = null;
    if (typeof browserSessionFactory !== "function") {
      try {
        playwright = await loadPlaywright(
          typeof projectRoot === "string" && projectRoot.length > 0 ? { cwd: projectRoot } : undefined,
        );
      } catch (error) {
        return blockedReturn({
          result: "playwright-unavailable",
          summary:
            "Browser check was not run because Playwright is not available. Install Playwright and Chromium, then create a new verification run.",
          policy: {
            rule: "playwright-unavailable",
            message: "Playwright is not installed or could not be loaded.",
          },
          error: {
            code: error?.code ?? "PLAYWRIGHT_UNAVAILABLE",
            message: sanitizeTruncatedText(
              String(error?.message ?? "Playwright is not installed or could not be loaded."),
              initialSecrets,
              MAX_EVIDENCE_TEXT_CHARS,
            ).text,
          },
          setupInstructions: [...BROWSER_SETUP_INSTRUCTIONS],
        });
      }
      if (
        !playwright ||
        !playwright.chromium ||
        typeof playwright.chromium.launch !== "function"
      ) {
        return blockedReturn({
          result: "browser-unavailable",
          summary:
            "Browser check was not run because Playwright does not provide Chromium. Install the Chromium browser, then create a new verification run.",
          policy: {
            rule: "browser-unavailable",
            message: "Chromium is not available through Playwright.",
          },
          setupInstructions: [...BROWSER_SETUP_INSTRUCTIONS],
        });
      }
    }

    let session = null;
    try {
      session =
        typeof browserSessionFactory === "function"
          ? await browserSessionFactory({
              baseUrl: baseValidation.normalized,
              origin: baseValidation.origin,
              timeoutMs,
              base: baseValidation,
            })
          : await createPlaywrightSession({
              playwright,
              baseUrl: baseValidation.normalized,
              timeoutMs,
            });
    } catch (error) {
      const code = error?.code ?? "BROWSER_UNAVAILABLE";
      if (code === "PLAYWRIGHT_UNAVAILABLE" || code === "BROWSER_UNAVAILABLE") {
        const unavailablePlaywright = code === "PLAYWRIGHT_UNAVAILABLE";
        return blockedReturn({
          result: unavailablePlaywright ? "playwright-unavailable" : "browser-unavailable",
          summary: unavailablePlaywright
            ? "Browser check was not run because Playwright is not available. Install Playwright and Chromium, then create a new verification run."
            : "Browser check was not run because Chromium could not start. Install the Chromium browser, then create a new verification run.",
          policy: {
            rule: unavailablePlaywright ? "playwright-unavailable" : "browser-unavailable",
            message: sanitizeTruncatedText(
              String(error?.message ?? "The browser is not available."),
              initialSecrets,
              MAX_EVIDENCE_TEXT_CHARS,
            ).text,
          },
          error: {
            code,
            message: sanitizeTruncatedText(
              String(error?.message ?? "The browser is not available."),
              initialSecrets,
              MAX_EVIDENCE_TEXT_CHARS,
            ).text,
          },
          setupInstructions: [...BROWSER_SETUP_INSTRUCTIONS],
        });
      }
      return {
        outcome: "inconclusive",
        kind: "browser-check-inconclusive",
        summary: `Browser check could not start (${code}). The criterion needs review.`,
        data: baseData({
          result: "browser-error",
          error: {
            code,
            message: sanitizeTruncatedText(
              String(error?.message ?? "The browser session could not start."),
              initialSecrets,
              MAX_EVIDENCE_TEXT_CHARS,
            ).text,
          },
        }),
        artifacts: [],
      };
    }
    if (!session || typeof session.goto !== "function") {
      return {
        outcome: "inconclusive",
        kind: "browser-check-inconclusive",
        summary: "Browser check could not start because the browser session is not available. The criterion needs review.",
        data: baseData({ result: "browser-error" }),
        artifacts: [],
      };
    }

    const secretValues = new Set(initialSecrets);
    const sensitiveOrders = new Set(initialSensitiveOrders);
    const recordedSteps = [];
    const assertions = [];
    const artifacts = [];
    const screenshotErrors = [];
    let snapshotData = null;
    let snapshotError = null;
    let failure = null;
    let assertionFailed = false;
    let totalLimitExceeded = false;
    let lastKnownUrl = "";
    let lastKnownTitle = "";

    async function captureScreenshot(label, summaryLabel) {
      if (typeof session.screenshot !== "function") {
        screenshotErrors.push({
          label,
          code: "SCREENSHOT_FAILED",
          message: "Screenshot capture is not available in this browser session.",
        });
        return null;
      }
      try {
        const output = await session.screenshot({ maskPasswords: true });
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
        const artifact = {
          kind: "browser-screenshot",
          label,
          summary: `${summaryLabel} for browser check ${check.id}.`,
          mediaType: "image/png",
          extension: "png",
          data: buffer,
          capturedAt: toIso(clock),
        };
        artifacts.push(artifact);
        return artifact;
      } catch (error) {
        screenshotErrors.push({
          label,
          code: error?.code ?? "SCREENSHOT_FAILED",
          message: sanitizeTruncatedText(
            String(error?.message ?? "Screenshot could not be captured."),
            secretValues,
            MAX_EVIDENCE_TEXT_CHARS,
          ).text,
        });
        return null;
      }
    }

    function classifyBrowserError(error) {
      const code = typeof error?.code === "string" ? error.code : "BROWSER_ERROR";
      const rawMessage = String(error?.message ?? "Browser step failed.");
      const message = sanitizeTruncatedText(
        rawMessage,
        secretValues,
        MAX_EVIDENCE_TEXT_CHARS,
      ).text;
      if (code === "AMBIGUOUS_SELECTOR" || /strict mode violation/i.test(rawMessage)) {
        return {
          code,
          result: "ambiguous-selector",
          message: `The browser locator is ambiguous: ${message}`,
        };
      }
      if (
        code === "ACTION_TIMEOUT" ||
        code === "NAVIGATION_TIMEOUT" ||
        error?.name === "TimeoutError" ||
        /timeout/i.test(rawMessage)
      ) {
        return {
          code,
          result: "timeout",
          message: `The browser check timed out: ${message}`,
        };
      }
      if (code === "NAVIGATION_BLOCKED") {
        return {
          code,
          result: "navigation-blocked",
          message: `Browser navigation was blocked by policy: ${message}`,
        };
      }
      if (code === "BROWSER_CLOSED") {
        return {
          code,
          result: "browser-error",
          message: `The browser closed unexpectedly: ${message}`,
        };
      }
      if (code === "INVALID_URL") {
        return {
          code,
          result: "invalid-url",
          message: `The browser URL is not valid: ${message}`,
        };
      }
      return {
        code,
        result: "browser-error",
        message: `The browser check could not complete: ${message}`,
      };
    }

    async function performStep(step, record) {
      switch (step.action) {
        case "goto": {
          record.path = step.path;
          const resolved = resolveApprovedPath(baseValidation.normalized, step.path);
          record.expectedUrl = resolved.valid ? resolved.url : step.path;
          const result = await session.goto(step.path);
          lastKnownUrl = String(result?.url ?? resolved.url ?? "");
          record.url = sanitizeUrlForEvidence(lastKnownUrl, secretValues);
          return {};
        }
        case "fill": {
          record.locator = describeLocator(step.locator);
          const markedSensitive = step.sensitive === true || isSensitiveFillStep(step);
          record.sensitive = markedSensitive;
          if (markedSensitive) {
            sensitiveOrders.add(record.order);
            secretValues.add(step.value);
            record.value = "[REDACTED]";
            record.valueRedacted = true;
          } else {
            record.value = step.value;
          }
          const result = await session.fill(step.locator, step.value);
          if (result?.sensitive === true && record.sensitive !== true) {
            sensitiveOrders.add(record.order);
            secretValues.add(step.value);
            record.sensitive = true;
            record.value = "[REDACTED]";
            record.valueRedacted = true;
          }
          return {};
        }
        case "select-option": {
          record.locator = describeLocator(step.locator);
          record.values = [...step.values];
          await session.selectOption(step.locator, step.values);
          return {};
        }
        case "click": {
          record.locator = describeLocator(step.locator);
          await session.click(step.locator);
          return {};
        }
        case "check": {
          record.locator = describeLocator(step.locator);
          await session.check(step.locator);
          return {};
        }
        case "uncheck": {
          record.locator = describeLocator(step.locator);
          await session.uncheck(step.locator);
          return {};
        }
        case "expect-visible": {
          record.locator = describeLocator(step.locator);
          record.expected = "visible";
          const result = await session.expectVisible(step.locator, { timeoutMs });
          record.observed = result?.observed ?? (result?.passed ? "visible" : "unknown");
          record.outcome = result?.passed === true ? "pass" : "fail";
          record.status = record.outcome === "pass" ? "passed" : "failed";
          return { failedAssertion: record.outcome === "fail" };
        }
        case "expect-hidden": {
          record.locator = describeLocator(step.locator);
          record.expected = "hidden";
          const result = await session.expectHidden(step.locator, { timeoutMs });
          record.observed = result?.observed ?? (result?.passed ? "hidden" : "unknown");
          record.outcome = result?.passed === true ? "pass" : "fail";
          record.status = record.outcome === "pass" ? "passed" : "failed";
          return { failedAssertion: record.outcome === "fail" };
        }
        case "expect-text": {
          record.locator = describeLocator(step.locator);
          record.expected = sanitizeTruncatedText(
            String(step.text),
            secretValues,
            MAX_EVIDENCE_TEXT_CHARS,
          ).text;
          record.exact = step.exact === true;
          const result = await session.expectText(step.locator, {
            text: step.text,
            exact: step.exact === true,
            timeoutMs,
          });
          record.observed =
            result?.observed === null || result?.observed === undefined
              ? null
              : sanitizeTruncatedText(
                  String(result.observed),
                  secretValues,
                  MAX_EVIDENCE_TEXT_CHARS,
                ).text;
          record.outcome = result?.passed === true ? "pass" : "fail";
          record.status = record.outcome === "pass" ? "passed" : "failed";
          return { failedAssertion: record.outcome === "fail" };
        }
        case "expect-value": {
          record.locator = describeLocator(step.locator);
          const result = await session.expectValue(step.locator, {
            value: step.value,
            timeoutMs,
          });
          const sensitive = result?.sensitive === true || isSensitiveLocator(step.locator);
          if (sensitive) {
            sensitiveOrders.add(record.order);
            secretValues.add(step.value);
            if (typeof result?.observed === "string" && result.observed.length > 0) {
              secretValues.add(result.observed);
            }
            record.expected = "[REDACTED]";
            record.observed = "[REDACTED]";
            record.redacted = true;
          } else {
            record.expected = sanitizeTruncatedText(
              String(step.value),
              secretValues,
              MAX_EVIDENCE_TEXT_CHARS,
            ).text;
            record.observed =
              result?.observed === null || result?.observed === undefined
                ? null
                : sanitizeTruncatedText(
                    String(result.observed),
                    secretValues,
                    MAX_EVIDENCE_TEXT_CHARS,
                  ).text;
          }
          record.outcome = result?.passed === true ? "pass" : "fail";
          record.status = record.outcome === "pass" ? "passed" : "failed";
          return { failedAssertion: record.outcome === "fail" };
        }
        case "expect-url": {
          record.path = step.path;
          record.expected = step.path;
          const resolved = resolveApprovedPath(baseValidation.normalized, step.path);
          record.expectedUrl = resolved.valid ? resolved.url : null;
          const result = await session.expectUrl({ path: step.path, timeoutMs });
          record.observedUrl = result?.observedUrl
            ? sanitizeUrlForEvidence(result.observedUrl, secretValues)
            : null;
          record.observedPath =
            result?.observedPath === null || result?.observedPath === undefined
              ? null
              : sanitizeTruncatedText(
                  String(result.observedPath),
                  secretValues,
                  MAX_EVIDENCE_TEXT_CHARS,
                ).text;
          record.outcome = result?.passed === true ? "pass" : "fail";
          record.status = record.outcome === "pass" ? "passed" : "failed";
          return { failedAssertion: record.outcome === "fail" };
        }
        default:
          throw new BrowserRuntimeError(
            "INVALID_ACTION",
            `Unsupported browser action: ${String(step.action)}`,
          );
      }
    }

    function pushAssertionRecord(record) {
      if (!isBrowserAssertion(record.action)) return;
      assertions.push({
        order: record.order,
        action: record.action,
        ...(record.locator ? { locator: record.locator } : {}),
        ...(record.path ? { path: record.path } : {}),
        expected: record.expected ?? null,
        observed: record.observed ?? null,
        outcome: record.outcome ?? (record.status === "passed" ? "pass" : "fail"),
        ...(record.exact !== undefined ? { exact: record.exact } : {}),
        ...(record.redacted === true ? { redacted: true } : {}),
        ...(record.expectedUrl ? { expectedUrl: record.expectedUrl } : {}),
        ...(record.observedUrl ? { observedUrl: record.observedUrl } : {}),
        ...(record.observedPath !== undefined ? { observedPath: record.observedPath } : {}),
        ...(record.error ? { error: record.error } : {}),
      });
    }

    try {
      for (let index = 0; index < recipeSteps.length; index += 1) {
        if (Date.now() - startedWall > maxTotalMs) {
          totalLimitExceeded = true;
          const skipped = skippedStepsFrom(
            index,
            `Stopped because the ${maxTotalMs} ms total execution limit was exceeded.`,
          );
          recordedSteps.push(...skipped);
          break;
        }
        const step = recipeSteps[index];
        const order = index + 1;
        const stepStartedAt = toIso(clock);
        const stepStartedWall = Date.now();
        const record = {
          order,
          action: step.action,
          description: "",
          status: "running",
          startedAt: stepStartedAt,
        };
        let failedAssertion = false;
        let stepError = null;
        try {
          const outcome = await performStep(step, record);
          failedAssertion = outcome.failedAssertion === true;
          if (record.status === "running") record.status = "passed";
        } catch (error) {
          stepError = classifyBrowserError(error);
          record.status = "failed";
          record.error = { code: stepError.code, message: stepError.message };
          if (isBrowserAssertion(step.action)) {
            record.outcome = "error";
            if (record.expected === undefined) record.expected = null;
            if (record.observed === undefined) record.observed = null;
          }
        }
        record.completedAt = toIso(clock);
        record.durationMs = Math.max(0, Date.now() - stepStartedWall);
        record.description = sanitizeText(recordDescription(step, record), secretValues);
        pushAssertionRecord(record);
        recordedSteps.push(record);

        if (stepError) {
          failure = {
            code: stepError.code,
            result: stepError.result,
            message: stepError.message,
          };
          await captureScreenshot(
            "after-error",
            "Screenshot after a browser check error",
          );
          recordedSteps.push(
            ...skippedStepsFrom(
              index + 1,
              "Stopped after an earlier browser step did not complete.",
            ),
          );
          break;
        }
        if (failedAssertion) {
          assertionFailed = true;
          await captureScreenshot(
            "after-failed-assertion",
            "Screenshot after a failed browser assertion",
          );
          recordedSteps.push(
            ...skippedStepsFrom(
              index + 1,
              "Stopped after a failed browser assertion.",
            ),
          );
          break;
        }
      }

      if (Date.now() - startedWall > maxTotalMs) totalLimitExceeded = true;

      try {
        if (typeof session.snapshot === "function") {
          snapshotData = await session.snapshot();
        }
      } catch (error) {
        snapshotError = sanitizeTruncatedText(
          String(error?.message ?? "Browser evidence could not be collected."),
          secretValues,
          MAX_EVIDENCE_TEXT_CHARS,
        ).text;
      }

      await captureScreenshot("after-check", "Screenshot after the browser check");
    } finally {
      try {
        await session.close?.();
      } catch {
        // The browser session may already be closed.
      }
    }

    const finalRecipe = sanitizeRecipeForEvidence(recipeShape, sensitiveOrders);
    let pageUrl = lastKnownUrl;
    let pageTitle = lastKnownTitle;
    let pageText = { snippet: "", truncated: false };
    let consoleErrors = [];
    let pageErrors = [];
    let failedRequests = [];
    let httpErrors = [];
    let blockedRequests = [];
    let policyViolations = [];

    const sanitizeList = (list, build) => {
      const output = [];
      for (const entry of Array.isArray(list) ? list.slice(0, MAX_ERROR_ENTRIES) : []) {
        const built = build(entry);
        if (built) output.push(built);
      }
      return output;
    };

    if (snapshotData && typeof snapshotData === "object") {
      if (typeof snapshotData.url === "string" && snapshotData.url.length > 0) {
        pageUrl = snapshotData.url;
      }
      if (typeof snapshotData.title === "string") {
        pageTitle = snapshotData.title;
      }
      const sanitizedPageText = sanitizeTruncatedText(
        String(snapshotData.pageText ?? ""),
        secretValues,
        MAX_PAGE_TEXT_CHARS,
      );
      pageText = {
        snippet: sanitizedPageText.text,
        truncated:
          snapshotData.pageTextTruncated === true || sanitizedPageText.truncated,
      };
      consoleErrors = sanitizeList(snapshotData.consoleErrors, (entry) => ({
        text: sanitizeTruncatedText(
          String(entry?.text ?? entry ?? ""),
          secretValues,
          MAX_EVIDENCE_TEXT_CHARS,
        ).text,
      }));
      pageErrors = sanitizeList(snapshotData.pageErrors, (entry) => ({
        name: sanitizeText(String(entry?.name ?? "Error"), secretValues).slice(0, 100),
        message: sanitizeTruncatedText(
          String(entry?.message ?? entry ?? ""),
          secretValues,
          MAX_EVIDENCE_TEXT_CHARS,
        ).text,
      }));
      failedRequests = sanitizeList(snapshotData.failedRequests, (entry) => ({
        url: sanitizeUrlForEvidence(String(entry?.url ?? ""), secretValues),
        method: String(entry?.method ?? "GET"),
        resourceType: String(entry?.resourceType ?? "unknown"),
        failure: sanitizeTruncatedText(
          String(entry?.failure ?? "request failed"),
          secretValues,
          500,
        ).text,
      }));
      httpErrors = sanitizeList(snapshotData.httpErrors, (entry) => ({
        url: sanitizeUrlForEvidence(String(entry?.url ?? ""), secretValues),
        status: Number(entry?.status ?? 0),
        method: String(entry?.method ?? "GET"),
      }));
      blockedRequests = sanitizeList(snapshotData.blockedRequests, (entry) => ({
        url: sanitizeUrlForEvidence(String(entry?.url ?? ""), secretValues),
        method: String(entry?.method ?? "GET"),
        resourceType: String(entry?.resourceType ?? "unknown"),
        isNavigation: entry?.isNavigation === true,
        reason: String(entry?.reason ?? "blocked"),
      }));
      policyViolations = sanitizeList(snapshotData.policyViolations, (entry) => ({
        type: String(entry?.type ?? "policy-violation"),
        ...(entry?.url
          ? { url: sanitizeUrlForEvidence(String(entry.url), secretValues) }
          : {}),
        ...(entry?.suggestedFilename
          ? {
              suggestedFilename: sanitizeText(
                String(entry.suggestedFilename),
                secretValues,
              ).slice(0, 255),
            }
          : {}),
      }));
    }

    const sanitizedPage = {
      url: sanitizeUrlForEvidence(pageUrl, secretValues),
      title: sanitizeTruncatedText(pageTitle, secretValues, 500).text,
    };

    const unexpected = [];
    if (consoleErrors.length > 0) unexpected.push(`${consoleErrors.length} console error(s)`);
    if (pageErrors.length > 0) unexpected.push(`${pageErrors.length} uncaught page error(s)`);
    if (failedRequests.length > 0) {
      unexpected.push(`${failedRequests.length} failed network request(s)`);
    }
    if (httpErrors.length > 0) unexpected.push(`${httpErrors.length} HTTP error response(s)`);
    if (blockedRequests.length > 0) {
      unexpected.push(`${blockedRequests.length} blocked request(s)`);
    }
    if (policyViolations.length > 0) {
      unexpected.push(`${policyViolations.length} blocked browser action(s)`);
    }

    const passedAssertions = assertions.filter((entry) => entry.outcome === "pass").length;
    const failedRecord = recordedSteps.find(
      (entry) => isBrowserAssertion(entry.action) && entry.outcome === "fail",
    );
    const finalScreenshotCaptured = artifacts.some(
      (artifact) => artifact.label === "after-check",
    );

    let outcome;
    let result;
    let summary;
    if (assertionFailed) {
      outcome = "fail";
      result = "assertion-failed";
      const description = failedRecord?.description ?? "browser assertion";
      summary = `Browser assertion failed: ${description}.`;
      if (failedRecord?.expected !== undefined) {
        summary += ` Expected ${JSON.stringify(failedRecord.expected)}.`;
      }
      if (failedRecord?.observed !== undefined) {
        summary += ` Observed ${JSON.stringify(failedRecord.observed)}.`;
      }
      summary = summary.trim();
    } else if (failure) {
      outcome = "inconclusive";
      result = failure.result;
      summary = failure.message;
    } else if (totalLimitExceeded) {
      outcome = "inconclusive";
      result = "total-timeout";
      summary = `Browser check exceeded the ${maxTotalMs} ms total execution limit and was stopped. The criterion needs review.`;
    } else if (unexpected.length > 0) {
      outcome = "inconclusive";
      result = "unexpected-browser-events";
      summary = `Browser assertions passed, but the check needs review because unexpected browser activity was observed: ${unexpected.join(", ")}.`;
    } else if (snapshotError) {
      outcome = "inconclusive";
      result = "incomplete-evidence";
      summary =
        "Browser assertions passed, but the browser evidence snapshot could not be collected. The criterion needs review.";
    } else if (assertions.length === 0) {
      outcome = "inconclusive";
      result = "incomplete-evidence";
      summary =
        "No browser assertions were recorded. A screenshot alone cannot prove a criterion, so the criterion needs review.";
    } else if (!finalScreenshotCaptured) {
      outcome = "inconclusive";
      result = "incomplete-evidence";
      summary =
        "Browser assertions passed, but the final screenshot could not be captured. Evidence is incomplete, so the criterion needs review.";
    } else {
      outcome = "pass";
      result = "all-assertions-passed";
      summary = `Browser check passed: ${passedAssertions} of ${assertions.length} assertions passed for ${requirementId} criterion ${criterionIndex + 1}.`;
    }

    const execution = {
      ...makeExecution(true),
      totalTimeoutExceeded: totalLimitExceeded,
    };
    const data = {
      ...baseData({ result }),
      recipe: finalRecipe,
      permission: { ...permission },
      execution,
      page: sanitizedPage,
      steps: recordedSteps,
      assertions,
      pageText,
      consoleErrors,
      pageErrors,
      failedRequests,
      httpErrors,
      blockedRequests,
      policyViolations,
      screenshotErrors,
      artifacts: { screenshots: [] },
      result,
      ...(snapshotError ? { snapshotError } : {}),
      ...(failure
        ? { error: { code: failure.code ?? "BROWSER_ERROR", message: failure.message } }
        : {}),
    };

    const kind =
      outcome === "pass" || outcome === "fail"
        ? "browser-check"
        : "browser-check-inconclusive";

    return {
      outcome,
      kind,
      summary,
      data,
      artifacts,
    };
  },
};
