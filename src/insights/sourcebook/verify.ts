/**
 * Sourcebook — code-side verification of drafted findings (WP7). This is the feature.
 *
 * Whatever drafted the findings (a model, or the rule-based extractor in ./extract.ts) is treated as untrusted. Every
 * entry goes through the same checks, in this order, and is counted under the first one it fails:
 *
 *   1. Grounding      the quotation must occur in the stored document (whitespace-insensitive) and be at least 8
 *                     characters of it; it is then widened to the whole sentence(s) it falls in and stored as the
 *                     document's own characters with their offsets. Not found, too short, or longer than 600
 *                     characters once widened: `quote_not_found`.
 *   2. Safe text      the statement is 1–300 characters and passes `screenModelText` (no markup, links, hidden
 *                     characters, payment or credential language, echoed instructions): otherwise `unsafe_text`.
 *   3. Numbers        every number in the statement must also be in the quotation: otherwise `ungrounded_number`.
 *                     A number is a digit run with its separators, any exponent ("5e5") and any magnitude suffix
 *                     written after it ("2,500k", "5 mil", "$5 M"), or a number word: cardinals from "two" up,
 *                     "zero", ordinals from "third" up, magnitudes ("million", "grand") and multipliers ("twice",
 *                     "double", "half"). Invisible characters are removed first, so a zero-width space inside
 *                     "2500" does not make it "2" and "500". Not covered: "one", "first" and "second" (ordinary
 *                     words far more often than quantities), and a statement that moves a grounded number to a
 *                     different unit or role. A person reads the quotation before anything is accepted.
 *   3b. Citations     the statement becomes the wording of a control, so it may name a law, a regulation, a
 *                     regulator or a numbered provision only if its quotation names one of the same kind: otherwise
 *                     `unsafe_text` (and a note on the run says how many). The marks are a section sign, a provision
 *                     word followed by its number ("Section 6", "Article IV"), the words statute, regulation, law,
 *                     legal, ordinance, directive, court, federal, a short list of named bodies and acts (NAIC, MDL,
 *                     U.S.C., C.F.R., HIPAA, …) and a capitalised "Act" or "Code" inside a sentence. Not covered: an
 *                     authority named with none of these marks, and a statement that keeps the kind of citation and
 *                     changes which one (the number guard covers its digits).
 *   4. Step           a control must name a step of the charter: otherwise `invalid_step`.
 *   5. Duplicates     a finding of the same kind and step with the same passage or near-identical wording as one
 *                     already kept: `duplicate_in_run`.
 *   6. Bounds         at most 25 findings are kept; the rest are `over_limit`.
 *
 * Then, for what was kept:
 *   - `regulatoryRef` is never taken from the drafter. It is attached only when the quotation itself cites a section
 *     as a section of the model regulation (next to its name) and that section is an entry of the registry in
 *     src/core/regulatory.ts.
 *   - a control whose wording is near-identical to an existing charter control is marked `already_covered`.
 *
 * Nothing here can produce an `adjust_threshold` change: a finding carries text only, and the only change the
 * Sourcebook ever files is a declared `add_control`.
 *
 * Pure: no clock, no I/O. The output depends only on the text, the charter and the drafted entries.
 */
import { screenModelText } from "@/core/guardrails";
import { MDL_902 } from "@/core/regulatory";
import type { DraftRejection, FindingKind, ProcessCharter, SourceFinding, StepId } from "@/core/types";
import { type ControlKind, MAX_QUOTE_CHARS, MAX_STATEMENT_CHARS, MIN_QUOTE_CHARS, classifyControlKind, splitSentences } from "./extract";

/** At most this many findings are kept per run. */
export const MAX_FINDINGS = 25;
/** Entries beyond this position are not examined at all (counted as `over_limit`). */
export const MAX_EXAMINED = 200;
/** Token-set Jaccard at or above which a control restates an existing charter control. */
export const COVERED_JACCARD = 0.6;
/** Token-set Jaccard at or above which two findings of one kind and step are the same finding. */
export const DUPLICATE_JACCARD = 0.8;

