export class IntegrationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
  }
}

export class IntegrationNotImplementedError extends IntegrationError {
  constructor(adapter, action) {
    super(`${adapter.name} integration does not support "${action}" yet.`, "INTEGRATION_NOT_IMPLEMENTED");
    this.integration = adapter.id;
    this.action = action;
  }
}

function notImplemented(action) {
  return async function notImplementedAction() {
    throw new IntegrationNotImplementedError(this, action);
  };
}

function defaultStatus() {
  return {
    id: this.id,
    name: this.name,
    implemented: this.implemented,
    installed: false,
    state: this.implemented ? "not-installed" : "not-implemented",
    message: this.implemented
      ? "The integration is not installed in this project."
      : "No integration is implemented for this agent yet.",
  };
}

export function createAdapter(definition = {}) {
  for (const field of ["id", "name"]) {
    if (typeof definition[field] !== "string" || !definition[field].trim()) {
      throw new IntegrationError(`Integration adapter needs a non-empty "${field}".`, "INVALID_ADAPTER");
    }
  }

  return {
    id: definition.id,
    name: definition.name,
    aliases: [...(definition.aliases ?? [])],
    description: definition.description ?? "",
    implemented: Boolean(definition.implemented),
    capabilities: Object.freeze({ ...(definition.capabilities ?? {}) }),
    activation: definition.activation ?? null,
    trustNote: definition.trustNote ?? null,
    status: definition.status ?? defaultStatus,
    install: definition.install ?? notImplemented("install"),
    remove: definition.remove ?? notImplemented("remove"),
    sendEvent: definition.sendEvent ?? notImplemented("sendEvent"),
  };
}
