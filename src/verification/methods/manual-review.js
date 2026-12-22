import { VERIFICATION_METHODS } from "../constants.js";

export const manualReviewMethod = {
  id: VERIFICATION_METHODS.MANUAL_REVIEW,
  name: "Manual review",
  async execute({ requirement, criterionIndex, criterionText, planRequirement, planCriterion }) {
    return {
      outcome: "manual-review",
      kind: "manual-review",
      summary: "Manual review is required. No automatic verdict was made.",
      data: {
        requirementId: requirement.id,
        criterionIndex,
        criterion: criterionText,
        reason: planCriterion.reason,
        verificationApproach: requirement.verificationApproach ?? null,
        unresolved: Array.isArray(planRequirement.unresolved) ? planRequirement.unresolved : [],
        checklist: [
          "Review this acceptance criterion by hand.",
          "Record direct evidence before you mark it as passed.",
          "Do not treat this manual-review record as proof.",
        ],
      },
    };
  },
};
