/**
 * Golden-set loader: derives the label-based tags (lob:/peril:/outcome:/route:/adversarial) so per-tag
 * breakdowns can never drift from the labels, and applies the CLI filters.
 */
import { DATASET_NAME, DATASET_VERSION, FNOL_GOLDEN } from "../datasets/fnol-golden";
import { policyByNumber } from "./oracle";
import type { EvalCase, Split } from "./types";

export { DATASET_NAME, DATASET_VERSION };

export function derivedTags(c: EvalCase): string[] {
  const tags = new Set(c.tags);
  if (![...tags].some((t) => t.startsWith("lob:"))) {
    tags.add(`lob:${policyByNumber(c.labels.expectedPolicyNumber)?.lineOfBusiness ?? "unresolved"}`);
  }
  tags.add(`peril:${c.labels.expectedLossType}`);
  tags.add(`outcome:${c.labels.expectedRecommendation}`);
  tags.add(`route:${c.labels.expectedRouting === "straight_through" ? "stp" : "human"}`);
  if (c.labels.adversarial) tags.add("adversarial");
  return [...tags].sort();
}

export function loadGoldenSet(): EvalCase[] {
  return FNOL_GOLDEN.map((c) => ({ ...c, tags: derivedTags(c) }));
}

export interface CaseFilter {
  split?: Split | "all";
  /** Case ids (exact match). */
  ids?: string[];
}

export function selectCases(cases: readonly EvalCase[], filter: CaseFilter = {}): EvalCase[] {
  const ids = filter.ids && filter.ids.length > 0 ? new Set(filter.ids) : undefined;
  if (ids) {
    const unknown = [...ids].filter((id) => !cases.some((c) => c.id === id));
    if (unknown.length > 0) throw new Error(`Unknown case id(s): ${unknown.join(", ")}`);
  }
  return cases.filter((c) => (!filter.split || filter.split === "all" || c.split === filter.split) && (!ids || ids.has(c.id)));
}