/** Every rejection reason, in the order the page and the audit event list them. */
export const REJECTION_ORDER: readonly DraftRejection[] = ["quote_not_found", "ungrounded_number", "unsafe_text", "duplicate_in_run", "over_limit", "invalid_step"];

const FINDING_KINDS: readonly FindingKind[] = ["control", "exception_path", "open_question"];
const CONTROL_KINDS: readonly ControlKind[] = ["precondition", "sla", "four_eyes", "evidence", "segregation_of_duties"];

/* ───────────────────────────── Grounding ───────────────────────────── */

/** Characters a reader cannot see; removed before matching (the prompt fence removes them too). */
const INVISIBLE_RE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
const INVISIBLE_ALL_RE = new RegExp(INVISIBLE_RE.source, "gu");
const SPACE_RE = /[\s\u0000-\u001F\u007F-\u009F]/u;
/** A combining mark, or a Hangul vowel or final consonant jamo: it can compose with the character before it. */
const COMPOSES_WITH_PREVIOUS_RE = /[\p{M}\u1160-\u11ff\ud7b0-\ud7ff]/u;

interface Folded {
  text: string;
  /** For each folded character: where the original character it came from starts and ends. */
  from: number[];
  to: number[];
}

/**
 * Whitespace runs become one space, invisible characters are dropped, each character is NFKC-folded (the prompt
 * shows the model NFKC text) and the fence's "‹" reads as "<". Everything else, including letter case, must match.
 *
 * A "character" here is a base code point with the combining marks (or conjoining Hangul jamo) that follow it: the
 * prompt composes "e" + U+0301 into "é", so the two must fold to the same text, and a span must never end between a
 * letter and its accent. Every folded character maps back to the whole cluster it came from.
 */
function fold(s: string): Folded {
  let text = "";
  const from: number[] = [];
  const to: number[] = [];
  let gapAt = -1;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const next = i + ch.length;
    if (SPACE_RE.test(ch)) {
      if (text.length > 0 && gapAt === -1) gapAt = i;
    } else if (!INVISIBLE_RE.test(ch)) {
      if (gapAt !== -1) {
        text += " ";
        from.push(gapAt);
        to.push(i);
        gapAt = -1;
      }
      // Take the marks that compose with this character along with it.
      let end = next;
      while (end < s.length) {
        const mark = String.fromCodePoint(s.codePointAt(end) ?? 0);
        if (!COMPOSES_WITH_PREVIOUS_RE.test(mark)) break;
        end += mark.length;
      }
      const folded = s.slice(i, end).normalize("NFKC").replace(/‹/g, "<");
      for (let k = 0; k < folded.length; k++) {
        text += folded[k];
        from.push(i);
        to.push(end);
      }
      i = end;
      continue;
    }
    i = next;
  }
  return { text, from, to };
}

/** Where `quote` occurs in `text` (first occurrence, whitespace-insensitive), as offsets into `text`. */
export function locateQuote(text: string, quote: string): { start: number; end: number } | undefined {
  return typeof text === "string" ? locateInFolded(fold(text), quote) : undefined;
}

function locateInFolded(hay: Folded, quote: string): { start: number; end: number } | undefined {
  if (typeof quote !== "string") return undefined;
  const needle = fold(quote).text;
  if (needle.length === 0) return undefined;
  const at = hay.text.indexOf(needle);
  if (at === -1) return undefined;
  return { start: hay.from[at], end: hay.to[at + needle.length - 1] };
}

/**
 * Widens a located span to the whole sentence(s) it touches, so a clipped quotation cannot hide the rest of its
 * sentence. Sentences come from the same splitter the extractor uses.
 */
