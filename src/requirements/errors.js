export class RequirementsError extends Error {
  constructor(message, code = "REQUIREMENTS_ERROR", options = {}) {
    super(message, options);
    this.name = "RequirementsError";
    this.code = code;
  }
}
