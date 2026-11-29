/**
 * Deterministic FNOL text extraction for the Submission (intake) agent.
 *
 * This is the agent's offline engine (the LLM `simulate` path) and the backfill for any field the model leaves
 * empty. Everything here is a pure function over text so it is cheap to unit-test and stable across runs.
 * The verification agent reuses the narrative detectors (forced entry, receipts, amounts) for its rules.
 */
import type { Attachment, AttachmentKind, Cents, FnolSubmission, ISODate, LineOfBusiness } from "@/core/types";

/* ───────────────────────────── Vocabulary ───────────────────────────── */

export const LOSS_TYPES = ["collision", "water_damage", "theft", "fire", "wind_hail", "vandalism", "glass", "other"] as const;
export type LossType = (typeof LOSS_TYPES)[number];

export const ITEM_CATEGORIES = ["vehicle", "dwelling", "jewelry", "electronics", "personal_property", "other"] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const LOSS_TYPE_LABELS: Record<LossType, string> = {
  collision: "Collision",
  water_damage: "Water damage",
  theft: "Theft",
  fire: "Fire",
  wind_hail: "Wind/hail",
  vandalism: "Vandalism",
  glass: "Glass breakage",
  other: "Other",
};

const PHYSICAL_DAMAGE_TYPES: ReadonlySet<string> = new Set(["collision", "water_damage", "fire", "wind_hail", "vandalism", "glass"]);

/** Loss types where the insured property itself is damaged (photos + repair estimate are the natural proof). */
export function isPhysicalDamage(lossType: string): boolean {
  return PHYSICAL_DAMAGE_TYPES.has(lossType);
}

export function isLossType(value: string): value is LossType {
  return (LOSS_TYPES as readonly string[]).includes(value);
}

export function isItemCategory(value: string): value is ItemCategory {
  return (ITEM_CATEGORIES as readonly string[]).includes(value);
}

/* ───────────────────────────── Dates (UTC day math) ───────────────────────────── */

const DAY_MS = 86_400_000;

/** "2026-11-27T10:00:00Z" | "2026-11-27" → "2026-11-27" (UTC calendar day), or undefined if unparseable. */
export function toDay(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined;
}

export function shiftDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days from `fromDay` to `toDayStr` (negative when `toDayStr` is earlier). */
export function daysBetween(fromDay: string, toDayStr: string): number {
  return Math.round((Date.parse(`${toDayStr}T00:00:00.000Z`) - Date.parse(`${fromDay}T00:00:00.000Z`)) / DAY_MS);
}

/**
 * A loss date known only to the day is stored at 12:00 UTC so it renders as the same calendar day in every
 * US time zone (midnight UTC would display as the previous evening in the Americas).
 */
export function dayToIso(day: string): ISODate {
  return `${day}T12:00:00.000Z`;
}

function validDay(y: number, m: number, d: number): string | undefined {
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  return dt.toISOString().slice(0, 10);
}

/* ───────────────────────────── Loss type ───────────────────────────── */

type Cause = Exclude<LossType, "other">;
type Cue = readonly [pattern: RegExp, weight: number];

/** A cue of this weight names the cause outright ("rear-ended", "burst", "stolen"). */
const STRONG_CUE = 3;

/**
 * Cues are matched against folded text (lowercase, diacritics removed — see foldText), so Spanish cues are
 * written without accents ("chocó" → "choco", "colisión" → "colision", "inundación" → "inundacion").
 */
const CAUSE_CUES: Record<Cause, readonly Cue[]> = {
  theft: [
    [/\b(?:stolen|stole|steal(?:s|ing)?|theft|thie(?:f|ves)|burglar(?:y|ies|ized|ised)?|burgled|robbed|robbery|mugged|break-?in|broke in(?:to)?|broken into)\b/, 3],
    [/\bsomeone (?:came|got|broke|went) in(?:to)?\b/, 3],
    [
      /\btook (?:(?:my|our|the|his|her|their|some|all)\s+)?(?:[a-z]+\s+){0,2}?(?:jewel(?:le)?ry|watch(?:es)?|laptops?|wallets?|purses?|bags?|cash|tvs?|televisions?|bikes?|bicycles?|rings?|bracelets?|necklaces?|phones?|tools?|electronics)\b/,
      3,
    ],
    [/\bforced entry\b/, 2],
    // Spanish: robo / robaron / se robó / hurto / ladrón / asalto
    [/\b(?:robo|robos|robaron|robado|robada|robados|robadas|hurto|hurtaron|ladron|ladrones|asalto|asaltaron)\b/, 3],
  ],
  fire: [
    [/\b(?:fire|wildfire|blaze|flames?|arson)\b/, 3],
    [/\bsmoke\b/, 2],
    [/\b(?:burn(?:ed|t|ing)?|scorch(?:ed)?|charred)\b/, 2],
    // Spanish: incendio / fuego / llamas / se quemó / humo
    [/\b(?:incendio|incendios|fuego|llamas|se quemo|se quemaron|quemado|quemada)\b/, 3],
    [/\bhumo\b/, 2],
  ],
  wind_hail: [
    [/\bhail(?:storm|stones?)?s?\b/, 3],
    [/\b(?:tornado|hurricane|derecho|microburst|windstorm)\b/, 3],
    [/\bwinds?\b/, 2],
    [/\bstorms?\b/, 2],
    [/\btree (?:fell|limb|branch)|\b(?:limb|branch) fell\b/, 2],
    // Spanish: granizo / huracán / tornado / viento / tormenta
    [/\b(?:granizo|granizada|huracan)\b/, 3],
    [/\b(?:viento|vientos|tormenta|tormentas)\b/, 2],
  ],
  water_damage: [
    [/\bburst\b/, 3],
    [/\b(?:supply|water) line\b/, 3],
    [/\bleak(?:s|ed|ing|age)?\b/, 3],
    [/\bwater heater\b/, 3],
    [/\bflood(?:s|ed|ing)?\b/, 3],
    // Storm surge / tidal water is water (flood), not wind — even though a storm drove it.
    [/\bstorm[- ]surge\b|\btidal (?:surge|water|flood(?:ing)?)\b/, 3],
    [/\bpipes?\b/, 2],
    [/\b(?:seep(?:age|ed|ing)?|overflow(?:ed|ing)?|plumbing)\b/, 2],
    [/\b(?:soaked|drenched|waterlogged|saturated)\b/, 2],
    [/\bwater\b/, 1],
    // Spanish: inundación / fuga / tubería / filtración / agua
    [/\b(?:inundacion|inundaciones|inundo|inundado|inundada|fuga de agua|filtracion|goteras?)\b/, 3],
    [/\b(?:tuberias?|tubos?|canerias?)\b/, 2],
    [/\bagua\b/, 1],
  ],
  vandalism: [
    [/\b(?:vandal(?:s|ism|ized|ised)?|graffiti|keyed|slashed|spray[- ]?painted|malicious mischief)\b/, 3],
    [/\begged\b/, 2],
    [/\bsmashed\b/, 1],
    // Spanish: vandalismo / vándalos / grafiti / rayaron
    [/\b(?:vandalismo|vandalos|vandalizaron|vandalizado|vandalizada|grafiti|grafitis|rayaron)\b/, 3],
  ],
  collision: [
    [/\b(?:rear[- ]?ended|collision|collided|crash(?:ed|es)?|t-?boned|fender[- ]?bender|sideswiped?|head-?on|rolled over|rollover)\b/, 3],
    [/\baccident\b/, 2],
    [/\b(?:hit|struck|ran into|backed into|rammed)\b/, 1],
    // Spanish: choque / me chocó / chocaron / colisión / accidente
    [/\b(?:choque|choco|chocaron|chocamos|chocado|chocada|colision|colisiono|colisionaron)\b/, 3],
    [/\baccidente\b/, 2],
  ],
  glass: [
    [/\b(?:windshield|windscreen)s?\b/, 2],
    [/\bglass\b/, 2],
    [/\b(?:chip(?:ped)?|crack(?:ed)?)\b/, 1],
    // Spanish: parabrisas / vidrio / cristal
    [/\b(?:parabrisas|vidrio|vidrios|cristal)\b/, 2],
  ],
};