function widenToSentences(span: { start: number; end: number }, sentences: readonly { start: number; end: number }[]): { start: number; end: number } {
  let { start, end } = span;
  for (const s of sentences) {
    if (s.end <= span.start || s.start >= span.end) continue;
    start = Math.min(start, s.start);
    end = Math.max(end, s.end);
  }
  return { start, end };
}

/* ───────────────────────────── Numbers ───────────────────────────── */

/**
 * A digit run with its separators, plus what can be written after it to change its size: an exponent ("5e5") or a
 * magnitude suffix ("2,500k", "3bn", "5 mil"). "2,500k" is not the number "2,500". An attached suffix counts only when
 * nothing alphanumeric follows it ("15mm", not "15min"). After a space, "bn", "mn" and "mil" always count; a single
 * letter or "mm" counts only on an amount written with a currency sign ("$5 M"), because "15 m" is a length.
 */
const DIGITS = String.raw`\p{Nd}+(?:[.,]\p{Nd}+)*`;
const WORD_END = String.raw`(?![\p{L}\p{Nd}])`;
const NUMBER_RE = new RegExp(
  String.raw`(?<=[$€£¥][ \t]?)${DIGITS}[ \t](?:mm|[kmb])${WORD_END}` +
    String.raw`|${DIGITS}(?:e[+-]?\p{Nd}+${WORD_END}|(?:mm|[kmb])${WORD_END}|[ \t]?(?:bn|mn|mil)${WORD_END})?`,
  "giu",
);
const NUMBER_WORDS = new Set([
  "zero", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
  "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "million", "billion", "trillion", "dozen",
  "hundreds", "thousands", "millions", "billions", "trillions", "dozens", "grand", "lakh", "lakhs", "crore", "crores",
  // Ordinals from "third" up ("first" and "second" are left out with "one": they are ordinary words far more often).
  "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth",
  "nineteenth", "twentieth", "thirtieth", "fortieth", "fiftieth", "sixtieth", "seventieth", "eightieth", "ninetieth", "hundredth", "thousandth", "millionth", "billionth",
  // Multipliers: "twice the limit" asserts a quantity the quotation must also state.
  "twice", "thrice", "double", "triple", "half",
]);

/**
 * Numbers in a text as comparable tokens: "2,500" and "2500" are one number; "15" is not part of "150"; "2,500k" and
 * "5e5" are their own tokens ("2500k", "5e5"), so a magnitude cannot ride on digits the quotation does contain.
 * Characters a reader cannot see are removed first: a zero-width space inside "2500" must not make it "2" and "500".
 */
export function numbersIn(s: string): string[] {
  const flat = (typeof s === "string" ? s : "").replace(INVISIBLE_ALL_RE, "").normalize("NFKC");
  const digits = (flat.match(NUMBER_RE) ?? []).map((n) =>
    n
      .replace(/,(?=\p{Nd}{3}(?!\p{Nd}))/gu, "")
      .replace(/\s/g, "")
      .toLowerCase(),
  );
  const words = (flat.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => NUMBER_WORDS.has(w));
  return [...digits, ...words];
}

/** The numbers a statement asserts that its quotation does not contain. */
export function ungroundedNumbers(statement: string, quote: string): string[] {
  const grounded = new Set(numbersIn(quote));
  return [...new Set(numbersIn(statement))].filter((n) => !grounded.has(n));
}

/* ───────────────────────────── Citations ───────────────────────────── */

/** A provision word counts only with its number after it: "Section 6", "Art. IV", "Rule 12(b)"; not "takes part in". */
const PROVISION_RE = /\b(subsections?|sections?|sect?|articles?|art|chapters?|titles?|parts?|rules?|clauses?|paragraphs?|para)\b\.?\s*(\p{Nd}|[IVXLCDM]+\b|\([A-Za-z0-9]{1,4}\))/giu;
const PROVISION_KIND: Readonly<Record<string, string>> = { sub: "section", sec: "section", art: "article", cha: "chapter", tit: "title", par: "part", rul: "rule", cla: "clause" };
const provisionKind = (word: string): string => (/^para/i.test(word) ? "paragraph" : (PROVISION_KIND[word.slice(0, 3).toLowerCase()] ?? word.toLowerCase()));

