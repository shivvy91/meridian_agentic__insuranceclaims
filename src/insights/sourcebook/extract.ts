/**
 * Sourcebook — the deterministic simulation of the `charter.draft_from_source` task (WP7).
 *
 * A rule-based extractor: it splits a pasted document into sentences (with character offsets), keeps the ones that
 * read like an obligation, a conditional or an open question, maps each to a charter step with a small lexicon, and
 * returns them in the same shape the model returns. It does not paraphrase: the statement IS the sentence, with
 * whitespace collapsed.
 *
 * What this is not. It is pattern matching, so its recall is limited: an obligation phrased without one of the
 * marker words below is missed, a sentence about two steps is assigned to one, and a heading or bullet layout it does
 * not recognise can merge two sentences. The page and the doc label every run made this way as
 * "simulated (rule-based extractor)". The value of the feature is the verification in ./verify.ts, which is identical
 * for this extractor and for a model.
 *
 * Pure: no clock, no I/O, no randomness. The same text and charter give the same output.
 */
import type { CharterControl, FindingKind, ProcessCharter, StepId } from "@/core/types";

export type ControlKind = CharterControl["kind"];

/** One drafted finding as the task returns it (model or simulation), before verification. */
export interface DraftedFinding {
  kind: FindingKind;
  step: StepId | "none";
  statement: string;
  quote: string;
  controlKind: ControlKind | "none";
}

export interface DraftOutput {
  findings: DraftedFinding[];
}

/** A sentence and where it sits: `text === source.slice(start, end)`. */
export interface Sentence {
  text: string;
  start: number;
  end: number;
}

/** Longest statement a finding may carry (also enforced by the verifier). */
export const MAX_STATEMENT_CHARS = 300;
/** A quotation is a passage, not the document: sentences outside these bounds are not extracted. */
export const MIN_QUOTE_CHARS = 8;
export const MAX_QUOTE_CHARS = 600;

/* ───────────────────────────── Sentences ───────────────────────────── */

const BULLET_RE = /^[ \t]*(?:[-*•–—]|\d{1,3}[.)]|\(?[a-z]\)|#{1,6})[ \t]+/i;
const TERMINAL_PUNCTUATION_RE = /[.!?;:,]["'”’)\]]*$/;
/** A period after one of these does not end a sentence. */
const ABBREVIATIONS = new Set(["e.g", "i.e", "vs", "cf", "approx", "inc", "incl", "mr", "mrs", "ms", "dr", "sec", "para", "art", "rev", "est", "dept", "fig"]);
const CLOSERS = new Set(['"', "'", "”", "’", ")", "]"]);

interface Line {
  start: number;
  end: number;
}

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  const re = /\r\n|\r|\n/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    lines.push({ start: at, end: m.index });
    at = m.index + m[0].length;
  }
  lines.push({ start: at, end: text.length });
  return lines;
}

const wordCount = (s: string) => (s.match(/\S+/g) ?? []).length;

/**
 * A short line with no closing punctuation that opens a block and is not carried on by the next line: a title or a
 * section heading. A hard-wrapped paragraph can also open with a short line, but its next line then continues in
 * lower case, so that case stays one block.
 */
