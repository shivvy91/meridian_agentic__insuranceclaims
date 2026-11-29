/**
 * Read-only policy book over the synthetic SAMPLE_POLICIES.
 *
 * Lookup rules:
 *  - get(): policy number, trimmed and case-insensitive.
 *  - findByHolder(): holder email first (exact, case-insensitive); otherwise holder name, fuzzy
 *    (accent/punctuation-insensitive, token-order-insensitive, small typo tolerance). An ambiguous
 *    name (two equally good candidates) resolves to nothing rather than guessing the wrong insured.
 * Every result is a structured clone so callers cannot mutate the book.
 */
import { SAMPLE_POLICIES } from "@/data/policies";
import type { PolicyRepository } from "./agent";
import type { Policy } from "./types";

export function normalizePolicyNumber(policyNumber: string): string {
  return policyNumber.trim().toUpperCase();
}

/** Lowercase, strip diacritics and punctuation, collapse whitespace: "Tomás  O'Kafor" → "tomas okafor". */
export function normalizePersonName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

const MAX_NAME_EDIT_DISTANCE = 2;

/**
 * Similarity in [0, 1] between a queried name and a holder name (both normalized).
 * 1 = identical; 0.95 = same tokens in a different order; otherwise edit-distance based, 0 beyond tolerance.
 */
export function nameSimilarity(query: string, holder: string): number {
  if (!query || !holder) return 0;
  if (query === holder) return 1;
  const sortedTokens = (s: string) => s.split(" ").sort().join(" ");
  if (sortedTokens(query) === sortedTokens(holder)) return 0.95;
  const distance = levenshtein(query, holder);
  if (distance > MAX_NAME_EDIT_DISTANCE) return 0;
  return 0.9 - distance * 0.1;
}

export function createPolicyRepository(policies: readonly Policy[] = SAMPLE_POLICIES): PolicyRepository {
  const byNumber = new Map(policies.map((p) => [normalizePolicyNumber(p.policyNumber), p]));
  const clone = (p: Policy | undefined): Policy | undefined => (p ? structuredClone(p) : undefined);

  function findByEmail(email: string): Policy | undefined {
    const needle = email.trim().toLowerCase();
    if (!needle) return undefined;
    return policies.find((p) => p.holderEmail.trim().toLowerCase() === needle);
  }

  function findByName(name: string): Policy | undefined {
    const query = normalizePersonName(name);
    if (!query) return undefined;
    const scored = policies
      .map((p) => ({ policy: p, score: nameSimilarity(query, normalizePersonName(p.holderName)) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length === 0) return undefined;
    if (scored.length > 1 && scored[0].score === scored[1].score && scored[0].policy.holderName !== scored[1].policy.holderName) {
      return undefined;
    }
    return scored[0].policy;
  }

  return {
    async get(policyNumber) {
      return clone(byNumber.get(normalizePolicyNumber(policyNumber)));
    },
    async list() {
      return policies.map((p) => structuredClone(p));
    },
    async findByHolder(q) {
      const byEmail = q.email ? findByEmail(q.email) : undefined;
      if (byEmail) return clone(byEmail);
      return clone(q.name ? findByName(q.name) : undefined);
    },
  };
}
