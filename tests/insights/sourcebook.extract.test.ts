/**
 * Sourcebook · the rule-based extractor (the deterministic simulation of `charter.draft_from_source`).
 *
 * Pure functions over hand-written text and the default charter: sentence splitting with exact offsets,
 * classification, the step lexicon, the control-kind rules, determinism, and what the two shipped samples produce.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import { detectPromptInjection } from "@/core/guardrails";
import { MDL_902 } from "@/core/regulatory";
import type { ProcessCharter } from "@/core/types";
import {
  MAX_QUOTE_CHARS,
  MAX_STATEMENT_CHARS,
  buildStepLexicon,
  classifyControlKind,
  extractFindings,
  isConditional,
  isObligation,
  isOpenQuestion,
  mapToStep,
  splitSentences,
  statementOf,
} from "@/insights/sourcebook/extract";
import { SAMPLE_SOURCES } from "@/insights/sourcebook/samples";

const CHARTER = DEFAULT_PROCESS_CHARTER;
const LEXICON = buildStepLexicon(CHARTER);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

describe("splitSentences", () => {
  it("returns every sentence with offsets that slice back to exactly its text", () => {
    const text = "  First rule applies.  Second one follows!\nIs the third a question?   Last without a stop";
    const sentences = splitSentences(text);
    expect(sentences.map((s) => s.text)).toEqual(["First rule applies.", "Second one follows!", "Is the third a question?", "Last without a stop"]);
    for (const s of sentences) expect(text.slice(s.start, s.end)).toBe(s.text);
    expect(sentences[0].start).toBe(2);
  });

  it("keeps offsets exact across CRLF line endings, headings, bullets and numbered items", () => {
    const text = "Payment rules\r\n\r\n- Payments must be logged.\r\n- A second line item here.\r\n\r\n1. Numbered items count too.\r\n# Heading\r\nBody text follows the heading.";
    const sentences = splitSentences(text);
    expect(sentences.map((s) => s.text)).toEqual(["Payment rules", "Payments must be logged.", "A second line item here.", "Numbered items count too.", "Heading", "Body text follows the heading."]);
    for (const s of sentences) expect(text.slice(s.start, s.end)).toBe(s.text);
  });

  it("treats a single line break inside a paragraph as a space, so hard-wrapped sentences stay whole", () => {
    const text = "The adjuster must always confirm that the\npolicy is in force before any\npayment is approved. A new sentence.";
    const sentences = splitSentences(text);
    expect(sentences).toHaveLength(2);
    expect(sentences[0].text).toBe("The adjuster must always confirm that the\npolicy is in force before any\npayment is approved.");
    expect(text.slice(sentences[0].start, sentences[0].end)).toBe(sentences[0].text);
  });

  it("separates a heading from the paragraph under it even without a blank line", () => {
    const sentences = splitSentences("Payment\nPayments are released only after the decision.");
    expect(sentences.map((s) => s.text)).toEqual(["Payment", "Payments are released only after the decision."]);
  });

  it("keeps a numbered heading apart from the paragraph under it, and lettered items apart from each other", () => {
    const text = "3. Exceptions\nCatastrophe claims may be paid early.\n\n  a) The adjuster shall call the insured\n     within 24 hours.\n  b) Reserves must be set (rev. March) promptly.";
    const sentences = splitSentences(text);
    expect(sentences.map((s) => s.text)).toEqual([
      "Exceptions",
      "Catastrophe claims may be paid early.",
      "The adjuster shall call the insured\n     within 24 hours.",
      "Reserves must be set (rev. March) promptly.",
    ]);
    for (const s of sentences) expect(text.slice(s.start, s.end)).toBe(s.text);
  });

  it("does not split at decimals, abbreviations, initials or section marks", () => {
    const text = "A fraud score above 0.25 goes to a person, e.g. the desk lead. See MDL-902 §6A. J. Smith signs it.";
    expect(splitSentences(text).map((s) => s.text)).toEqual(["A fraud score above 0.25 goes to a person, e.g. the desk lead.", "See MDL-902 §6A.", "J. Smith signs it."]);
  });

  it("keeps a closing quote or bracket with its sentence", () => {
    const text = 'She said "never pay twice." Then she left. (It was late.)';
    expect(splitSentences(text).map((s) => s.text)).toEqual(['She said "never pay twice."', "Then she left.", "(It was late.)"]);
  });

  it("returns nothing for empty, blank or symbol-only input, and tolerates a non-string", () => {
    expect(splitSentences("")).toEqual([]);
    expect(splitSentences(" \n\t\n ")).toEqual([]);
    expect(splitSentences("--- *** ...")).toEqual([]);
    expect(splitSentences(undefined as unknown as string)).toEqual([]);
  });

  it("handles 20,000 characters without sentence punctuation in bounded time", () => {
    const text = "before the claim ".repeat(1_200).slice(0, 20_000);
    const t0 = performance.now();
    const sentences = splitSentences(text);
    const out = extractFindings(text, CHARTER);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(sentences).toHaveLength(1);
    // One 20,000-character "sentence" cannot be quoted, so nothing is drafted from it.
    expect(sentences[0].text.length).toBeGreaterThan(MAX_QUOTE_CHARS);
    expect(out.findings).toEqual([]);
  });
});

describe("classification", () => {
  it.each([
    "The adjuster must record the estimate.",
    "Payment shall follow the decision.",
    "Adjusters are required to log every call.",
    "An adjuster may not approve their own claim.",
    "We never pay before a decision.",
    "She always checks coverage first.",
    "Payment is released only after the decision.",
    "Confirm the policy before any payment is recommended.",
    "Acknowledge the claim within 15 days.",
    "Reply within 2 business days.",
    "A payout above the limit requires approval.",
    "The denial requires a second sign-off.",
    "The same person cannot both investigate and pay.",
  ])("reads %j as an obligation", (sentence) => {
    expect(isObligation(sentence)).toBe(true);
  });

  it.each(["The desk opens at nine.", "Most mornings start with the overnight queue.", "The memo is reviewed each quarter.", "Mustard is not a modal verb."])(
    "does not read %j as an obligation",
    (sentence) => {
      expect(isObligation(sentence)).toBe(false);
    },
  );

  it("recognises conditionals and open questions", () => {
    for (const s of ["If the payee differs, hold the payment.", "Pay unless the policy lapsed.", "Except when fraud is suspected, pay.", "Otherwise the claim is closed."]) expect(isConditional(s)).toBe(true);
    expect(isConditional("The adjuster verifies coverage.")).toBe(false);
    for (const s of ["Who signs this?", "It is unclear who decides.", "She was not sure.", "It depends on the adjuster.", "The limit is TBD.", "Nobody knows who covers it."]) expect(isOpenQuestion(s)).toBe(true);
    expect(isOpenQuestion("The adjuster decides.")).toBe(false);
  });

  it("an open question wins over a conditional, and a conditional wins over an obligation", () => {
    const text = [
      "If the payout is large, who must approve the payment?",
      "If the payee differs from the policyholder, the adjuster must hold the payment.",
      "The adjuster must hold the payment until the decision letter is sent.",
    ].join("\n");
    expect(extractFindings(text, CHARTER).findings.map((f) => [f.kind, f.controlKind])).toEqual([
      ["open_question", "none"],
      ["exception_path", "none"],
      ["control", "precondition"],
    ]);
  });

  it("leaves out sentences that are neither, and conditionals about nothing in the process", () => {
    const text = "The desk opens at nine and closes at five.\nIf it rains, the car park floods badly.\nIf it rains, coverage questions go to the desk lead.";
    const out = extractFindings(text, CHARTER).findings;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "exception_path", step: "verify", quote: "If it rains, coverage questions go to the desk lead." });
  });
});

describe("classifyControlKind", () => {
  it.each([
    ["Acknowledge the claim within 15 days.", "sla"],
    ["Reply no later than 2 business days after the request.", "sla"],
    ["A second reviewer must agree.", "four_eyes"],
    ["Two people must release a payout.", "four_eyes"],
    ["The lead must sign off on every denial.", "four_eyes"],
    ["Payment is released only after the decision.", "precondition"],
    ["Coverage must be confirmed before any payment.", "precondition"],
    ["The same person cannot both investigate and approve.", "segregation_of_duties"],
    ["A separate person must release the payment.", "segregation_of_duties"],
    ["Adjusters must record every call.", "evidence"],
    ["Attach the estimate to the claim.", "evidence"],
    ["The lead must retain the letter.", "evidence"],
    ["Adjusters must be polite.", "precondition"],
  ] as const)("%j is %s", (sentence, kind) => {
    expect(classifyControlKind(sentence)).toBe(kind);
  });

  it("a look-back in months is not a deadline", () => {
    expect(classifyControlKind("A second adjuster must sign off on a payout that follows a prior claim within 12 months.")).toBe("four_eyes");
  });
});

describe("mapToStep", () => {
  it.each([
    ["Every FNOL must be logged.", "intake"],
    ["Intake must record the first notice of loss.", "intake"],
    ["We acknowledge every claim in writing.", "acknowledge"],
    ["The acknowledgment must name the adjuster.", "acknowledge"],
    ["Coverage must be checked.", "verify"],
    ["Refer suspected fraud to the SIU.", "verify"],
    ["The adjuster must verify the loss date.", "verify"],
    ["Claims are graded and routed by the rules.", "grade"],
    ["A reviewer must decide large claims.", "human_review"],
    ["The desk lead's approval is required.", "human_review"],
    ["A denial must cite the provision.", "decision_notice"],
    ["The decision letter must be sent.", "decision_notice"],
    ["Payouts are released weekly.", "payment"],
    ["Funds are disbursed after the decision.", "payment"],
    ["The team must attest each file.", "compliance_close"],
    ["A claim must be closed promptly.", "compliance_close"],
  ] as const)("%j is about %s", (sentence, step) => {
    expect(mapToStep(sentence, LEXICON)).toBe(step);
  });

  it("splits 'system of record' between opening and settling by the rest of the sentence", () => {
    expect(mapToStep("The claim must exist in the system of record first.", LEXICON)).toBe("crm_open");
    expect(mapToStep("Salesforce must be updated the same day.", LEXICON)).toBe("crm_open");
    expect(mapToStep("The system of record must show the final decision.", LEXICON)).toBe("crm_settle");
    expect(mapToStep("The CRM must show the payment reference.", LEXICON)).toBe("crm_settle");
  });

  it("answers 'none' when nothing in the sentence belongs to a step", () => {
    expect(mapToStep("All desk staff must complete the annual privacy training.", LEXICON)).toBe("none");
    expect(mapToStep("", LEXICON)).toBe("none");
  });

  it("on equal scores the step named first in the sentence wins", () => {
    expect(mapToStep("Payment is released only after the decision letter has been sent.", LEXICON)).toBe("payment");
    expect(mapToStep("The decision letter must be sent before payment.", LEXICON)).toBe("decision_notice");
  });

  it("builds part of the lexicon from the charter it is given", () => {
    const edited: ProcessCharter = structuredClone(CHARTER);
    edited.nodes[0] = { ...edited.nodes[0], label: "Mailroom scanning" };
    const sentence = "The mailroom must stamp every envelope.";
    expect(mapToStep(sentence, LEXICON)).toBe("none");
    expect(mapToStep(sentence, buildStepLexicon(edited))).toBe("intake");
    expect(extractFindings(sentence, edited).findings[0]).toMatchObject({ kind: "control", step: "intake" });
  });

  it("only ever answers a step of the charter it was built from", () => {
    const small: ProcessCharter = { ...structuredClone(CHARTER), nodes: structuredClone(CHARTER.nodes).filter((n) => n.id !== "payment") };
    expect(mapToStep("Payouts are released weekly.", buildStepLexicon(small))).toBe("none");
    expect(buildStepLexicon({ ...CHARTER, nodes: undefined as unknown as ProcessCharter["nodes"] }).steps).toEqual([]);
  });
});

describe("extractFindings", () => {
  it("copies the sentence as the statement and quotes it exactly as it stands in the text", () => {
    const text = "Intro line here.\n\nThe  adjuster must\n  record every call in the claim file.\n";
    const [finding] = extractFindings(text, CHARTER).findings;
    expect(finding.quote).toBe("The  adjuster must\n  record every call in the claim file.");
    expect(text).toContain(finding.quote);
    expect(finding.statement).toBe("The adjuster must record every call in the claim file.");
  });

  it("is deterministic and does not modify its inputs", () => {
    const charter = deepFreeze(structuredClone(CHARTER));
    for (const sample of SAMPLE_SOURCES) {
      const first = extractFindings(sample.text, charter);
      const second = extractFindings(sample.text, charter);
      expect(second).toEqual(first);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    }
    expect(charter).toEqual(CHARTER);
  });

  it("cuts an over-long statement at the limit without adding anything", () => {
    const sentence = `The adjuster must record ${"every single call and letter ".repeat(12)}in the claim file.`;
    expect(sentence.length).toBeGreaterThan(MAX_STATEMENT_CHARS);
    const statement = statementOf(sentence);
    expect(statement.length).toBeLessThanOrEqual(MAX_STATEMENT_CHARS);
    expect(statement.endsWith("…")).toBe(true);
    expect(sentence.startsWith(statement.slice(0, -1))).toBe(true);
  });

  it("returns the task's schema shape for every finding", () => {
    for (const sample of SAMPLE_SOURCES) {
      for (const f of extractFindings(sample.text, CHARTER).findings) {
        expect(Object.keys(f).sort()).toEqual(["controlKind", "kind", "quote", "statement", "step"]);
        expect(f.kind === "control" ? f.controlKind !== "none" : f.controlKind === "none").toBe(true);
      }
    }
  });
});

describe("the shipped sample documents", () => {
  const [memo, notes] = SAMPLE_SOURCES;
  const table = (text: string) => extractFindings(text, CHARTER).findings.map((f) => `${f.kind} | ${f.step} | ${f.controlKind} | ${f.statement.slice(0, 44)}`);

  it("are two documents of 250 to 450 words", () => {
    expect(SAMPLE_SOURCES.map((s) => [s.title, s.kind])).toEqual([
      ["Claims desk procedure memo", "procedure"],
      ["Adjuster interview notes", "interview_notes"],
    ]);
    for (const s of SAMPLE_SOURCES) {
      const words = s.text.split(/\s+/).filter(Boolean).length;
      expect(words, s.title).toBeGreaterThanOrEqual(250);
      expect(words, s.title).toBeLessThanOrEqual(450);
      expect(s.text.length).toBeLessThanOrEqual(20_000);
    }
  });

  it("cite only sections that are entries of the regulatory registry", () => {
    const registry = new Set(Object.values(MDL_902).map((ref) => /§(\d+[A-Z]?)/.exec(ref)?.[1]));
    const cited = SAMPLE_SOURCES.flatMap((s) => [...s.text.matchAll(/§\s*(\d+[A-Z]?)/g)].map((m) => m[1]));
    expect(cited).toEqual(["6C"]);
    for (const section of cited) expect(registry.has(section)).toBe(true);
    // No other regulation, statute or code is named.
    for (const s of SAMPLE_SOURCES) expect(s.text).not.toMatch(/\b(?:U\.S\.C|C\.F\.R|Insurance Code|statute|Admin\. Code|KAR)\b/i);
  });

  it("do not read as prompt injection", () => {
    for (const s of SAMPLE_SOURCES) expect(detectPromptInjection(s.text).flagged, s.title).toBe(false);
  });

  it("the procedure memo drafts these findings", () => {
    expect(table(memo.text)).toEqual([
      "control | intake | evidence | Every first notice of loss must be logged at",
      "control | acknowledge | sla | We acknowledge notification of claim within ",
      "control | acknowledge | precondition | The acknowledgment must name the assigned ad",
      "control | acknowledge | sla | Under NAIC MDL-902 §6C, we acknowledge and r",
      "control | verify | precondition | Coverage verification must confirm the polic",
      "control | human_review | four_eyes | A second adjuster must sign off on any payou",
      "control | decision_notice | precondition | A denial letter must quote the policy provis",
      "control | payment | precondition | Payment is released only after the decision ",
      "exception_path | payment | none | If the payee named on the claim differs from",
      "control | compliance_close | evidence | Adjusters must attach the repair estimate an",
      "control | none | precondition | All desk staff must complete the annual priv",
      "open_question | human_review | none | It is unclear who approves a reopened claim ",
    ]);
  });

  it("the interview notes draft these findings", () => {
    expect(table(notes.text)).toEqual([
      "control | intake | evidence | The adjuster said every FNOL is logged the s",
      "control | verify | precondition | She always checks coverage and fraud indicat",
      "control | verify | segregation_of_duties | When a claim looks suspicious she refers it ",
      "open_question | human_review | none | A second reviewer signs off on large payouts",
      "exception_path | human_review | none | If a claimant disputes the amount, the claim",
      "control | decision_notice | evidence | A denial always goes out with the policy wor",
      "control | crm_settle | sla | The system of record must show the payment r",
      "control | compliance_close | precondition | She attests the claim file and closes the cl",
      "open_question | decision_notice | none | Who decides when two adjusters disagree abou",
      "open_question | payment | none | Nobody knows who covers the payments lead du",
    ]);
  });
});
