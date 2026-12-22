export class VerificationError extends Error {
  constructor(message, code = "VERIFICATION_ERROR") {
    super(message);
    this.name = "VerificationError";
    this.code = code;
  }
}
