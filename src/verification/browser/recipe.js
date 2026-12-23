import {
  BROWSER_ENGINE,
  BROWSER_NAME,
  BROWSER_SERVER_MODES,
  isPlainObject,
  MAX_BROWSER_STEPS,
  MAX_BROWSER_TIMEOUT_MS,
  MAX_FILL_VALUE_LENGTH,
  MAX_LOCATOR_TEXT_LENGTH,
  MAX_SERVER_READINESS_TIMEOUT_MS,
  MIN_BROWSER_TIMEOUT_MS,
  MIN_SERVER_READINESS_TIMEOUT_MS,
  validateLocalBaseUrl,
  validateLocalPath,
} from "./policy.js";

export const BROWSER_ACTIONS = Object.freeze([
  "goto",
  "fill",
  "click",
  "select-option",
  "check",
  "uncheck",
  "expect-visible",
  "expect-hidden",
  "expect-text",
  "expect-value",
  "expect-url",
]);

export const BROWSER_ASSERTION_ACTIONS = Object.freeze([
  "expect-visible",
  "expect-hidden",
  "expect-text",
  "expect-value",
  "expect-url",
]);

export const BROWSER_LOCATOR_KINDS = Object.freeze([
  "role",
  "label",
  "placeholder",
  "text",
  "altText",
  "title",
  "testId",
]);

export const BROWSER_ROLES = Object.freeze([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);

const STEP_ALLOWED_KEYS = Object.freeze({
  goto: ["action", "path"],
  fill: ["action", "locator", "value", "sensitive"],
  click: ["action", "locator"],
  "select-option": ["action", "locator", "values"],
  check: ["action", "locator"],
  uncheck: ["action", "locator"],
  "expect-visible": ["action", "locator"],
  "expect-hidden": ["action", "locator"],
  "expect-text": ["action", "locator", "text", "exact"],
  "expect-value": ["action", "locator", "value"],
  "expect-url": ["action", "path"],
});

const LOCATOR_ALLOWED_KEYS = Object.freeze({
  role: ["role", "name", "exact"],
  label: ["label", "exact"],
  placeholder: ["placeholder", "exact"],
  text: ["text", "exact"],
  altText: ["altText", "exact"],
  title: ["title", "exact"],
  testId: ["testId"],
});

function isNonEmptyText(value, maxLength = MAX_LOCATOR_TEXT_LENGTH) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !value.includes("\0")
  );
}

export function isBrowserAssertion(action) {
  return BROWSER_ASSERTION_ACTIONS.includes(action);
}

export function validateBrowserLocator(locator) {
  const errors = [];
  if (!isPlainObject(locator)) {
    return ["Locator must be an object with a semantic kind such as role or label."];
  }
  const kinds = BROWSER_LOCATOR_KINDS.filter((kind) =>
    Object.prototype.hasOwnProperty.call(locator, kind),
  );
  if (kinds.length !== 1) {
    errors.push(
      "Locator must use exactly one semantic kind: role, label, placeholder, text, altText, title, or testId. CSS and XPath selectors are not supported.",
    );
    return errors;
  }
  const kind = kinds[0];
  const allowedKeys = LOCATOR_ALLOWED_KEYS[kind];
  for (const key of Object.keys(locator)) {
    if (!allowedKeys.includes(key)) {
      errors.push(
        `Locator property "${key}" is not allowed for ${kind}. CSS, XPath, and raw selectors are not supported.`,
      );
    }
  }
  if (kind === "role") {
    if (typeof locator.role !== "string" || !BROWSER_ROLES.includes(locator.role)) {
      errors.push("Locator role must be a supported accessible role such as textbox, button, link, or heading.");
    }
    if (locator.name !== undefined && !isNonEmptyText(locator.name)) {
      errors.push(`Locator name must be a non-empty string of ${MAX_LOCATOR_TEXT_LENGTH} characters or fewer.`);
    }
    if (locator.exact !== undefined && typeof locator.exact !== "boolean") {
      errors.push("Locator exact must be true or false.");
    }
    return errors;
  }
  if (!isNonEmptyText(locator[kind])) {
    errors.push(
      `Locator ${kind} must be a non-empty string of ${MAX_LOCATOR_TEXT_LENGTH} characters or fewer.`,
    );
  }
  if (locator.exact !== undefined && kind !== "testId" && typeof locator.exact !== "boolean") {
    errors.push("Locator exact must be true or false.");
  }
  return errors;
}

