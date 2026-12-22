import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRequirementScopeItems,
  classifyScopeItem,
  SCOPE_IMPACTS,
} from "../src/requirements/scope.js";
import { validateRequirementSet } from "../src/requirements/validate.js";
import { VERIFICATION_METHODS, VERDICTS } from "../src/verification/constants.js";
import { buildPlan } from "../src/verification/planner.js";
import {
  combineCheckOutcomes,
  evaluateRequirement,
} from "../src/verification/verdicts.js";

const taskId = "task-44444444-4444-4444-8444-444444444444";

function makeRequirement(id, description, acceptanceCriteria, extra = {}) {
  return {
    id,
    description,
    source: {
      type: "original-prompt",
      promptId: "prompt-original",
      followUpIndex: null,
      quote: "Build the requested feature.",
    },
    classification: "explicit",
    acceptanceCriteria,
    verificationApproach: "Inspect evidence and run mapped tests.",
    priority: "medium",
    assumptions: [],
    ambiguity: null,
    missingInformation: null,
    ...extra,
  };
}

function makeSet(requirements, extra = {}) {
  return {
    schemaVersion: 1,
    taskId,
    version: 1,
    project: { name: "Scope App", directory: "/tmp/scope-app" },
    extractedAt: "2026-12-21T11:00:00.000Z",
    provider: { id: "mock", name: "Mock AI", model: "mock-model" },
    status: "draft",
    approvedAt: null,
    requirements,
    ambiguities: [],
    unresolvedQuestions: [],
    conflicts: [],
    ...extra,
  };
}

function makePlan(set) {
  return buildPlan({
    runId: "run-scope",
    taskId,
    set,
    contentHash: "b".repeat(64),
    generatedAt: "2026-12-21T12:00:00.000Z",
  });
}

function passResult(index = 0, extra = {}) {
  return {
    index,
    criterion: `Criterion ${index + 1}.`,
    method: VERIFICATION_METHODS.FILE_INSPECTION,
    outcome: "pass",
    summary: "The file check passed.",
    evidenceIds: [`EV-${String(index + 1).padStart(4, "0")}`],
    checkIds: [`CHK-${String(index + 1).padStart(3, "0")}`],
    ...extra,
  };
}

function failResult(index = 1, extra = {}) {
  return {
    index,
    criterion: `Criterion ${index + 1}.`,
    method: VERIFICATION_METHODS.FILE_INSPECTION,
    outcome: "fail",
    summary: "The required file was not found.",
    evidenceIds: [`EV-${String(index + 1).padStart(4, "0")}`],
    checkIds: [`CHK-${String(index + 1).padStart(3, "0")}`],
    ...extra,
  };
}

function evaluate(set, planRequirement, criteriaResults) {
  return evaluateRequirement({
    requirement: set.requirements.find((item) => item.id === planRequirement.requirementId),
    planRequirement,
    criteriaResults,
    requirementSet: set,
  });
}