/** The marks of a named authority. Each is a kind, not a name: the quotation must carry the same kind. */
const AUTHORITY_RES: readonly (readonly [string, RegExp])[] = [
  ["section", /[§¶]/u],
  ["statute", /\bstatut\w*/i],
  ["regulation", /\bregulat\w*/i],
  ["law", /\b(?:un)?law(?:s|ful|fully)?\b|\blegislat\w*/i],
  ["legal", /\b(?:il)?legal(?:ly|ity)?\b/i],
  ["ordinance", /\bordinances?\b/i],
  ["directive", /\bdirectives?\b/i],
  ["court", /\bcourts?\b|\bjudicial\b|\bcase\s+law\b/i],
  ["federal", /\bfederal(?:ly)?\b/i],
  ["insurance_department", /\bcommissioners?\b|\bdepartment\s+of\s+insurance\b/i],
  ["naic", /\bNAIC\b/i],
  ["mdl", /\bMDL\b/i],
  ["usc", /\bU\.?\s?S\.?\s?C\b/],
  ["cfr", /\bC\.?\s?F\.?\s?R\b/],
  ["hipaa", /\bHIPAA\b/i],
  ["gdpr", /\bGDPR\b/i],
  ["erisa", /\bERISA\b/i],
  ["ccpa", /\bCCPA\b/i],
  ["glba", /\bGLBA\b/i],
  ["fcra", /\bFCRA\b/i],
  ["ofac", /\bOFAC\b/i],
  ["finra", /\bFINRA\b/i],
  // Capitalised inside a sentence ("the Claims Act", "Ins. Code"); the verb "act" and a reason "code" are not.
  ["act", /(?<=\S\s+)Act\b/],
  ["code", /(?<=\S\s+)Code\b/],
];

/** The kinds of legal citation a text carries ("section", "statute", "act", …), for comparison with another text. */
export function citationsIn(s: string): string[] {
  const flat = (typeof s === "string" ? s : "").replace(INVISIBLE_ALL_RE, "").normalize("NFKC");
  const kinds = new Set<string>();
  for (const m of flat.matchAll(PROVISION_RE)) {
    // A Roman numeral is written in capitals: "part I", but not the "i" of "part is" (the pattern is case-blind).
    if (/^\p{L}/u.test(m[2]) && m[2] !== m[2].toUpperCase()) continue;
    kinds.add(provisionKind(m[1]));
  }
  for (const [kind, re] of AUTHORITY_RES) if (re.test(flat)) kinds.add(kind);
  return [...kinds];
}

/**
 * The kinds of citation a statement carries that its quotation does not. The statement becomes the wording of a
 * control, and a control must not say "the statute requires" when the document only said "the desk must".
 */
export function ungroundedCitations(statement: string, quote: string): string[] {
  const grounded = new Set(citationsIn(quote));
  return citationsIn(statement).filter((kind) => !grounded.has(kind));
}

/* ───────────────────────────── Similarity ───────────────────────────── */

const STOPWORDS = new Set(
  "a an the of to in on at for and or nor but is are was were be been being it its this that these those as by with from into than then so such we our us you your they their them he she his her i me my who whom which what when where while if will would can could should do does did has have had there here also".split(
    " ",
  ),
);