/** Tie-break order: the more specific / higher-severity cause wins. */
const CAUSE_PRIORITY: readonly Cause[] = ["theft", "fire", "wind_hail", "water_damage", "vandalism", "collision", "glass"];

/** Phrases that contain a cause keyword but say nothing about the cause of loss. */
const NEUTRAL_PHRASES = /\bfire (?:department|dept|truck|station|hydrant|marshal's office)\b|\bbomberos\b/g;

/** Lowercase with diacritics removed ("Chocó" → "choco"), for cue matching only. */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/**
 * Typo tolerance: distinctive cue words matched within one edit (substitution, insertion, deletion or adjacent
 * transposition), e.g. "rear-endded" → "rear-ended", "stolne" → "stolen", "vandalised" → "vandalized".
 * Deliberately conservative — only long, distinctive words (≥ 6 letters, same first letter); words that sit one
 * edit from an ordinary English word ("crashed"/"crushed", "robbed"/"rubbed", "flooded"/"floored",
 * "leaking"/"leaning", "burned"/"turned") are left out so a correctly spelled word is never re-read as a cause.
 */
const FUZZY_CUES: readonly (readonly [word: string, cause: Cause, weight: number])[] = [
  ["rear-ended", "collision", 3],
  ["rearended", "collision", 3],
  ["collision", "collision", 3],
  ["collided", "collision", 3],
  ["sideswiped", "collision", 3],
  ["t-boned", "collision", 3],
  ["accident", "collision", 2],
  ["stolen", "theft", 3],
  ["burglary", "theft", 3],
  ["burglarized", "theft", 3],
  ["robbery", "theft", 3],
  ["thieves", "theft", 3],
  ["vandalized", "vandalism", 3],
  ["vandalism", "vandalism", 3],
  ["graffiti", "vandalism", 3],
  ["hailstorm", "wind_hail", 3],
  ["tornado", "wind_hail", 3],
  ["hurricane", "wind_hail", 3],
  ["windstorm", "wind_hail", 3],
  ["plumbing", "water_damage", 2],
  ["overflowed", "water_damage", 2],
  ["waterlogged", "water_damage", 2],
  ["windshield", "glass", 2],
  ["windscreen", "glass", 2],
];

/** True when `a` and `b` are at most one edit apart (Damerau: substitution, insertion, deletion, adjacent swap). */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true; // one substitution
    return i + 1 < la && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2); // one transposition
  }
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1); // one insertion/deletion
}