test("all criteria passing with only non-blocking missing information gives PASS", () => {
  const set = makeSet([
    makeRequirement(
      "REQ-STYLE",
      "The login page shows email and password fields.",
      ["The file `README.md` exists."],
      { missingInformation: "Exact styling details are not specified." },
    ),
    makeRequirement(
      "REQ-VALIDATION",
      "The login page explains optional validation rules.",
      ["The file `README.md` exists."],
      { missingInformation: "Optional validation rules are not specified." },
    ),
  ]);
  const plan = makePlan(set);
  const byId = Object.fromEntries(plan.requirements.map((entry) => [entry.requirementId, entry]));

  assert.equal(classifyScopeItem({
    text: "Exact styling details are not specified.",
    kind: "missing-information",
  }).impact, SCOPE_IMPACTS.NON_BLOCKING);
  assert.equal(classifyScopeItem({
    text: "Optional validation rules are not specified.",
    kind: "missing-information",
  }).impact, SCOPE_IMPACTS.NON_BLOCKING);
  assert.equal(classifyScopeItem({
    text: "Validation rules are not specified.",
    kind: "missing-information",
  }).impact, SCOPE_IMPACTS.NON_BLOCKING);
  assert.equal(classifyScopeItem({
    text: "The password reset destination is not specified.",
    kind: "ambiguity",
  }).impact, SCOPE_IMPACTS.BLOCKING);
  assert.equal(classifyScopeItem({
    text: "Use green or blue for the button?",
    kind: "conflict",
  }).impact, SCOPE_IMPACTS.BLOCKING);
  assert.deepEqual(
    classifyScopeItem({
      text: "Exact font is not specified.",
      kind: "ambiguity",
      impact: "blocking",
    }),
    { impact: SCOPE_IMPACTS.BLOCKING, classification: "recorded" },
  );

  for (const requirementId of ["REQ-STYLE", "REQ-VALIDATION"]) {
    const planRequirement = byId[requirementId];
    assert.equal(planRequirement.criteria[0].method, VERIFICATION_METHODS.FILE_INSPECTION);
    assert.equal(planRequirement.unresolvedItems.length, 1);
    assert.equal(planRequirement.unresolvedItems[0].impact, SCOPE_IMPACTS.NON_BLOCKING);
    assert.equal(planRequirement.unresolvedItems[0].material, false);
    assert.equal(planRequirement.unresolvedItems[0].classification, "inferred");

    const verdict = evaluate(set, planRequirement, [passResult(0)]);
    assert.equal(verdict.verdict, VERDICTS.PASS);
    assert.equal(verdict.criteria[0].outcome, "pass");
    assert.equal(verdict.scope.allCriteriaVerified, true);
    assert.equal(verdict.scope.criteriaStatus, "verified");
    assert.equal(verdict.scope.verifiedCriteria.length, 1);
    assert.equal(verdict.scope.unresolvedScopeQuestions.length, 0);
    assert.equal(verdict.scope.nonBlockingInformation.length, 1);
    assert.equal(verdict.scope.nonBlockingInformation[0].material, false);
    assert.match(
      verdict.explanation,
      /Direct file-inspection evidence satisfies every acceptance criterion/,
    );
    assert.match(verdict.explanation, /Non-blocking missing information is recorded separately/);
    assert.doesNotMatch(verdict.explanation, /unverified|contradicts/i);
  }
});

test("all criteria passing with a material unresolved ambiguity gives NEEDS REVIEW", () => {
  const set = makeSet([
    makeRequirement(
      "REQ-RESET",
      "The login page offers password reset.",
      ["The password reset link is visible."],
      { ambiguity: "The password reset destination and behavior are not specified." },
    ),
  ]);
  const plan = makePlan(set);
  const planRequirement = plan.requirements[0];
  assert.equal(planRequirement.criteria[0].method, VERIFICATION_METHODS.MANUAL_REVIEW);
  assert.match(planRequirement.criteria[0].reason, /unresolved ambiguity/i);
  assert.equal(planRequirement.unresolvedItems[0].impact, SCOPE_IMPACTS.BLOCKING);
  assert.equal(planRequirement.unresolvedItems[0].material, true);

  const verdict = evaluate(set, planRequirement, [passResult(0)]);
  assert.equal(verdict.verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdict.criteria[0].outcome, "pass");
  assert.equal(verdict.scope.allCriteriaVerified, true);
  assert.equal(verdict.scope.verifiedCriteria.length, 1);
  assert.equal(verdict.scope.unresolvedScopeQuestions.length, 1);
  assert.match(verdict.scope.unresolvedScopeQuestions[0].text, /password reset destination/i);
  assert.match(
    verdict.explanation,
    /All acceptance criteria have direct passing evidence/,
  );
  assert.match(verdict.explanation, /material scope questions are unresolved/);
  assert.match(verdict.explanation, /password reset destination/i);
  assert.doesNotMatch(verdict.explanation, /failed|contradicts|unverified/i);
});