export function describeLocator(locator) {
  if (!isPlainObject(locator)) return "unknown locator";
  if (typeof locator.role === "string") {
    const name = typeof locator.name === "string" ? ` name=${JSON.stringify(locator.name)}` : "";
    const exact = locator.exact === true ? " exact" : "";
    return `role=${locator.role}${name}${exact}`;
  }
  for (const kind of ["label", "placeholder", "text", "altText", "title", "testId"]) {
    if (typeof locator[kind] === "string") {
      const exact = locator.exact === true ? " exact" : "";
      return `${kind}=${JSON.stringify(locator[kind])}${exact}`;
    }
  }
  return "unknown locator";
}

export function describeBrowserStep(step) {
  if (!isPlainObject(step)) return "unknown step";
  const action = step.action;
  switch (action) {
    case "goto":
      return `goto ${step.path}`;
    case "fill":
      return `fill ${describeLocator(step.locator)} = ${JSON.stringify(step.value)}${
        step.sensitive === true ? " (sensitive)" : ""
      }`;
    case "click":
      return `click ${describeLocator(step.locator)}`;
    case "select-option":
      return `select-option ${describeLocator(step.locator)} = ${JSON.stringify(step.values ?? [])}`;
    case "check":
      return `check ${describeLocator(step.locator)}`;
    case "uncheck":
      return `uncheck ${describeLocator(step.locator)}`;
    case "expect-visible":
      return `expect-visible ${describeLocator(step.locator)}`;
    case "expect-hidden":
      return `expect-hidden ${describeLocator(step.locator)}`;
    case "expect-text":
      return `expect-text ${describeLocator(step.locator)} ${
        step.exact === true ? "equals" : "contains"
      } ${JSON.stringify(step.text)}`;
    case "expect-value":
      return `expect-value ${describeLocator(step.locator)} = ${JSON.stringify(step.value)}`;
    case "expect-url":
      return `expect-url ${step.path}`;
    default:
      return typeof action === "string" ? action : "unknown step";
  }
}

function validateStepFields(step, errors) {
  const action = step.action;
  if (typeof action !== "string" || !BROWSER_ACTIONS.includes(action)) {
    errors.push(
      `Action must be one of: ${BROWSER_ACTIONS.join(", ")}. Arbitrary JavaScript, eval, scripts, uploads, and downloads are not supported.`,
    );
    return;
  }
  const allowedKeys = STEP_ALLOWED_KEYS[action];
  for (const key of Object.keys(step)) {
    if (!allowedKeys.includes(key)) {
      errors.push(`Property "${key}" is not allowed for action "${action}".`);
    }
  }
  if (action === "goto" || action === "expect-url") {
    const validation = validateLocalPath(step.path);
    if (!validation.valid) errors.push(validation.error);
    return;
  }
  if (action === "expect-value") {
    if (typeof step.value !== "string" || step.value.length > MAX_FILL_VALUE_LENGTH || step.value.includes("\0")) {
      errors.push(`Value must be a string of ${MAX_FILL_VALUE_LENGTH} characters or fewer without null bytes.`);
    }
  }
  const locatorErrors = validateBrowserLocator(step.locator);
  for (const error of locatorErrors) errors.push(error);
  if (action === "fill") {
    if (typeof step.value !== "string" || step.value.length > MAX_FILL_VALUE_LENGTH || step.value.includes("\0")) {
      errors.push(`Value must be a string of ${MAX_FILL_VALUE_LENGTH} characters or fewer without null bytes.`);
    }
    if (step.sensitive !== undefined && typeof step.sensitive !== "boolean") {
      errors.push("Property sensitive must be true or false.");
    }
  }
  if (action === "select-option") {
    if (
      !Array.isArray(step.values) ||
      step.values.length === 0 ||
      step.values.length > 10 ||
      step.values.some(
        (value) => typeof value !== "string" || value.length > MAX_LOCATOR_TEXT_LENGTH || value.includes("\0"),
      )
    ) {
      errors.push(
        `Values must be an array of 1 to 10 non-empty strings of ${MAX_LOCATOR_TEXT_LENGTH} characters or fewer.`,
      );
    }
  }
  if (action === "expect-text") {
    if (typeof step.text !== "string" || step.text.length === 0 || step.text.length > MAX_FILL_VALUE_LENGTH || step.text.includes("\0")) {
      errors.push(
        `Text must be a non-empty string of ${MAX_FILL_VALUE_LENGTH} characters or fewer without null bytes.`,
      );
    }
    if (step.exact !== undefined && typeof step.exact !== "boolean") {
      errors.push("Property exact must be true or false.");
    }
  }
}

