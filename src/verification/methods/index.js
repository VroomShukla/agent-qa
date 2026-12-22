import { VERIFICATION_METHODS } from "../constants.js";
import { fileInspectionMethod } from "./file-inspection.js";
import { manualReviewMethod } from "./manual-review.js";
import { projectTestsMethod } from "./project-tests.js";
import { browserMethod } from "./browser.js";

const methods = new Map([
  [fileInspectionMethod.id, fileInspectionMethod],
  [manualReviewMethod.id, manualReviewMethod],
  [projectTestsMethod.id, projectTestsMethod],
  [browserMethod.id, browserMethod],
]);

export function registerVerificationMethod(method) {
  if (!method || typeof method.id !== "string" || !method.id || typeof method.execute !== "function") {
    throw new Error("A verification method needs an id and an execute function.");
  }
  methods.set(method.id, method);
}

export function getVerificationMethod(id) {
  return methods.get(id) ?? null;
}

export function listVerificationMethods() {
  return [...methods.values()].map((method) => ({
    id: method.id,
    name: method.name ?? method.id,
  }));
}

export function supportedMethodIds() {
  return [
    VERIFICATION_METHODS.FILE_INSPECTION,
    VERIFICATION_METHODS.MANUAL_REVIEW,
    VERIFICATION_METHODS.PROJECT_TESTS,
    VERIFICATION_METHODS.BROWSER,
  ];
}