test("a failed criterion stays FAIL and passing criteria keep their PASS outcome", () => {
  const set = makeSet([
    makeRequirement(
      "REQ-MIXED",
      "The page has two required file facts.",
      ["The file `README.md` exists.", "The file `missing.txt` exists."],
      { missingInformation: "Exact styling details are not specified." },
    ),
  ]);
  const plan = makePlan(set);
  const planRequirement = plan.requirements[0];

  const verdict = evaluate(set, planRequirement, [passResult(0), failResult(1)]);
  assert.equal(verdict.verdict, VERDICTS.FAIL);
  assert.equal(verdict.criteria[0].outcome, "pass");
  assert.equal(verdict.criteria[1].outcome, "fail");
  assert.equal(verdict.scope.allCriteriaVerified, false);
  assert.equal(verdict.scope.criteriaStatus, "partially-verified");
  assert.equal(verdict.scope.verifiedCriteria.length, 1);
  assert.match(verdict.explanation, /Direct evidence contradicts at least one acceptance criterion/);
  assert.match(verdict.explanation, /The required file was not found/);
  assert.doesNotMatch(verdict.explanation, /The file check passed/);
  assert.equal(verdict.scope.nonBlockingInformation.length, 1);
});

test("incomplete test coverage keeps NEEDS REVIEW and reports only verified criteria", () => {
  const set = makeSet([
    makeRequirement(
      "REQ-INCOMPLETE",
      "The login page has a verified fact and a runtime behavior.",
      ["The file `README.md` exists.", "The login page works in a browser."],
      { missingInformation: "Exact styling details are not specified." },
    ),
  ]);
  const plan = makePlan(set);
  const planRequirement = plan.requirements[0];
  assert.equal(planRequirement.criteria[0].method, VERIFICATION_METHODS.FILE_INSPECTION);
  assert.equal(planRequirement.criteria[1].method, VERIFICATION_METHODS.MANUAL_REVIEW);

  const manualResult = {
    index: 1,
    criterion: "The login page works in a browser.",
    method: VERIFICATION_METHODS.MANUAL_REVIEW,
    outcome: "manual-review",
    summary: "Manual review is required. No automatic verdict was made.",
    evidenceIds: ["EV-0003"],
    checkIds: [],
  };
  const verdict = evaluate(set, planRequirement, [passResult(0), manualResult]);
  assert.equal(verdict.verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(verdict.criteria[0].outcome, "pass");
  assert.equal(verdict.criteria[1].outcome, "manual-review");
  assert.equal(verdict.scope.allCriteriaVerified, false);
  assert.equal(verdict.scope.criteriaStatus, "partially-verified");
  assert.equal(verdict.scope.verifiedCriteria.length, 1);
  assert.equal(verdict.scope.verifiedCriteria[0].index, 0);
  assert.match(verdict.explanation, /Evidence is incomplete or needs human review/);
  assert.match(verdict.explanation, /Manual review is required/);
});

test("conflicting evidence keeps FAIL precedence and unresolved conflicts do not pass", () => {
  assert.equal(combineCheckOutcomes([{ outcome: "pass" }, { outcome: "fail" }]), "fail");
  assert.equal(combineCheckOutcomes([{ outcome: "pass" }, { outcome: "inconclusive" }]), "inconclusive");

  const evidenceSet = makeSet([
    makeRequirement(
      "REQ-CONFLICT-EVIDENCE",
      "The page has conflicting facts.",
      ["The file `README.md` exists.", "The file `missing.txt` exists."],
      { missingInformation: "Exact styling details are not specified." },
    ),
  ]);
  const evidencePlan = makePlan(evidenceSet);
  const evidenceVerdict = evaluate(evidenceSet, evidencePlan.requirements[0], [
    passResult(0),
    failResult(1, { summary: "Conflicting evidence: the required file was not found." }),
  ]);
  assert.equal(evidenceVerdict.verdict, VERDICTS.FAIL);
  assert.equal(evidenceVerdict.criteria[0].outcome, "pass");
  assert.equal(evidenceVerdict.criteria[1].outcome, "fail");
  assert.match(evidenceVerdict.explanation, /Conflicting evidence/);
  assert.doesNotMatch(evidenceVerdict.explanation, /The file check passed/);

  const conflictSet = makeSet(
    [
      makeRequirement(
        "REQ-CONFLICT-SCOPE",
        "The primary button is green.",
        ["The primary button is green."],
      ),
    ],
    {
      conflicts: [
        {
          id: "CONFLICT-001",
          description: "The original prompt asks for blue. The follow-up asks for green.",
          originalSource: {
            type: "original-prompt",
            promptId: "prompt-original",
            followUpIndex: null,
            quote: "Use blue.",
          },
          followUpSource: {
            type: "follow-up",
            promptId: "prompt-followup",
            followUpIndex: 1,
            quote: "Use green.",
          },
          relatedRequirementIds: ["REQ-CONFLICT-SCOPE"],
          question: "Should the primary button be blue or green?",
        },
      ],
    },
  );
  const conflictPlan = makePlan(conflictSet);
  const conflictVerdict = evaluate(conflictSet, conflictPlan.requirements[0], [passResult(0)]);
  assert.equal(conflictVerdict.verdict, VERDICTS.NEEDS_REVIEW);
  assert.equal(conflictVerdict.criteria[0].outcome, "pass");
  assert.equal(conflictVerdict.scope.allCriteriaVerified, true);
  assert.equal(conflictVerdict.scope.unresolvedScopeQuestions.length, 1);
  assert.equal(conflictVerdict.scope.unresolvedScopeQuestions[0].kind, "conflict");
  assert.equal(conflictVerdict.scope.unresolvedScopeQuestions[0].impact, "blocking");
  assert.match(conflictVerdict.explanation, /material scope questions are unresolved/);
});

test("scope impact fields are optional for old sets and validated when present", () => {
  const baseRequirement = makeRequirement(
    "REQ-SCHEMA",
    "The page has a button.",
    ["The button is visible."],
    {
      ambiguity: "The exact button color is not specified.",
      ambiguityImpact: "non-blocking",
      missingInformation: "Optional validation rules are not specified.",
      missingInformationImpact: null,
    },
  );
  const set = makeSet([baseRequirement], {
    ambiguities: [
      {
        id: "AMB-1",
        description: "Color is vague.",
        source: {
          type: "original-prompt",
          promptId: "prompt-original",
          followUpIndex: null,
          quote: "Build the requested feature.",
        },
        relatedRequirementIds: ["REQ-SCHEMA"],
        question: "What color should the button be?",
        impact: "blocking",
      },
    ],
  });
  assert.equal(validateRequirementSet(set).valid, true);

  const scopeItems = buildRequirementScopeItems(set, set.requirements[0]);
  assert.equal(scopeItems.length, 3);
  assert.equal(scopeItems[0].impact, "non-blocking");
  assert.equal(scopeItems[0].classification, "recorded");
  assert.equal(scopeItems[1].kind, "missing-information");
  assert.equal(scopeItems[1].impact, "non-blocking");
  assert.equal(scopeItems[1].classification, "inferred");
  assert.equal(scopeItems[2].impact, "blocking");
  assert.equal(scopeItems[2].classification, "recorded");

  const oldSet = makeSet([
    makeRequirement(
      "REQ-OLD",
      "The page has a button.",
      ["The button is visible."],
      { ambiguity: "The exact button color is not specified." },
    ),
  ]);
  assert.equal(validateRequirementSet(oldSet).valid, true);

  const invalidRequirement = structuredClone(set);
  invalidRequirement.requirements[0].ambiguityImpact = "maybe";
  const invalidRequirementValidation = validateRequirementSet(invalidRequirement);
  assert.equal(invalidRequirementValidation.valid, false);
  assert.match(invalidRequirementValidation.errors.join(" "), /ambiguityImpact/);

  const invalidItem = structuredClone(set);
  invalidItem.ambiguities[0].impact = "low";
  const invalidItemValidation = validateRequirementSet(invalidItem);
  assert.equal(invalidItemValidation.valid, false);
  assert.match(invalidItemValidation.errors.join(" "), /impact/);
});