function fuzzyScores(folded: string): Record<Cause, number> {
  const scores = Object.fromEntries(CAUSE_PRIORITY.map((c) => [c, 0])) as Record<Cause, number>;
  const tokens = folded.match(/[a-z][a-z'-]*[a-z]/g) ?? [];
  const seen = new Set<string>();
  for (const [word, cause, weight] of FUZZY_CUES) {
    if (seen.has(word)) continue;
    const hit = tokens.some((t) => t.length >= 6 && t[0] === word[0] && withinOneEdit(t, word));
    if (!hit) continue;
    seen.add(word);
    scores[cause] += weight;
  }
  return scores;
}

export function scoreLossTypes(text: string): Record<Cause, number> {
  const t = foldText(text).replace(NEUTRAL_PHRASES, " ");
  const scores = {} as Record<Cause, number>;
  for (const cause of CAUSE_PRIORITY) {
    scores[cause] = CAUSE_CUES[cause].reduce((sum, [re, weight]) => (re.test(t) ? sum + weight : sum), 0);
  }
  // Typo tolerance only when exact cues name no cause outright — a misspelling never outvotes a clear statement.
  if (!CAUSE_PRIORITY.some((c) => c !== "glass" && scores[c] >= STRONG_CUE)) {
    const fuzzy = fuzzyScores(t);
    for (const cause of CAUSE_PRIORITY) scores[cause] += fuzzy[cause];
  }
  return scores;
}

/**
 * Proximate-cause classification. Glass is a residual class: it only wins when no other cause has a strong cue,
 * so "hail cracked the windshield" is wind_hail while "a rock chipped the windshield" is glass. Understands
 * common Spanish loss vocabulary and single-letter typos of distinctive cue words.
 */
export function classifyLossType(text: string): LossType {
  const scores = scoreLossTypes(text);
  const causes = CAUSE_PRIORITY.filter((c) => c !== "glass");
  const hasStrongCause = causes.some((c) => scores[c] >= STRONG_CUE);
  const candidates = hasStrongCause ? causes : CAUSE_PRIORITY;
  let best: Cause | undefined;
  for (const c of candidates) {
    if (scores[c] > 0 && (best === undefined || scores[c] > scores[best])) best = c;
  }
  return best ?? "other";
}

/* ───────────────────────────── Money ───────────────────────────── */

export interface MoneyMention {
  cents: Cents;
  approximate: boolean;
  /** "loss" = near estimate/worth/cost/damage words; "excluded" = deductible/premium/towing; else "neutral". */
  context: "loss" | "excluded" | "neutral";
  index: number;
  raw: string;
}

const MONEY_RE =
  /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?(?:\s?(k|thousand|million)\b)?|\b(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\s?(k|thousand)?\s+(?:dollars|usd|bucks)\b/gi;
const APPROX_BEFORE_RE =
  /\b(?:about|around|approximately|approx|roughly|nearly|almost|maybe|probably|close to|i think|i guess|i believe|ballpark|estimated at|somewhere around|upwards of)\b|~\s*$/i;
const APPROX_AFTER_RE = /^\s*(?:or so|give or take|-?ish)\b/i;
const LOSS_CONTEXT_RE =
  /\b(?:estimates?|estimated|quotes?|quoted|worth|valued?|value|costs?|total(?:ing|led|s)?|damages?|repairs?|bill|invoice|loss|replace(?:ment)?|appraised|rebuild)\b/i;
const EXCLUDED_CONTEXT_RE = /\b(?:deductible|premium|co-?pay|tow(?:ed|ing)?|rental car|rental fee)\b/i;

/** The part of the current sentence that precedes `index` (at most `max` chars). */
function sentencePrefix(text: string, index: number, max = 60): string {
  const window = text.slice(Math.max(0, index - max), index);
  const cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "), window.lastIndexOf("\n"));
  return cut >= 0 ? window.slice(cut + 1) : window;
}

const CLAUSE_CUT_RE = /[.!?;,]\s|\s(?:and|but|while|then)\s/gi;

/** The part of the current clause that precedes `index` — narrower than the sentence, so "deductible $500 and the
 * estimate is $2,000" does not taint the second figure. */
function clausePrefix(text: string, index: number, max = 60): string {
  const window = text.slice(Math.max(0, index - max), index);
  let cut = 0;
  for (const m of window.matchAll(CLAUSE_CUT_RE)) cut = (m.index ?? 0) + m[0].length;
  return window.slice(cut);
}

function toCents(whole: string, fraction: string | undefined, multiplier: string | undefined): Cents {
  const base = Number(whole.replace(/,/g, "")) * 100 + (fraction ? Math.round(Number(`0${fraction}`) * 100) : 0);
  const m = multiplier?.toLowerCase();
  const factor = m === "k" || m === "thousand" ? 1_000 : m === "million" ? 1_000_000 : 1;
  return Math.round(base * factor);
}

/**
 * Bare "k" shorthand with no currency marker ("about 1.2k to fix"). Only read as money when the same sentence talks
 * about cost/repair/estimate (so "40k miles" or "a 5k run" never become amounts).
 */
const K_SHORTHAND_RE = /(?<![$\d.,])\b(\d{1,3}(?:\.\d{1,2})?)\s?k\b(?!\s*(?:miles?|mi\b|km|kilomet|steps|runs?\b|race|rpm|views|followers|feet|ft\b|lbs?\b|pounds))/gi;
const K_CONTEXT_RE =
  /\b(?:estimates?|estimated|quotes?|quoted|worth|valued?|value|costs?|total(?:ing|led|s)?|damages?|repairs?|bill|invoice|replace(?:ment)?|fix(?:ing)?|charge[sd]?|pay|paid|price[sd]?)\b/i;

const UNIT_WORDS: Readonly<Record<string, number>> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS_WORDS: Readonly<Record<string, number>> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const NUMBER_WORD_ALT = [...Object.keys(UNIT_WORDS), ...Object.keys(TENS_WORDS), "hundred", "thousand"].sort((a, b) => b.length - a.length).join("|");
/** "eighteen hundred dollars", "two thousand five hundred bucks", "a thousand dollars", "five grand". */
const WORD_AMOUNT_RE = new RegExp(`\\b((?:a\\s+)?(?:${NUMBER_WORD_ALT})(?:(?:\\s+|-)(?:and\\s+)?(?:${NUMBER_WORD_ALT}))*)\\s+(dollars|bucks|usd|grand)\\b`, "gi");

/** Value of an English number-word phrase ("eighteen hundred" → 1800, "twenty-five hundred" → 2500); NaN when malformed. */
export function parseNumberWords(phrase: string): number {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const token of phrase.toLowerCase().split(/[\s-]+/).filter((t) => t && t !== "and")) {
    if (token === "a") current = current || 1;
    else if (token in UNIT_WORDS) current += UNIT_WORDS[token];
    else if (token in TENS_WORDS) current += TENS_WORDS[token];
    else if (token === "hundred") current = (current || 1) * 100;
    else if (token === "thousand") {
      total += (current || 1) * 1_000;
      current = 0;
    } else return Number.NaN;
    seen = true;
  }
  return seen ? total + current : Number.NaN;
}

function mention(text: string, index: number, raw: string, cents: Cents): MoneyMention {
  const clause = clausePrefix(text, index);
  const after = text.slice(index + raw.length, index + raw.length + 16);
  return {
    cents,
    approximate: APPROX_BEFORE_RE.test(clause) || APPROX_AFTER_RE.test(after),
    context: EXCLUDED_CONTEXT_RE.test(clause) ? "excluded" : LOSS_CONTEXT_RE.test(sentencePrefix(text, index)) ? "loss" : "neutral",
    index,
    raw,
  };
}

/** The whole sentence around `index` (for context checks that may follow the figure: "1.2k to fix"). */
function sentenceAround(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf(". ", index), text.lastIndexOf("! ", index), text.lastIndexOf("? ", index), text.lastIndexOf("\n", index)) + 1;
  const ends = [". ", "! ", "? ", "\n"].map((s) => text.indexOf(s, index)).filter((i) => i >= 0);
  return text.slice(start, ends.length ? Math.min(...ends) : text.length);
}

/**
 * Money figures in free text: "$3,180", "$2.5k", "1,200 dollars", bare shorthand in a cost sentence ("about 1.2k
 * to fix"), and amounts written in words ("eighteen hundred dollars", "five grand"). Sorted by position.
 */
export function parseMoneyMentions(text: string): MoneyMention[] {
  const out: MoneyMention[] = [];
  const taken: [number, number][] = [];
  const overlaps = (start: number, end: number) => taken.some(([s, e]) => start < e && end > s);
  for (const m of text.matchAll(MONEY_RE)) {
    const index = m.index ?? 0;
    const cents = m[1] !== undefined ? toCents(m[1], m[2], m[3]) : toCents(m[4] ?? "0", m[5], m[6]);
    if (!Number.isFinite(cents) || cents <= 0) continue;
    taken.push([index, index + m[0].length]);
    out.push(mention(text, index, m[0], cents));
  }
  for (const m of text.matchAll(K_SHORTHAND_RE)) {
    const index = m.index ?? 0;
    if (overlaps(index, index + m[0].length) || !K_CONTEXT_RE.test(sentenceAround(text, index))) continue;
    const [whole, fraction] = m[1].split(".");
    const cents = toCents(whole, fraction === undefined ? undefined : `.${fraction}`, "k");
    if (!Number.isFinite(cents) || cents <= 0) continue;
    taken.push([index, index + m[0].length]);
    out.push(mention(text, index, m[0], cents));
  }
  for (const m of text.matchAll(WORD_AMOUNT_RE)) {
    const index = m.index ?? 0;
    if (overlaps(index, index + m[0].length)) continue;
    const value = parseNumberWords(m[1]) * (m[2].toLowerCase() === "grand" ? 1_000 : 1);
    if (!Number.isFinite(value) || value <= 0) continue;
    taken.push([index, index + m[0].length]);
    out.push(mention(text, index, m[0], Math.round(value * 100)));
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The claimant's total loss figure: prefer amounts stated as an estimate/worth/cost, then the largest. */
export function extractLossAmount(text: string): { cents: Cents; approximate: boolean } | undefined {
  const candidates = parseMoneyMentions(text).filter((m) => m.context !== "excluded");
  if (candidates.length === 0) return undefined;
  const rank = (m: MoneyMention) => (m.context === "loss" ? 1 : 0);
  const best = candidates.reduce((a, b) => (rank(b) > rank(a) || (rank(b) === rank(a) && b.cents > a.cents) ? b : a));
  return { cents: best.cents, approximate: best.approximate };
}

/* ───────────────────────────── Loss date ───────────────────────────── */

export interface LossDateExtraction {
  /** Noon-UTC ISO timestamp of the resolved loss day. */
  date?: ISODate;
  /** The phrase the date (or the vagueness) came from. */
  evidence?: string;
  /** True when the narrative only gives an imprecise time frame ("last week") — treat as missing. */
  vague: boolean;
  /**
   * For a vague time frame: the UTC days ("YYYY-MM-DD", inclusive) the loss could have fallen on — deliberately
   * generous, and never later than the day the claim was received. Absent when the phrase sets no bound
   * ("recently", "a while ago", "not sure when").
   */
  window?: { from: string; to: string };
}

/**
 * Candidate days for a vague time-frame phrase, relative to the day the claim was received. Generous on purpose:
 * a wider window is harder to place wholly inside a policy period, so the in-force inference stays conservative.
 */
export function vagueDateWindow(evidence: string, receivedDay: string): { from: string; to: string } | undefined {
  const e = evidence.toLowerCase();
  const back = (days: number) => ({ from: shiftDay(receivedDay, -days), to: receivedDay });
  const year = Number(receivedDay.slice(0, 4));
  if (/\ba while\b|\brecently\b|\bnot sure when\b|\bdon'?t know when\b/.test(e)) return undefined;
  if (/\bweekend\b/.test(e)) return back(9);
  if (/\b(?:few|couple(?: of)?)\s+(?:days|nights)\s+ago\b|\bthe other (?:day|night)\b/.test(e)) return back(14);
  if (/\bthe other week\b/.test(e)) return back(28);
  if (/\b(?:a|one)\s+week\s+ago\b/.test(e)) return back(14);
  if (/\bweeks?\s+ago\b/.test(e)) return back(42);
  if (/\bmonths?\s+ago\b/.test(e)) return back(183);
  if (/\b(?:this|earlier this)\s+week\b/.test(e)) return back(7);
  if (/\bweek\b/.test(e)) return back(14);
  if (/\b(?:this|earlier this)\s+month\b/.test(e)) return back(31);
  if (/\bmonth\b/.test(e)) return back(62);
  if (/\b(?:this|earlier this)\s+year\b/.test(e)) return { from: `${year}-01-01`, to: receivedDay };
  if (/\blast year\b|\bprevious year\b/.test(e)) return { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` < receivedDay ? `${year - 1}-12-31` : receivedDay };
  if (/\byear\b/.test(e)) return back(366);
  return undefined;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** Dates in these contexts are about something other than the loss ("bought it on 3/2/2024"). */
const NON_LOSS_DATE_CONTEXT_RE = /\b(?:bought|purchased|since|renewed|policy|paid|born|moved in|insured|warranty|appraised)\b/;

const ISO_DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const US_DATE_RE = /\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g;
const MONTH_DATE_RE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/g;
const RELATIVE_DAY_CUES: readonly (readonly [RegExp, number])[] = [
  [/\b(?:earlier )?today\b|\bthis (?:morning|afternoon|evening)\b|\btonight\b/, 0],
  [/\byesterday\b|\blast night\b|\bovernight\b/, 1],
];
const DAYS_AGO_RE = /\b(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2}) days? ago\b/;
const WEEKDAY_RE = /\b(?:on|last|this past|early|late)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b|\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday) (?:night|morning|afternoon|evening)\b/;
const VAGUE_DATE_RES: readonly RegExp[] = [
  /\b(?:sometime|some time)\s+(?:last|this past|earlier this|over the)\s+(?:week|weekend|month|year)\b/,
  /\b(?:last|past|this|previous|earlier this)\s+(?:week|weekend|month|year)\b/,
  /\ba\s+(?:few|couple(?: of)?)\s+(?:days|weeks|nights|months)\s+ago\b/,
  /\b(?:\w+\s+)?weeks?\s+ago\b/,
  /\bthe other (?:day|night|week)\b/,
  /\ba while (?:ago|back)\b/,
  /\brecently\b/,
  /\bsometime\b/,
  /\bnot sure when\b|\bdon'?t know when\b/,
];

export function extractLossDate(text: string, receivedAt: ISODate): LossDateExtraction {
  const received = toDay(receivedAt);
  if (!received) return { vague: false };
  const lower = text.toLowerCase();
  const candidates: { day: string; evidence: string }[] = [];
  const add = (day: string | undefined, evidence: string, index: number) => {
    if (!day) return;
    if (NON_LOSS_DATE_CONTEXT_RE.test(clausePrefix(lower, index, 40))) return;
    candidates.push({ day, evidence });
  };

  for (const m of lower.matchAll(ISO_DATE_RE)) add(validDay(Number(m[1]), Number(m[2]), Number(m[3])), m[0], m.index ?? 0);
  for (const m of lower.matchAll(US_DATE_RE)) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    add(validDay(year, Number(m[1]), Number(m[2])), m[0], m.index ?? 0);
  }
  const receivedYear = Number(received.slice(0, 4));
  for (const m of lower.matchAll(MONTH_DATE_RE)) {
    const month = MONTHS[m[1]];
    if (!month) continue;
    let day = validDay(m[3] ? Number(m[3]) : receivedYear, month, Number(m[2]));
    // No year given and the date would be in the future → the claimant means last year's date.
    if (day && !m[3] && day > received) day = validDay(receivedYear - 1, month, Number(m[2]));
    add(day, m[0], m.index ?? 0);
  }
  for (const [re, back] of RELATIVE_DAY_CUES) {
    const m = re.exec(lower);
    if (m) add(shiftDay(received, -back), m[0], m.index);
  }
  const ago = DAYS_AGO_RE.exec(lower);
  if (ago) {
    const n = NUMBER_WORDS[ago[1]] ?? Number(ago[1]);
    if (Number.isFinite(n) && n > 0) add(shiftDay(received, -n), ago[0], ago.index);
  }
  const wd = WEEKDAY_RE.exec(lower);
  if (wd) {
    const target = WEEKDAYS.indexOf(wd[1] ?? wd[2] ?? "");
    const receivedDow = new Date(`${received}T00:00:00.000Z`).getUTCDay();
    // "on Tuesday" reported on a Wednesday = yesterday; reported on a Tuesday = a week ago ("today" would be said).
    const back = (receivedDow - target + 7) % 7 || 7;
    if (target >= 0) add(shiftDay(received, -back), wd[0], wd.index);
  }

  if (candidates.length > 0) {
    // Occurrence precedes discovery ("burst overnight … found it this morning"): take the earliest day.
    const earliest = candidates.reduce((a, b) => (b.day < a.day ? b : a));
    return { date: dayToIso(earliest.day), evidence: earliest.evidence, vague: false };
  }
  for (const re of VAGUE_DATE_RES) {
    const m = re.exec(lower);
    if (!m) continue;
    const window = vagueDateWindow(m[0], received);
    return window ? { vague: true, evidence: m[0], window } : { vague: true, evidence: m[0] };
  }
  return { vague: false };
}

/* ───────────────────────────── Police report ───────────────────────────── */

export type PoliceReportStatus = "filed" | "not_filed" | "not_mentioned";

export interface PoliceReportExtraction {
  status: PoliceReportStatus;
  number?: string;
}

const REPORT_NUMBER_RE =
  /\b(?:police\s+)?(?:report|case|incident|complaint)\s*(?:number|no\.?|num|#)?\s*[:#,]?\s*(?:is\s+|was\s+)?(?:number\s+|no\.?\s+|#\s*)?([a-z0-9]{1,8}(?:-[a-z0-9]{1,12})+|\d{5,12})\b/i;
const AGENCY_CODE_RE = /\b([A-Z]{2,6}-\d{2,4}-\d{3,10})\b/;
const POLICE_CONTEXT_RE = /\b(?:police|officer|deputy|trooper|sheriff|cops?|pd)\b/i;
const NOT_FILED_RE =
  /\b(?:haven'?t|have not|hasn'?t|has not|didn'?t|did not|never|not yet)\s+(?:yet\s+)?(?:called|contacted|reported (?:it |this )?to|notified|filed (?:a report )?with|gone to|phoned)\s+(?:the\s+)?(?:police|cops|sheriff)\b|\bno police report\b|\bpolice (?:were|was) (?:not|never) (?:called|contacted|notified)\b|\bnot reported to (?:the )?police\b/i;
const FILED_RE =
  /\b(?:police|officer|deputy|trooper|sheriff|cops?)\b[^.!?]{0,60}\b(?:report|came|responded|took|arrived|filed)\b|\b(?:filed|made|have|got)\s+a\s+(?:police\s+)?report\b|\bpolice report\b/i;

function looksLikeReportId(s: string): boolean {
  return /\d/.test(s) && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(s) && s.length >= 5 && s.length <= 32;
}

/** Report number from a police_report attachment, e.g. "APD-26-118842.pdf" → "APD-26-118842". */
export function reportNumberFromAttachments(attachments: readonly Attachment[] | undefined): string | undefined {
  for (const a of attachments ?? []) {
    if (a.kind !== "police_report") continue;
    const stem = a.name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
    if (looksLikeReportId(stem)) return stem.toUpperCase();
    const inDescription = a.description ? REPORT_NUMBER_RE.exec(a.description)?.[1] : undefined;
    if (inDescription && looksLikeReportId(inDescription)) return inDescription.toUpperCase();
  }
  return undefined;
}

export function extractPoliceReport(text: string): PoliceReportExtraction {
  const explicit = REPORT_NUMBER_RE.exec(text)?.[1];
  const agencyCode = POLICE_CONTEXT_RE.test(text) ? AGENCY_CODE_RE.exec(text)?.[1] : undefined;
  const number = [explicit, agencyCode].find((n): n is string => !!n && looksLikeReportId(n))?.toUpperCase();
  if (number) return { status: "filed", number };
  if (NOT_FILED_RE.test(text)) return { status: "not_filed" };
  if (FILED_RE.test(text)) return { status: "filed" };
  return { status: "not_mentioned" };
}

/* ───────────────────────────── Injuries ───────────────────────────── */

const NO_INJURY_RE =
  /\bno (?:one|body)\s+(?:was\s+|got\s+)?(?:hurt|injured)\b|\bno-one (?:was )?(?:hurt|injured)\b|\bno injur(?:y|ies)\b|\bnobody (?:was |got )?(?:hurt|injured)\b|\b(?:wasn'?t|weren'?t|was not|were not|not) (?:hurt|injured)\b|\b(?:uninjured|unhurt)\b|\bwithout (?:any )?injur(?:y|ies)\b/gi;
const INJURY_RE =
  /\binjur(?:y|ies|ed)\b|\bhurt\b|\bwhiplash\b|\bambulance\b|\bhospital(?:ized)?\b|\bconcussion\b|\bbleeding\b|\bemergency room\b|\bparamedics?\b|\bbroken (?:arm|leg|wrist|ankle|ribs?|bone|nose|collarbone)\b/i;

/** True when anyone was (or may have been) hurt. Explicit negations ("No injuries.") are removed first. */
export function detectInjuries(text: string): boolean {
  return INJURY_RE.test(text.replace(NO_INJURY_RE, " "));
}

/* ───────────────────────────── Narrative facts used by verification ───────────────────────────── */

const NO_FORCED_ENTRY_RE =
  /\bno (?:sign|signs|evidence|indication)s? of (?:a )?(?:forced entry|break-?in|forced)\b|\bno forced entry\b|\bnothing (?:was )?(?:broken|forced)\b|\b(?:door|doors|window|windows|car|garage) (?:was|were) (?:left )?(?:unlocked|open)\b/i;
const NO_RECEIPTS_RE =
  /\b(?:no|don'?t have|do not have|haven'?t got|lost|without|can'?t find|cannot find|never kept)\s+(?:any\s+|the\s+)?(?:receipts?|proof of (?:purchase|ownership)|records|documentation|appraisals?)\b/i;

/** The narrative says entry was made without force (relevant to theft coverage and SIU referral). */
export function statesNoForcedEntry(text: string): boolean {
  return NO_FORCED_ENTRY_RE.test(text);
}

/** The narrative says ownership/value documentation is unavailable. */
export function statesNoReceipts(text: string): boolean {
  return NO_RECEIPTS_RE.test(text);
}

/* ───────────────────────────── Damaged items ───────────────────────────── */

export interface ExtractedItem {
  description: string;
  category: ItemCategory;
}

type HeadCategory = ItemCategory | "ambiguous";

interface HeadNoun {
  re: RegExp;
  category: HeadCategory;
  /** Umbrella words ("jewelry") dropped when a specific item of the same category is also named. */
  generic?: boolean;
}

const heads = (category: HeadCategory, words: string[], generic = false): HeadNoun[] =>
  words.map((w) => ({ re: new RegExp(`\\b${w}\\b`, "gi"), category, generic }));

const HEAD_NOUNS: HeadNoun[] = [
  ...heads("vehicle", [
    "trunk lids?", "tail ?lights?", "head ?lights?", "headlamps?", "bumpers?", "hoods?", "tailgates?", "fenders?", "quarter panels?",
    "side mirrors?", "mirrors?", "grilles?", "wheels?", "rims?", "tires?", "tyres?", "windshields?", "windscreens?", "airbags?",
  ]),
  ...heads("ambiguous", ["roofs?", "windows?", "doors?"]),
  ...heads("dwelling", [
    "cabinets?", "cabinetry", "floor(?:ing|s)?", "subfloors?", "ceilings?", "drywall", "walls?", "carpet(?:ing|s)?", "baseboards?",
    "insulation", "siding", "gutters?", "fences?", "decks?", "countertops?", "shingles", "foundation", "garage doors?",
  ]),
  ...heads("jewelry", ["bracelets?", "rings?", "necklaces?", "earrings?", "watch(?:es)?", "pendants?", "brooch(?:es)?"]),
  ...heads("jewelry", ["jewel(?:le)?ry"], true),
  ...heads("electronics", [
    "macbook(?: (?:pro|air))?", "laptops?", "computers?", "ipads?", "tablets?", "iphones?", "smartphones?", "phones?", "tvs?",
    "televisions?", "headphones", "earbuds", "airpods", "cameras?", "monitors?", "game consoles?", "playstation", "xbox",
  ]),
  ...heads("electronics", ["electronics"], true),
  ...heads("personal_property", [
    "bags?", "backpacks?", "purses?", "wallets?", "furniture", "sofas?", "couch(?:es)?", "mattress(?:es)?", "clothing", "clothes",
    "shoes", "bikes?", "bicycles?", "tools", "appliances?", "refrigerators?", "fridges?", "rugs?", "luggage", "suitcases?",
  ]),
  ...heads("personal_property", ["belongings", "valuables", "contents"], true),
];

/** Words that may precede a head noun as part of the item's name. */
const MODIFIERS = new Set([
  "rear", "front", "left", "right", "driver", "driver's", "passenger", "passenger's", "side", "back", "upper", "lower", "both", "all",
  "two", "three", "four", "five", "six", "several", "pair", "diamond", "gold", "white", "yellow", "rose", "silver", "platinum", "pearl",
  "tennis", "engagement", "wedding", "emerald", "sapphire", "ruby", "vintage", "antique", "designer", "leather", "kitchen", "bathroom",
  "bedroom", "basement", "living", "dining", "room", "garage", "finished", "unfinished", "hardwood", "laminate", "tile", "vinyl", "oak",
  "wood", "wooden", "granite", "marble", "quartz", "laptop", "camera", "gaming", "smart", "flat-screen", "fog", "brake", "sun",
  "exterior", "interior", "upstairs", "downstairs", "master", "guest", "custom", "new", "noise-cancelling", "wireless", "bluetooth",
]);
const STOPWORDS = new Set([
  "a", "an", "the", "my", "our", "his", "her", "their", "its", "your", "this", "that", "these", "those", "of", "from", "in", "on", "at",
  "to", "with", "under", "over", "below", "above", "into", "i", "we", "they", "someone", "he", "she", "it", "took", "stolen", "damaged",
  "broken", "cracked", "dented", "lost", "missing", "also", "some", "many", "most", "plus", "including", "like", "was", "were", "is", "are",
]);
const CLAUSE_BOUNDARY_RE = /[,.;:!?()[\]\n—–]|\band\b|\bor\b|&/g;
const VEHICLE_CONTEXT_RE = /\b(?:car|truck|suv|van|vehicle|sedan|pickup|motorcycle|f-150|accord|jeep)\b/i;

function acceptModifier(word: string): boolean {
  const w = word.replace(/["'”’]+$/, "");
  const lower = w.toLowerCase();
  if (STOPWORDS.has(lower)) return false;
  if (MODIFIERS.has(lower) || /^\d+$/.test(w)) return true;
  // Brand / proper names ("Cartier watch", "Rolex").
  return /^[A-Z][a-zA-Z'’-]+$/.test(w);
}

function leadingModifiers(text: string, start: number): string[] {
  const prefix = text.slice(0, start);
  let boundary = 0;
  for (const m of prefix.matchAll(CLAUSE_BOUNDARY_RE)) boundary = (m.index ?? 0) + m[0].length;
  const words = prefix.slice(boundary).trim().split(/\s+/).filter(Boolean);
  const picked: string[] = [];
  for (let i = words.length - 1; i >= 0 && picked.length < 3; i--) {
    if (!acceptModifier(words[i])) break;
    picked.unshift(words[i]);
  }
  return picked;
}

function sentenceCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Noun-phrase extraction of damaged/stolen items: find known head nouns, then extend left over modifiers in the
 * same clause ("the finished basement ceiling" → "Finished basement ceiling").
 */
export function extractDamagedItems(text: string, lineOfBusiness?: LineOfBusiness): ExtractedItem[] {
  const isVehicleClaim = lineOfBusiness ? lineOfBusiness === "auto" : VEHICLE_CONTEXT_RE.test(text);
  const matches: { start: number; end: number; head: HeadNoun; text: string }[] = [];
  for (const head of HEAD_NOUNS) {
    for (const m of text.matchAll(head.re)) {
      const start = m.index ?? 0;
      matches.push({ start, end: start + m[0].length, head, text: m[0] });
    }
  }
  matches.sort((a, b) => a.start - b.start || b.end - a.end);

  const items: (ExtractedItem & { start: number; end: number; generic: boolean })[] = [];
  let lastEnd = -1;
  for (const m of matches) {
    if (m.start < lastEnd) continue; // overlaps a longer, earlier head ("garage door" vs "door")
    lastEnd = m.end;
    const modifiers = leadingModifiers(text, m.start);
    const span = modifiers.join(" ").length + (modifiers.length ? 1 : 0);
    const category: ItemCategory = m.head.category === "ambiguous" ? (isVehicleClaim ? "vehicle" : "dwelling") : m.head.category;
    const description = sentenceCase([...modifiers, m.text].join(" ").replace(/\s+/g, " ").trim());
    // A head used as a modifier ("laptop bag") is absorbed into the phrase that follows it.
    while (items.length && items[items.length - 1].start >= m.start - span) items.pop();
    items.push({ description, category, start: m.start - span, end: m.end, generic: !!m.head.generic });
  }

  const specificCategories = new Set(items.filter((i) => !i.generic).map((i) => i.category));
  const seen = new Set<string>();
  const out: ExtractedItem[] = [];
  for (const i of items) {
    if (i.generic && specificCategories.has(i.category)) continue;
    const key = i.description.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ description: i.description, category: i.category });
  }
  return out;
}

/** Integer-cent allocation of `total` proportional to `weights` (equal split when all weights are 0); sums exactly to total. */
export function allocateCents(total: Cents, weights: readonly number[]): Cents[] {
  const n = weights.length;
  if (n === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? w.map((x) => x / sum) : w.map(() => 1 / n);
  const base = shares.map((s) => Math.floor(s * safeTotal));
  let remainder = safeTotal - base.reduce((a, b) => a + b, 0);
  for (let i = 0; remainder > 0; i = (i + 1) % n, remainder--) base[i] += 1;
  return base;
}

/* ───────────────────────────── Identity & contact ───────────────────────────── */

const POLICY_NUMBER_RE = /\b([A-Z][A-Z0-9]{1,5}-[A-Z]{2}-\d{4,10})\b/i;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /(?:\+?1[-.\s]?)?\(?\b\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/;
const NAME_RE = /\bmy name is ([A-Z][a-zà-ÿ'’-]+(?:\s+[A-Z][a-zà-ÿ'’-]+){1,2})/;

export function extractPolicyNumber(text: string): string | undefined {
  return POLICY_NUMBER_RE.exec(text)?.[1]?.toUpperCase();
}

export function isPlausibleEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

export function isPlausiblePhone(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}

function normalizeName(name: string): string[] {
  return name
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Same person by name: last names equal and first names equal or one is the other's initial. */
export function namesMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (x.length === 0 || y.length === 0) return false;
  if (x[x.length - 1] !== y[y.length - 1]) return false;
  if (x.length === 1 || y.length === 1) return true;
  return x[0] === y[0] || (x[0].length === 1 && y[0].startsWith(x[0])) || (y[0].length === 1 && x[0].startsWith(y[0]));
}

/**
 * Same person despite a typo: last names within one edit (≥ 4 letters) and first names equal, within one edit, or
 * an initial. Only meaningful together with corroboration (e.g. the policy's phone number) — see claimantMatchesHolder.
 */
export function namesNearlyMatch(a: string | undefined, b: string | undefined): boolean {
  if (namesMatch(a, b)) return true;
  if (!a || !b) return false;
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (x.length < 2 || y.length < 2) return false;
  const [lx, ly] = [x[x.length - 1], y[y.length - 1]];
  if (Math.min(lx.length, ly.length) < 4 || !withinOneEdit(lx, ly)) return false;
  const [fx, fy] = [x[0], y[0]];
  return fx === fy || (fx.length >= 4 && withinOneEdit(fx, fy)) || (fx.length === 1 && fy.startsWith(fx)) || (fy.length === 1 && fx.startsWith(fy));
}

/** Last 10 digits of a phone number ("+1-302-555-0123" → "3025550123"), or undefined. */
export function phoneKey(phone: string | undefined): string | undefined {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : undefined;
}

/**
 * Whether the claimant is the policyholder: same email; or same name; or — for a misspelled name — a near-match name
 * corroborated by the policy's phone number. A phone match alone (a different name) is not enough.
 */
export function claimantMatchesHolder(
  claimant: { name?: string; email?: string; phone?: string },
  holder: { holderName: string; holderEmail: string; holderPhone?: string },
): { matches: boolean; basis?: "email" | "name" | "name_and_phone" } {
  if (claimant.email && claimant.email.trim().toLowerCase() === holder.holderEmail.trim().toLowerCase()) return { matches: true, basis: "email" };
  if (namesMatch(claimant.name, holder.holderName)) return { matches: true, basis: "name" };
  const phone = phoneKey(claimant.phone);
  if (phone && phone === phoneKey(holder.holderPhone) && namesNearlyMatch(claimant.name, holder.holderName)) return { matches: true, basis: "name_and_phone" };
  return { matches: false };
}

/** Line of business implied by the narrative, used only when no policy could be matched. */
export function inferLineOfBusiness(text: string): LineOfBusiness | undefined {
  const t = text.toLowerCase();
  if (VEHICLE_CONTEXT_RE.test(t) && !/\bstolen from (?:my|our|the) (?:car|truck|vehicle)\b/.test(t)) return "auto";
  if (/\b(?:apartment|renters?|renting|landlord|tenant|lease)\b/.test(t)) return "renters";
  if (/\b(?:house|home|basement|kitchen|roof|attic|garage)\b/.test(t)) return "homeowners";
  return undefined;
}

/* ───────────────────────────── Attachments ───────────────────────────── */

export function hasAttachment(submission: Pick<FnolSubmission, "attachments">, ...kinds: AttachmentKind[]): boolean {
  return (submission.attachments ?? []).some((a) => kinds.includes(a.kind));
}

/** Ownership evidence for stolen property: an invoice, or any attachment named/described as a receipt or appraisal. */
export function hasOwnershipProof(submission: Pick<FnolSubmission, "attachments">): boolean {
  return (submission.attachments ?? []).some(
    (a) => a.kind === "invoice" || /\b(?:receipts?|appraisal|serial|proof of (?:purchase|ownership))\b/i.test(`${a.name} ${a.description ?? ""}`),
  );
}

/* ───────────────────────────── Aggregate ───────────────────────────── */

export interface FnolExtraction {
  claimantName?: string;
  claimantEmail?: string;
  claimantPhone?: string;
  policyNumber?: string;
  lossDate?: ISODate;
  lossDateEvidence?: string;
  lossDateVague: boolean;
  lossType: LossType;
  amount?: { cents: Cents; approximate: boolean };
  items: ExtractedItem[];
  injuriesReported: boolean;
  police: PoliceReportExtraction;
}

/** Everything the deterministic engine can read from the narrative (+ attachment metadata). No form-field merging here. */
export function extractFnol(submission: FnolSubmission, lineOfBusiness?: LineOfBusiness): FnolExtraction {
  const text = submission.narrative;
  const date = extractLossDate(text, submission.receivedAt);
  const attachmentText = (submission.attachments ?? [])
    .filter((a) => a.kind === "estimate" || a.kind === "invoice")
    .map((a) => a.description ?? "")
    .join(". ");
  const police = extractPoliceReport(text);
  const attachmentReport = reportNumberFromAttachments(submission.attachments);
  return {
    claimantName: NAME_RE.exec(text)?.[1],
    claimantEmail: EMAIL_RE.exec(text)?.[0],
    claimantPhone: PHONE_RE.exec(text)?.[0],
    policyNumber: extractPolicyNumber(text),
    lossDate: date.date,
    lossDateEvidence: date.evidence,
    lossDateVague: date.vague,
    lossType: classifyLossType(text),
    amount: extractLossAmount(text) ?? extractLossAmount(attachmentText),
    items: extractDamagedItems(text, lineOfBusiness),
    injuriesReported: detectInjuries(text),
    police: police.number || !attachmentReport ? police : { status: "filed", number: attachmentReport },
  };
}