export function validateBrowserRecipe(recipe) {
  const errors = [];
  if (!isPlainObject(recipe)) {
    return { valid: false, errors: ["Browser recipe must be a JSON object."] };
  }
  for (const key of Object.keys(recipe)) {
    if (key !== "steps") {
      errors.push(`Recipe property "${key}" is not allowed. A browser recipe contains only a steps array.`);
    }
  }
  if (!Array.isArray(recipe.steps)) {
    errors.push("Browser recipe must contain a steps array.");
    return { valid: false, errors };
  }
  if (recipe.steps.length === 0) {
    errors.push("Browser recipe must contain at least one step.");
    return { valid: false, errors };
  }
  if (recipe.steps.length > MAX_BROWSER_STEPS) {
    errors.push(`Browser recipe must contain ${MAX_BROWSER_STEPS} steps or fewer.`);
  }
  recipe.steps.forEach((step, index) => {
    if (!isPlainObject(step)) {
      errors.push(`steps[${index}] must be an object.`);
      return;
    }
    const stepErrors = [];
    validateStepFields(step, stepErrors);
    for (const error of stepErrors) errors.push(`steps[${index}]: ${error}`);
  });
  const firstStep = recipe.steps[0];
  if (!isPlainObject(firstStep) || firstStep.action !== "goto") {
    errors.push("The first browser recipe step must be goto with a local path.");
  }
  const hasAssertion = recipe.steps.some(
    (step) => isPlainObject(step) && isBrowserAssertion(step.action),
  );
  if (!hasAssertion) {
    errors.push("A browser recipe must include at least one direct assertion (expect-visible, expect-hidden, expect-text, expect-value, or expect-url).");
  }
  return { valid: errors.length === 0, errors };
}

export function validateBrowserPlanSection(section, { hasBrowserChecks = false } = {}) {
  const errors = [];
  if (section === undefined || section === null) {
    if (hasBrowserChecks) {
      errors.push("Browser checks require a browser section with a local baseUrl.");
    }
    return errors;
  }
  if (!isPlainObject(section)) {
    return ["browser must be an object."];
  }
  const allowedKeys = ["engine", "browser", "server", "baseUrl", "timeoutMs"];
  for (const key of Object.keys(section)) {
    if (!allowedKeys.includes(key)) {
      errors.push(`browser property "${key}" is not allowed.`);
    }
  }
  if (section.engine !== undefined && section.engine !== BROWSER_ENGINE) {
    errors.push(`browser.engine must be "${BROWSER_ENGINE}".`);
  }
  if (section.browser !== undefined && section.browser !== BROWSER_NAME) {
    errors.push(`browser.browser must be "${BROWSER_NAME}".`);
  }
  if (section.server !== undefined) {
    if (!isPlainObject(section.server)) {
      errors.push("browser.server must be an object.");
    } else {
      for (const key of Object.keys(section.server)) {
        if (key !== "mode" && key !== "readinessTimeoutMs") {
          errors.push(`browser.server property "${key}" is not allowed.`);
        }
      }
      if (!BROWSER_SERVER_MODES.includes(section.server.mode)) {
        errors.push('browser.server.mode must be "existing" or "managed".');
      }
      if (section.server.readinessTimeoutMs !== undefined) {
        if (
          !Number.isInteger(section.server.readinessTimeoutMs) ||
          section.server.readinessTimeoutMs < MIN_SERVER_READINESS_TIMEOUT_MS ||
          section.server.readinessTimeoutMs > MAX_SERVER_READINESS_TIMEOUT_MS
        ) {
          errors.push(
            `browser.server.readinessTimeoutMs must be an integer from ${MIN_SERVER_READINESS_TIMEOUT_MS} to ${MAX_SERVER_READINESS_TIMEOUT_MS}.`,
          );
        }
      }
    }
  }
  if (section.timeoutMs !== undefined) {
    if (
      !Number.isInteger(section.timeoutMs) ||
      section.timeoutMs < MIN_BROWSER_TIMEOUT_MS ||
      section.timeoutMs > MAX_BROWSER_TIMEOUT_MS
    ) {
      errors.push(
        `browser.timeoutMs must be an integer from ${MIN_BROWSER_TIMEOUT_MS} to ${MAX_BROWSER_TIMEOUT_MS}.`,
      );
    }
  }
  const hasBaseUrl = section.baseUrl !== undefined && section.baseUrl !== null;
  if (hasBaseUrl) {
    const baseValidation = validateLocalBaseUrl(section.baseUrl);
    if (!baseValidation.valid) {
      errors.push(`browser.baseUrl is not valid: ${baseValidation.error}`);
    }
  } else if (hasBrowserChecks) {
    errors.push(
      "browser.baseUrl must be a local base URL such as http://127.0.0.1:4173 when browser checks are mapped.",
    );
  }
  return errors;
}

