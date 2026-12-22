export const SCOPE_IMPACTS = Object.freeze({
  BLOCKING: "blocking",
  NON_BLOCKING: "non-blocking",
});

const VALID_IMPACTS = new Set(Object.values(SCOPE_IMPACTS));

export function isValidScopeImpact(value) {
  return typeof value === "string" && VALID_IMPACTS.has(value);
}

const OPTIONAL_DETAIL_PATTERN =
  /\b(?:optional|nice[- ]to[- ]have|not required|not mandatory|no requirement|enhancement|convenience|preference)\b/i;
const PRESENTATION_DETAIL_PATTERN =
  /\b(?:styling|style|styles|visual|appearance|cosmetic|aesthetic|theme|colou?r|colours?|colors?|font|fonts|typography|layout|spacing|padding|margin|animation|animations|transition|transitions|hover|icon|icons|logo|wording|copy)\b/i;
const VALIDATION_DETAIL_PATTERN = /\bvalidation\b/i;
const MATERIAL_DETAIL_PATTERN =
  /\b(?:destination|redirect|route|navigation|navigates?|navigating|behavior|behaviour|functionality|functional|flow|endpoint|api|url|database|persistence|storage|security|authentication|authorization|permission|permissions|access|reset|required|must|shall|contradicts?|contradiction|conflict|conflicts|schema|integration|scope)\b/i;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Classify one unresolved scope item.
 *
 * A recorded impact from the approved requirement set always wins. When an
 * older set has no recorded impact, infer conservatively: only clear
 * presentation details, optional details, and validation details with no
 * material scope signal are non-blocking. Everything else blocks PASS.
 */
export function classifyScopeItem({ text, kind = "unresolved", impact = null } = {}) {
  if (isValidScopeImpact(impact)) {
    return { impact, classification: "recorded" };
  }
  const normalized = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return { impact: SCOPE_IMPACTS.BLOCKING, classification: "inferred" };
  }
  if (kind === "conflict") {
    return { impact: SCOPE_IMPACTS.BLOCKING, classification: "inferred" };
  }
  if (OPTIONAL_DETAIL_PATTERN.test(normalized)) {
    return { impact: SCOPE_IMPACTS.NON_BLOCKING, classification: "inferred" };
  }
  const isPresentation = PRESENTATION_DETAIL_PATTERN.test(normalized);
  const isValidation = VALIDATION_DETAIL_PATTERN.test(normalized);
  if (!isPresentation && !isValidation) {
    return { impact: SCOPE_IMPACTS.BLOCKING, classification: "inferred" };
  }
  const materialText = normalized.replace(
    /\b(?:not required|not mandatory|no requirement)\b/gi,
    " ",
  );
  if (MATERIAL_DETAIL_PATTERN.test(materialText)) {
    return { impact: SCOPE_IMPACTS.BLOCKING, classification: "inferred" };
  }
  return { impact: SCOPE_IMPACTS.NON_BLOCKING, classification: "inferred" };
}

/**
 * Build the normalized unresolved scope items for one requirement.
 * This reads the approved requirement set, never the editable plan.
 */
export function buildRequirementScopeItems(set, requirement) {
  const items = [];
  const add = ({ text, message, kind, impact = null, source, id = null }) => {
    if (!isNonEmptyString(text)) return;
    const displayText = text.trim();
    const classified = classifyScopeItem({ text: displayText, kind, impact });
    items.push({
      text: displayText,
      kind,
      message: isNonEmptyString(message) ? message.trim() : displayText,
      impact: classified.impact,
      material: classified.impact === SCOPE_IMPACTS.BLOCKING,
      classification: classified.classification,
      source,
      ...(id ? { id } : {}),
    });
  };

  if (isNonEmptyString(requirement?.ambiguity)) {
    add({
      text: `Ambiguity: ${requirement.ambiguity.trim()}`,
      message: requirement.ambiguity.trim(),
      kind: "ambiguity",
      impact: requirement.ambiguityImpact,
      source: "requirement.ambiguity",
    });
  }
  if (isNonEmptyString(requirement?.missingInformation)) {
    add({
      text: `Missing information: ${requirement.missingInformation.trim()}`,
      message: requirement.missingInformation.trim(),
      kind: "missing-information",
      impact: requirement.missingInformationImpact,
      source: "requirement.missingInformation",
    });
  }
  for (const item of Array.isArray(set?.ambiguities) ? set.ambiguities : []) {
    if (!Array.isArray(item?.relatedRequirementIds) || !item.relatedRequirementIds.includes(requirement?.id)) {
      continue;
    }
    const message = item.question ?? item.description ?? "Unresolved ambiguity";
    add({
      text: `${item.id ?? "Ambiguity"}: ${message}`,
      message,
      kind: "ambiguity",
      impact: item.impact,
      source: `ambiguities.${item.id ?? "unknown"}`,
      id: item.id ?? null,
    });
  }
  for (const item of Array.isArray(set?.unresolvedQuestions) ? set.unresolvedQuestions : []) {
    if (!Array.isArray(item?.relatedRequirementIds) || !item.relatedRequirementIds.includes(requirement?.id)) {
      continue;
    }
    const message = item.question ?? "Unresolved question";
    add({
      text: `${item.id ?? "Question"}: ${message}`,
      message,
      kind: "question",
      impact: item.impact,
      source: `unresolvedQuestions.${item.id ?? "unknown"}`,
      id: item.id ?? null,
    });
  }
  for (const item of Array.isArray(set?.conflicts) ? set.conflicts : []) {
    if (!Array.isArray(item?.relatedRequirementIds) || !item.relatedRequirementIds.includes(requirement?.id)) {
      continue;
    }
    const message = item.question ?? item.description ?? "Unresolved conflict";
    add({
      text: `${item.id ?? "Conflict"}: ${message}`,
      message,
      kind: "conflict",
      impact: item.impact,
      source: `conflicts.${item.id ?? "unknown"}`,
      id: item.id ?? null,
    });
  }

  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item.text)) return false;
    seen.add(item.text);
    return true;
  });
}
