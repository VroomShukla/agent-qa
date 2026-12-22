export const VERIFICATION_METHODS = Object.freeze({
  FILE_INSPECTION: "file-inspection",
  MANUAL_REVIEW: "manual-review",
  PROJECT_TESTS: "project-tests",
  BROWSER: "browser",
});

export const VERDICTS = Object.freeze({
  PASS: "PASS",
  FAIL: "FAIL",
  NEEDS_REVIEW: "NEEDS REVIEW",
  NOT_TESTED: "NOT TESTED",
});

export const VERIFICATION_RUN_STATUS = Object.freeze({
  PLANNED: "planned",
  COMPLETED: "completed",
});

export const VERIFICATION_SCHEMA_VERSION = 1;