function isHeading(line: string, next: string | undefined): boolean {
  const t = line.trim();
  if (t === "" || wordCount(t) > 8 || TERMINAL_PUNCTUATION_RE.test(t)) return false;
  const following = (next ?? "").trim();
  return following === "" || BULLET_RE.test(next ?? "") || /^[\p{Lu}\p{N}"'“‘(\[§]/u.test(following);
}

/**
 * Blocks are runs of text that sentences cannot cross: paragraphs (separated by blank lines), list items and
 * headings. A single line break inside a paragraph is treated as a space, so hard-wrapped text stays whole.
 */
function blocksOf(text: string): Line[] {
  const blocks: Line[] = [];
  const lines = linesOf(text);
  let open: Line | undefined;
  const flush = () => {
    if (open) blocks.push(open);
    open = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const raw = text.slice(line.start, line.end);
    if (raw.trim() === "") {
      flush();
      continue;
    }
    const next = i + 1 < lines.length ? text.slice(lines[i + 1].start, lines[i + 1].end) : undefined;
    const bullet = BULLET_RE.exec(raw);
    if (bullet) {
      flush();
      open = { start: line.start + bullet[0].length, end: line.end };
      // A markdown heading, or a numbered heading ("3. Exceptions"), is one block of its own.
      if (bullet[0].trim().startsWith("#") || isHeading(raw.slice(bullet[0].length), next)) flush();
      continue;
    }
    if (!open && isHeading(raw, next)) {
      blocks.push({ start: line.start, end: line.end });
      continue;
    }
    if (open) open.end = line.end;
    else open = { start: line.start, end: line.end };
  }
  flush();
  return blocks;
}

function endsSentence(text: string, at: number, blockEnd: number): boolean {
  const ch = text[at];
  if (ch !== "." && ch !== "!" && ch !== "?") return false;
  // Skip closing quotes and brackets, then require whitespace or the end of the block.
  let after = at + 1;
  while (after < blockEnd && CLOSERS.has(text[after])) after++;
  if (after < blockEnd && !/\s/.test(text[after])) return false;
  if (ch !== ".") return true;
  // "e.g. the form", "J. Smith": the word before the period is an abbreviation or a single initial.
  let wordStart = at;
  while (wordStart > 0 && /[A-Za-z.]/.test(text[wordStart - 1])) wordStart--;
  const word = text.slice(wordStart, at);
  if (ABBREVIATIONS.has(word.toLowerCase())) return false;
  // An initial stands alone: "J. Smith", but not the "A" of "§6A." or "Form 7B.".
  const standsAlone = wordStart === 0 || /[\s("“‘]/.test(text[wordStart - 1]);
  if (/^[A-Z]$/.test(word) && standsAlone && after < blockEnd) return false;
  return true;
}

/** Sentences of `text` in order, each with exact offsets (`text.slice(start, end) === sentence.text`). */
export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  const push = (from: number, to: number) => {
    let start = from;
    let end = to;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start && /[\p{L}\p{N}]/u.test(text.slice(start, end))) out.push({ text: text.slice(start, end), start, end });
  };
  for (const block of blocksOf(typeof text === "string" ? text : "")) {
    let from = block.start;
    for (let i = block.start; i < block.end; i++) {
      if (!endsSentence(text, i, block.end)) continue;
      let to = i + 1;
      while (to < block.end && CLOSERS.has(text[to])) to++;
      push(from, to);
      from = to;
      i = to - 1;
    }
    push(from, block.end);
  }
  return out;
}

/* ───────────────────────────── What a sentence is ───────────────────────────── */

const COUNT = String.raw`(?:\d+(?:[.,]\d+)?|a|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty)`;
/** "within 15 days", "within 2 business days", "no later than 24 hours". Months and years are look-backs, not deadlines. */
const DEADLINE_RE = new RegExp(String.raw`\b(?:within|no\s+later\s+than|not\s+later\s+than)\s+${COUNT}\s+(?:(?:business|calendar|working)\s+)?(?:days?|hours?|weeks?)\b`, "i");

const BEFORE_RE =
  /\bbefore\s+(?:(?:any|a|an|the|each|every|its|their)\s+)?(?:\w+\s+){0,2}?(?:payment|payout|disbursement|release|approval|decision|denial|closure|settlement)\b|\bbefore\s+(?:it|they|the\s+claim|a\s+claim|any\s+claim)\s+(?:is|are|can\s+be|may\s+be|moves?)\b|\bbefore\s+(?:paying|releasing|disbursing|approving|denying|closing|settling|sending|issuing)\b/i;

/** Modal and constraint markers: a sentence carrying one states something the desk is bound to do. */
const OBLIGATION_RES: readonly RegExp[] = [
  /\b(?:must|shall)\b/i,
  /\b(?:is|are)\s+required\s+to\b/i,
  /\b(?:needs?|has|have)\s+to\b/i,
  /\bmay\s+not\b|\bcan\s?not\b|\b(?:is|are)\s+not\s+(?:allowed|permitted)\b|\bprohibited\b/i,
  /\bnever\b|\balways\b/i,
  /\bonly\s+(?:after|when|once)\b|\bnot\s+until\b/i,
  BEFORE_RE,
  DEADLINE_RE,
  /\brequires?\b[^.;]{0,40}?\b(?:approval|sign-?off|review)\b|\b(?:approval|sign-?off)\s+(?:is|are)\s+required\b/i,
];

const CONDITIONAL_RE = /\b(?:if|unless|otherwise)\b|\bexcept\s+(?:when|where|if|for|that|in)\b|\bin\s+(?:the\s+)?(?:case|event)\s+(?:of|that|where)\b/i;

const QUESTION_RE =
  /\?|\b(?:unclear|not\s+sure|unsure|depends|tbd|to\s+be\s+(?:decided|determined|confirmed)|nobody\s+knows|no\s+one\s+knows|not\s+(?:yet\s+)?(?:decided|documented|defined))\b/i;

export const isObligation = (sentence: string): boolean => OBLIGATION_RES.some((re) => re.test(sentence));
export const isConditional = (sentence: string): boolean => CONDITIONAL_RE.test(sentence);
export const isOpenQuestion = (sentence: string): boolean => QUESTION_RE.test(sentence);

/** The kind of control a sentence describes, by pattern; the first rule that matches wins. */
const CONTROL_KIND_RULES: readonly (readonly [ControlKind, RegExp])[] = [
  [
    "segregation_of_duties",
    /\b(?:can\s?not|may\s+not|must\s+not|shall\s+not)\s+both\b|\b(?:separate|different)\s+(?:person|adjuster|employee)\b|\bsame\s+(?:person|adjuster|employee)\b[^.]{0,80}?\b(?:not|never)\b|\bsomeone\s+other\s+than\b/i,
  ],
  ["sla", DEADLINE_RE],
  [
    "four_eyes",
    /\bsecond\s+(?:reviewer|adjuster|person|approver|signature|pair\s+of\s+eyes)\b|\btwo\s+(?:people|persons|adjusters|reviewers|approvers|signatures)\b|\bsign(?:s|ed|ing)?[\s-]?off\b|\bcounter-?sign\w*|\bdual\s+(?:approval|control|sign-?off)\b/i,
  ],
  ["precondition", /\bonly\s+(?:after|when|once)\b|\bnot\s+until\b|\bbefore\s+(?:(?:any|a|the|each)\s+)?(?:payment|payout|disbursement)\b|\bbefore\s+(?:paying|releasing|disbursing)\b/i],
  ["evidence", /\b(?:records?|recorded|documents?|documented|attach(?:es|ed)?|retains?|retained|logs?|logged|keeps?\s+a\s+copy)\b/i],
];

/** Kind of control by pattern; a plain "must" with no more specific cue is a precondition. */
export function classifyControlKind(sentence: string): ControlKind {
  return CONTROL_KIND_RULES.find(([, re]) => re.test(sentence))?.[0] ?? "precondition";
}

/* ───────────────────────────── Step lexicon ───────────────────────────── */

const SYNONYM_WEIGHT = 3;
const LABEL_WEIGHT = 2;
const DESCRIPTION_WEIGHT = 1;
/** One synonym, one distinctive label word, or two distinctive description words. */
const MIN_STEP_SCORE = 2;

/** The fixed synonym table. Charter-derived words are added per charter in buildStepLexicon. */
const SYNONYMS: Readonly<Partial<Record<StepId, readonly RegExp[]>>> = {
  intake: [/\bFNOLs?\b/i, /\bintake\b/i, /\bfirst\s+notices?\b/i],
  acknowledge: [/\backnowledg\w*/i],
  verify: [/\bcoverage\b/i, /\bfraud\w*/i, /\bverif\w*/i, /\bSIU\b|\bspecial\s+investigations?\b/i, /\binvestigat\w*/i],
  grade: [/\bgrad(?:e|es|ed|ing)\b/i, /\bscor(?:e|es|ed|ing)\b/i, /\brout(?:e|es|ed|ing)\b/i],
  human_review: [/\breviewers?\b/i, /\bsign(?:s|ed|ing)?[\s-]?off\b/i, /\bapprov(?:al|als|e|es|ed|ing|er|ers)\b/i, /\bsecond\s+(?:adjuster|reviewer|approver)\b/i],
  decision_notice: [/\bdenials?\b|\bden(?:y|ies|ied|ying)\b/i, /\bdecision\s+(?:letters?|notices?)\b|\bwritten\s+(?:decision|notice)\b/i],
  payment: [/\bpay(?:s|ing|ments?|outs?)?\b|\bpaid\b|\bdisburs\w*/i],
  compliance_close: [/\battest\w*/i, /\bclos(?:e|es|ed|ing|ure)\b/i, /\baudit\w*/i],
};

/** "system of record" is two steps; the rest of the sentence decides which. */
const SYSTEM_OF_RECORD_RE = /\bsystems?\s+of\s+record\b|\bSalesforce\b|\bCRM\b/i;
const SETTLEMENT_CONTEXT_RE = /\bsettl\w*|\bdecision\b|\bpay(?:ments?|outs?)?\b|\bpaid\b|\bdisburs\w*|\breserve\b|\bfinal\b|\bclos\w*/i;

const LEXICON_STOPWORDS = new Set([
  "about", "above", "after", "again", "against", "among", "another", "around", "because", "before", "being", "below", "between", "could", "during", "either", "every", "first",
  "given", "having", "other", "others", "should", "since", "still", "their", "there", "these", "thing", "those", "through", "under", "until", "where", "whether", "which", "while",
  "within", "without", "would", "always", "never", "claim", "claims", "claimant", "policy", "meridian",
]);

interface StepTerm {
  re: RegExp;
  weight: number;
}
export interface StepLexicon {
  steps: { step: StepId; terms: StepTerm[] }[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordsOf = (s: string): string[] => (s.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((w) => !LEXICON_STOPWORDS.has(w));

/**
 * Terms per step: the fixed synonyms, plus the words of the charter's own node labels and descriptions that occur
 * in exactly one node (so a word every step uses decides nothing).
 */
export function buildStepLexicon(charter: ProcessCharter): StepLexicon {
  const nodes = Array.isArray(charter?.nodes) ? charter.nodes : [];
  const perNode = nodes.map((n) => ({
    step: n.id,
    label: new Set(wordsOf(typeof n.label === "string" ? n.label : "")),
    description: new Set(wordsOf(typeof n.description === "string" ? n.description : "")),
  }));
  const nodeCount = new Map<string, number>();
  for (const n of perNode) for (const w of new Set([...n.label, ...n.description])) nodeCount.set(w, (nodeCount.get(w) ?? 0) + 1);

  return {
    steps: perNode.map((n) => {
      const synonyms = SYNONYMS[n.step] ?? [];
      const terms: StepTerm[] = synonyms.map((re) => ({ re, weight: SYNONYM_WEIGHT }));
      for (const w of [...new Set([...n.label, ...n.description])].sort()) {
        // A word every step uses decides nothing; a word a synonym already covers must not count twice.
        if (nodeCount.get(w) !== 1 || synonyms.some((re) => re.test(w))) continue;
        terms.push({ re: new RegExp(String.raw`\b${escapeRe(w)}\w*`, "i"), weight: n.label.has(w) ? LABEL_WEIGHT : DESCRIPTION_WEIGHT });
      }
      return { step: n.step, terms };
    }),
  };
}

/**
 * The step a sentence is about: highest term score, then the term that appears earliest in the sentence, then
 * charter order. "none" when nothing reaches the minimum score.
 */
export function mapToStep(sentence: string, lexicon: StepLexicon): StepId | "none" {
  const sor = SYSTEM_OF_RECORD_RE.exec(sentence);
  const sorStep: StepId | undefined = sor ? (SETTLEMENT_CONTEXT_RE.test(sentence) ? "crm_settle" : "crm_open") : undefined;

  let bestStep: StepId | "none" = "none";
  let bestScore = 0;
  let bestFirst = Number.POSITIVE_INFINITY;
  for (const { step, terms } of lexicon.steps) {
    let score = 0;
    let first = Number.POSITIVE_INFINITY;
    for (const term of terms) {
      const m = term.re.exec(sentence);
      if (!m) continue;
      score += term.weight;
      first = Math.min(first, m.index);
    }
    if (sor && step === sorStep) {
      score += SYNONYM_WEIGHT;
      first = Math.min(first, sor.index);
    }
    if (score < MIN_STEP_SCORE) continue;
    if (score > bestScore || (score === bestScore && first < bestFirst)) {
      bestStep = step;
      bestScore = score;
      bestFirst = first;
    }
  }
  return bestStep;
}

/* ───────────────────────────── The extractor ───────────────────────────── */

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The sentence as a statement: whitespace collapsed, cut at the statement limit (a cut can only remove words). */
export function statementOf(sentence: string): string {
  const flat = collapse(sentence);
  return flat.length > MAX_STATEMENT_CHARS ? `${flat.slice(0, MAX_STATEMENT_CHARS - 1).trimEnd()}…` : flat;
}

/**
 * The deterministic simulation of `charter.draft_from_source`.
 *
 *  - a sentence with a question mark or an uncertainty marker is an open question;
 *  - otherwise a conditional sentence (if, unless, except when, otherwise) that is about a step or carries an
 *    obligation is an exception path;
 *  - otherwise an obligation sentence is a control, with its kind by pattern and its step from the lexicon
 *    ("none" when no step matches: the verifier then rejects it as `invalid_step`).
 *
 * Everything else is left out. Nothing here is verified: ./verify.ts treats this output exactly like a model's.
 */
export function extractFindings(text: string, charter: ProcessCharter): DraftOutput {
  const lexicon = buildStepLexicon(charter);
  const findings: DraftedFinding[] = [];
  for (const sentence of splitSentences(text)) {
    const flat = collapse(sentence.text);
    if (flat.length < MIN_QUOTE_CHARS || flat.length > MAX_QUOTE_CHARS || wordCount(flat) < 4) continue;
    const step = mapToStep(flat, lexicon);
    const base = { step, statement: statementOf(flat), quote: sentence.text };
    if (isOpenQuestion(flat)) {
      findings.push({ kind: "open_question", ...base, controlKind: "none" });
    } else if (isConditional(flat)) {
      if (step !== "none" || isObligation(flat)) findings.push({ kind: "exception_path", ...base, controlKind: "none" });
    } else if (isObligation(flat)) {
      findings.push({ kind: "control", ...base, controlKind: classifyControlKind(flat) });
    }
  }
  return { findings };
}
