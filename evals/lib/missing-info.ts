/**
 * Maps intake's claimant-facing "missing information" sentences onto the canonical MissingInfoKey vocabulary.
 *
 * Intake phrases each gap as a request ("Police report number (theft and vandalism losses must be reported…)").
 * Labels must not depend on that wording — or on a model rewording it — so the scorer classifies each sentence:
 * the request's opening phrase decides first (it names the topic; later clauses may mention other documents,
 * e.g. "Proof of ownership … (receipts, photos, serial numbers)"), then keyword patterns as a fallback.
 * Unrecognized requests map to nothing (they are not penalized; labels are a required subset).
 */
import type { MissingInfoKey } from "./types";

type Rule = readonly [key: MissingInfoKey, pattern: RegExp];

/** Topic named at the start of the request. Order matters only between overlapping openings. */
const OPENING_RULES: readonly Rule[] = [
  ["policy_number", /^policy number\b/i],
  ["loss_date", /^(?:the )?(?:date|day|time) of (?:the )?loss\b|^loss date\b/i],
  ["loss_amount", /^(?:the )?estimated amount\b|^(?:the )?(?:loss )?amount\b/i],
  ["contact", /^a (?:phone number|telephone number|email address)\b/i],
  ["photos", /^photos?\b|^pictures?\b/i],
  ["estimate", /^a (?:written )?(?:repair )?estimate\b|^(?:written )?repair estimate\b|^an? invoice\b/i],
  ["police_report", /^(?:a )?police report\b/i],
  ["proof_of_ownership", /^proof of (?:ownership|purchase)\b/i],
  ["proof_of_loss", /^(?:a )?(?:signed |sworn )?proof of loss\b/i],
];

/** Keyword fallback, most specific first. */
const KEYWORD_RULES: readonly Rule[] = [
  ["policy_number", /\bpolicy number\b/i],
  ["proof_of_loss", /\bproof of loss\b/i],
  ["proof_of_ownership", /\bproof of (?:ownership|purchase)\b|\breceipts?\b|\bappraisals?\b|\bserial numbers?\b/i],
  ["police_report", /\bpolice\b/i],
  ["loss_date", /\b(?:date|day|time) of (?:the )?loss\b|\bloss date\b|\bwhen (?:the|it) (?:loss|theft|damage) (?:occurred|happened)\b/i],
  ["loss_amount", /\bamount of the loss\b|\bloss amount\b|\bhow much\b/i],
  ["contact", /\bphone number\b|\bemail address\b|\bcontact (?:details|information)\b/i],
  ["photos", /\bphotos?\b|\bpictures?\b/i],
  ["estimate", /\bestimate\b|\binvoice\b/i],
];

export function classifyMissingInfo(request: string): MissingInfoKey | undefined {
  const text = request.trim();
  for (const [key, re] of OPENING_RULES) if (re.test(text)) return key;
  for (const [key, re] of KEYWORD_RULES) if (re.test(text)) return key;
  return undefined;
}

/** Distinct keys for a list of requests, in first-seen order. */
export function missingInfoKeys(requests: readonly string[]): MissingInfoKey[] {
  const out: MissingInfoKey[] = [];
  for (const r of requests) {
    const key = classifyMissingInfo(r);
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}