/** Lowercased words and numbers without function words; plurals folded ("days" and "day" are one token). */
export function tokenSet(s: string): Set<string> {
  const out = new Set<string>();
  for (const raw of (typeof s === "string" ? s : "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (STOPWORDS.has(raw)) continue;
    out.add(raw.length > 3 && raw.endsWith("s") && !/(?:ss|us|is)$/.test(raw) ? raw.slice(0, -1) : raw);
  }
  return out;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * The existing charter control a finding restates, if any: the best match at or above COVERED_JACCARD, looking at
 * the finding's own step first and then at every other step. Both the statement and the quotation are compared, so
 * a shortened statement over a verbatim sentence still matches.
 */
export function findCoveringControl(finding: { statement: string; quote: string; step: StepId | null }, charter: ProcessCharter): { controlId: string; step: StepId; score: number } | undefined {
  const mine = [tokenSet(finding.statement), tokenSet(finding.quote)];
  let best: { controlId: string; step: StepId; score: number; sameStep: boolean } | undefined;
  for (const node of Array.isArray(charter?.nodes) ? charter.nodes : []) {
    for (const control of Array.isArray(node.controls) ? node.controls : []) {
      if (typeof control?.description !== "string" || typeof control.id !== "string") continue;
      const theirs = tokenSet(control.description);
      const score = Math.max(...mine.map((m) => jaccard(m, theirs)));
      if (score < COVERED_JACCARD) continue;
      const sameStep = node.id === finding.step;
      if (!best || (sameStep && !best.sameStep) || (sameStep === best.sameStep && score > best.score)) best = { controlId: control.id, step: node.id, score, sameStep };
    }
  }
  return best ? { controlId: best.controlId, step: best.step, score: best.score } : undefined;
}

/* ───────────────────────────── Regulatory references ───────────────────────────── */

const REGULATION = String.raw`(?:MDL[-\s]?902|Model\s+Regulation\s+902)`;
const SECTION_MARK = String.raw`(?:§+|\bsections?\b|\bsec\.)`;
const SECTION_TOKEN = String.raw`(\d{1,2}[A-Za-z]?)(?![\w])`;

const REGULATION_RE = new RegExp(String.raw`\b${REGULATION}\b`, "gi");
/**
 * A section written straight after the regulation's name, or straight after an earlier section of it:
 * "MDL-902 §6C", "Model Regulation 902, Section 7B", "MDL-902 §12 then §6D". Sticky: it is tried at one position.
 */
const NEXT_SECTION_RE = new RegExp(String.raw`[\s,:()\[\]–—-]*(?:(?:and|or|then|to|through|at|in|under|see)\b[\s,]*)?${SECTION_MARK}\s*${SECTION_TOKEN}`, "iy");
/** "… §4 of the Insurance Code": the section just read belongs to another text, and so does anything after it. */
const OF_ANOTHER_TEXT_RE = new RegExp(String.raw`\s+of\s+(?!(?:the\s+)?(?:NAIC\s+)?${REGULATION}\b)`, "iy");
/** A section written before the regulation's name: "§6C of NAIC MDL-902", "Section 7A of Model Regulation 902". */
const SECTION_OF_REGULATION_RE = new RegExp(String.raw`${SECTION_MARK}\s*${SECTION_TOKEN}\s+(?:of|in|under)\s+(?:the\s+)?(?:NAIC\s+)?${REGULATION}\b`, "gi");

/** Registry entries by section token ("6A" → "NAIC MDL-902 §6A"), built from the registry itself. */
const REGISTRY_BY_SECTION: ReadonlyMap<string, string> = new Map(
  Object.values(MDL_902).flatMap((ref): [string, string][] => {
    const m = /§(\d{1,2}[A-Z]?)/.exec(ref);
    return m ? [[m[1], ref]] : [];
  }),
);

/**
 * The registry reference a quotation supports: only when the quotation cites a section AS a section of the model
 * regulation (written next to the regulation's name, in either order) and that section is an entry of the registry.
 * The first such section wins. Anything else gives undefined: a section the registry does not hold, a section with
 * no regulation named, or a sentence that names the regulation and then cites a section of some other text
 * ("MDL-902 does not apply; see State Code §4"). A control never carries a reference that code cannot source.
 */
export function registryReference(quote: string): string | undefined {
  if (typeof quote !== "string") return undefined;
  const cited: { at: number; section: string }[] = [];
  for (const regulation of quote.matchAll(REGULATION_RE)) {
    let at = regulation.index + regulation[0].length;
    for (;;) {
      NEXT_SECTION_RE.lastIndex = at;
      const section = NEXT_SECTION_RE.exec(quote);
      if (!section) break;
      at = NEXT_SECTION_RE.lastIndex;
      OF_ANOTHER_TEXT_RE.lastIndex = at;
      if (OF_ANOTHER_TEXT_RE.test(quote)) break;
      cited.push({ at: section.index, section: section[1].toUpperCase() });
    }
  }
  for (const m of quote.matchAll(SECTION_OF_REGULATION_RE)) cited.push({ at: m.index, section: m[1].toUpperCase() });
  for (const { section } of cited.sort((a, b) => a.at - b.at)) {
    const hit = REGISTRY_BY_SECTION.get(section);
    if (hit) return hit;
  }
  return undefined;
}

/* ───────────────────────────── Safe text ───────────────────────────── */

/** The statement as it will be stored, or undefined when it is empty, too long or fails the outbound-text screen. */
export function safeStatement(statement: string): string | undefined {
  if (typeof statement !== "string") return undefined;
  const flat = statement.replace(/\s+/g, " ").trim();
  if (flat.length === 0 || flat.length > MAX_STATEMENT_CHARS) return undefined;
  return screenModelText(flat, { allowedDomains: [], maxChars: MAX_STATEMENT_CHARS }).ok ? flat : undefined;
}

/* ───────────────────────────── The verifier ───────────────────────────── */

export interface VerifyInput {
  /** The stored document text (SourceDocument.text). */
  text: string;
  charter: ProcessCharter;
  /** The drafter's output, untrusted: expected `{ findings: [...] }`, but anything is tolerated. */
  raw: unknown;
}

export interface VerifyResult {
  findings: SourceFinding[];
  /** One entry per reason, in REJECTION_ORDER, zeros included. */
  rejected: { reason: DraftRejection; count: number }[];
  /** Entries that were not findings at all (not an object, or an unknown kind); ignored, not counted as rejections. */
  malformed: number;
  /** Code-authored remarks about this run; never document text. */
  notes: string[];
}

interface Entry {
  kind: FindingKind;
  step: string;
  statement: string;
  quote: string;
  controlKind: string;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

function entryOf(value: unknown): Entry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const kind = FINDING_KINDS.find((k) => k === v.kind);
  if (!kind) return undefined;
  return { kind, step: text(v.step), statement: text(v.statement), quote: text(v.quote), controlKind: text(v.controlKind) };
}

function entriesOf(raw: unknown): unknown[] | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const findings = (raw as { findings?: unknown }).findings;
  return Array.isArray(findings) ? findings : undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Verifies drafted findings against the stored text and the charter. Identical for model and simulation. */
export function verifyDraft(input: VerifyInput): VerifyResult {
  const source = typeof input.text === "string" ? input.text : "";
  const charter = input.charter;
  const steps = new Set<string>((Array.isArray(charter?.nodes) ? charter.nodes : []).map((n) => n.id));
  const sentences = splitSentences(source);
  const folded = fold(source);

  const counts = new Map<DraftRejection, number>(REJECTION_ORDER.map((r) => [r, 0]));
  const reject = (reason: DraftRejection) => counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const notes: string[] = [];
  const kept: (SourceFinding & { tokens: Set<string> })[] = [];
  let malformed = 0;
  let inventedAuthorities = 0;

  const entries = entriesOf(input.raw);
  if (!entries) notes.push("The drafted output was not a list of findings; nothing was kept.");

  (entries ?? []).forEach((value, index) => {
    if (index >= MAX_EXAMINED) return reject("over_limit");
    const entry = entryOf(value);
    if (!entry) {
      malformed++;
      return;
    }

    // 1. Grounding: the quotation must be in the document; store the document's own characters.
    // A few characters "found" somewhere are not a quotation: the bound applies to what the drafter quoted, before
    // widening; the upper bound applies to what is stored.
    const located = locateInFolded(folded, entry.quote);
    const span = located && located.end - located.start >= MIN_QUOTE_CHARS ? widenToSentences(located, sentences) : undefined;
    const quote = span ? source.slice(span.start, span.end) : "";
    if (!span || quote.length > MAX_QUOTE_CHARS) return reject("quote_not_found");

    // 2. Safe text.
    const statement = safeStatement(entry.statement);
    if (!statement) return reject("unsafe_text");

    // 3. Code owns the numbers: a statement cannot assert a number its quotation does not contain.
    if (ungroundedNumbers(statement, quote).length > 0) return reject("ungrounded_number");

    // 3b. Regulatory statements must be sourced: no law, regulation or section the quotation does not name.
    if (ungroundedCitations(statement, quote).length > 0) {
      inventedAuthorities++;
      return reject("unsafe_text");
    }

    // 4. Step: a control must sit on a step of this charter; other findings may be about no step.
    const step = steps.has(entry.step) ? (entry.step as StepId) : null;
    if (entry.kind === "control" && step === null) return reject("invalid_step");

    // 5. Duplicates within the run.
    const tokens = tokenSet(statement);
    const duplicate = kept.some((k) => k.kind === entry.kind && k.step === step && ((k.start === span.start && k.end === span.end) || jaccard(k.tokens, tokens) >= DUPLICATE_JACCARD));
    if (duplicate) return reject("duplicate_in_run");

    // 6. Bounds.
    if (kept.length >= MAX_FINDINGS) return reject("over_limit");

    const finding: SourceFinding & { tokens: Set<string> } = { id: `F-${kept.length + 1}`, kind: entry.kind, step, statement, quote, start: span.start, end: span.end, status: "new", tokens };
    if (entry.kind === "control") {
      // The drafter's kind is a label, not a number: accept it when it is one of the five, else derive it in code.
      finding.controlKind = CONTROL_KINDS.find((k) => k === entry.controlKind) ?? classifyControlKind(quote);
      const covering = findCoveringControl({ statement, quote, step }, charter);
      if (covering) {
        finding.status = "already_covered";
        finding.coveredBy = covering.controlId;
      }
    }
    const reference = registryReference(quote);
    if (reference) finding.regulatoryRef = reference;
    kept.push(finding);
  });

  if (malformed > 0) notes.push(`${plural(malformed, "entry", "entries")} in the drafted output ${malformed === 1 ? "was" : "were"} not a finding and ${malformed === 1 ? "was" : "were"} ignored.`);
  if (inventedAuthorities > 0) {
    notes.push(
      `${plural(inventedAuthorities, "statement", "statements")} named a law, a regulation or a section that the quotation does not name and ${inventedAuthorities === 1 ? "was" : "were"} rejected (counted as unsafe text).`,
    );
  }
  if ((entries?.length ?? 0) > MAX_EXAMINED) notes.push(`Only the first ${MAX_EXAMINED} drafted entries were examined; the rest are counted as over limit.`);
  const uncitedDeadlines = kept.filter((f) => f.kind === "control" && f.controlKind === "sla" && f.status === "new" && !f.regulatoryRef).length;
  if (uncitedDeadlines > 0) {
    notes.push(
      `${plural(uncitedDeadlines, "deadline control cites", "deadline controls cite")} no entry of the regulatory registry: a company deadline, not a regulatory one. The Fineness Check reports a deadline control without a registry reference.`,
    );
  }

  return {
    findings: kept.map(({ tokens: _tokens, ...finding }) => finding),
    rejected: REJECTION_ORDER.map((reason) => ({ reason, count: counts.get(reason) ?? 0 })),
    malformed,
    notes,
  };
}