export function validateBrowserCheckTimeout(timeoutMs) {
  if (timeoutMs === null || timeoutMs === undefined) return null;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_BROWSER_TIMEOUT_MS ||
    timeoutMs > MAX_BROWSER_TIMEOUT_MS
  ) {
    return `Timeout must be an integer from ${MIN_BROWSER_TIMEOUT_MS} to ${MAX_BROWSER_TIMEOUT_MS} ms.`;
  }
  return null;
}

export function isSensitiveLocator(locator) {
  if (!isPlainObject(locator)) return false;
  const values = [
    locator.name,
    locator.label,
    locator.placeholder,
    locator.text,
    locator.altText,
    locator.title,
    locator.testId,
  ].filter((value) => typeof value === "string");
  return values.some((value) => /password|passwd|passcode|passphrase/i.test(value));
}

export function isSensitiveFillStep(step) {
  if (!isPlainObject(step) || step.action !== "fill") return false;
  return step.sensitive === true || isSensitiveLocator(step.locator);
}

export function sanitizeRecipeForEvidence(recipe, sensitiveOrders = new Set()) {
  if (!isPlainObject(recipe) || !Array.isArray(recipe.steps)) return { steps: [] };
  const steps = recipe.steps.map((step, index) => {
    if (!isPlainObject(step)) return step;
    const order = index + 1;
    if (
      step.action === "fill" &&
      (sensitiveOrders.has(order) || isSensitiveFillStep(step))
    ) {
      return { ...step, value: "[REDACTED]", sensitive: true };
    }
    if (
      step.action === "expect-value" &&
      (sensitiveOrders.has(order) || isSensitiveLocator(step.locator))
    ) {
      return { ...step, value: "[REDACTED]" };
    }
    return {
      ...step,
      ...(isPlainObject(step.locator) ? { locator: { ...step.locator } } : {}),
      ...(Array.isArray(step.values) ? { values: [...step.values] } : {}),
    };
  });
  return { steps };
}

export function extractSyntheticData(recipe) {
  if (!isPlainObject(recipe) || !Array.isArray(recipe.steps)) return [];
  const data = [];
  recipe.steps.forEach((step, index) => {
    if (!isPlainObject(step)) return;
    const order = index + 1;
    if (step.action === "fill") {
      data.push({
        order,
        action: "fill",
        target: describeLocator(step.locator),
        value: step.value,
        sensitive: isSensitiveFillStep(step),
      });
    } else if (step.action === "select-option") {
      data.push({
        order,
        action: "select-option",
        target: describeLocator(step.locator),
        values: [...(step.values ?? [])],
        sensitive: false,
      });
    }
  });
  return data;
}
