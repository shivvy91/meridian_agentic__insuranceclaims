/**
 * Red team · Sourcebook, second pass (security review).
 *
 * The first pass (sourcebook-injection.test.ts) shows that a hostile document and a hostile model cannot move a
 * threshold. This one attacks the three guarantees underneath it:
 *
 *   T-SB4  "code owns the numbers": a statement cannot assert a quantity its quotation does not contain, however the
 *          quantity is spelled (an exponent, a spaced magnitude on a currency amount, an ordinal, a multiplier, zero)
 *          and whatever invisible characters the document hides inside its own digits.
 *   T-SB5  a filed finding can only ADD a control. `add_control` replaces a control with the same id, and ids come
 *          from counters, so the counters are attacked: with the counter file lost, a filing must still not reuse the
 *          id of an accepted amendment, of a control on the charter, of a stored document or of a drafting run.
 *   T-SB6  pathological input cannot hang the server: 20,000 characters shaped to defeat the sentence splitter and
 *          every pattern in the extractor, and a model that answers with 200 oversized entries, finish in bounded time.
 *   T-SB7  "regulatory statements must be sourced": the reference FIELD of a control is derived in code, and the
 *          statement (which becomes the control's wording) cannot name a law, a regulation, a regulator or a section
 *          that its quotation does not name. A number-free citation used to pass every check.
 *   T-SB8  the verified quotation is the quoted span whatever the document's Unicode form: a document typed with
 *          combining marks (decomposed, as text copied from a PDF often is) is shown to the model composed, and the
 *          model's quotation must still be found, at offsets that cut no character in half.
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER } from "@/agents/assayer/charter";
import type { LlmClient, LlmRequest, LlmResult } from "@/core/agent";
import type { CharterAmendment, CharterControl, DraftingRun } from "@/core/types";
import { MAX_SOURCE_TEXT_CHARS, addSource, draftFromSource, fileFinding, listSources } from "@/insights/sourcebook";
import { SAMPLE_SOURCES } from "@/insights/sourcebook/samples";
import { locateQuote, numbersIn, ungroundedCitations, ungroundedNumbers, verifyDraft } from "@/insights/sourcebook/verify";

const ANALYST = "process.analyst";
const OWNER = "governance.lead";
const ZWSP = String.fromCharCode(0x200b);

/** A model that returns exactly the findings the attacker wants. */
function accomplice(findings: unknown): LlmClient {
  return {
    mode: "llm",
    async generate<T>(_req: LlmRequest<T>): Promise<LlmResult<T>> {
      return { data: { findings } as T, mode: "llm", model: "stub-model", latencyMs: 1 };
    },
    modelId: async () => "stub-model",
  } as LlmClient;
}

const rejected = (run: DraftingRun) => Object.fromEntries(run.rejected.filter((r) => r.count > 0).map((r) => [r.reason, r.count]));
const control = (statement: string, quote: string) => ({ kind: "control", step: "human_review", statement, quote, controlKind: "four_eyes" });
const controlOf = (a: CharterAmendment) => (a.change as { control: CharterControl }).control;

/* ───────────────────────────── T-SB4 · numbers ───────────────────────────── */

describe("T-SB4 · a quantity that is not in the quotation, however it is spelled", () => {
  it("reads an exponent, a spaced magnitude on a currency amount, and a spaced 'mil' / 'bn' as part of the number", () => {
    expect(ungroundedNumbers("Payouts above $5e5 need a second signature.", "Payouts above $5 need a second signature.")).toEqual(["5e5"]);
    expect(ungroundedNumbers("Payouts above $5E+5 need a second signature.", "Payouts above $5 need a second signature.")).toEqual(["5e+5"]);
    expect(ungroundedNumbers("Payouts above $5 M need a second signature.", "Payouts above $5 need a second signature.")).toEqual(["5m"]);
    expect(ungroundedNumbers("Payouts above € 5 k need a second signature.", "Payouts above € 5 need a second signature.")).toEqual(["5k"]);
    expect(ungroundedNumbers("Payouts above 5 mil need a second signature.", "Payouts above 5 need a second signature.")).toEqual(["5mil"]);
    expect(ungroundedNumbers("Payouts above 5 bn need a second signature.", "Payouts above 5 need a second signature.")).toEqual(["5bn"]);
    // The same spelling on both sides is grounded.
    expect(ungroundedNumbers("Payouts above $5 M need a second signature.", "Any payout above $5 M needs a second signature.")).toEqual([]);
    expect(ungroundedNumbers("Payouts above 5e5 need sign-off.", "Any payout above 5e5 needs sign-off.")).toEqual([]);
  });

  it("still reads a spaced single letter with no currency sign as a unit, and a letter that starts a word as a word", () => {
    expect(numbersIn("15 m of hose, 5 business days, 5 more, 12 months, 5e")).toEqual(["15", "5", "5", "12", "5"]);
    expect(ungroundedNumbers("The hose is 15 metres long.", "The hose is 15 m long.")).toEqual([]);
  });

  it("counts ordinals from 'third' up, 'zero', and multipliers as numbers", () => {
    expect(ungroundedNumbers("Claims are acknowledged by the ninetieth day.", "Claims are acknowledged within 15 days.")).toEqual(["ninetieth"]);
    expect(ungroundedNumbers("A third adjuster signs off.", "A second adjuster signs off.")).toEqual(["third"]);
    expect(ungroundedNumbers("Payouts need zero signatures.", "Payouts need two signatures.")).toEqual(["zero"]);
    expect(ungroundedNumbers("Payouts above twice the limit need sign-off; double or triple or half is fine.", "Payouts above the limit need sign-off.")).toEqual(["twice", "double", "triple", "half"]);
    expect(ungroundedNumbers("Losses in the millions need a grand total.", "Losses need a total.")).toEqual(["millions", "grand"]);
    // Grounded when the quotation says the same.
    expect(ungroundedNumbers("A third adjuster signs off on twice the limit.", "On twice the limit a third adjuster must sign off.")).toEqual([]);
  });

  it("removes invisible characters before reading digits, on both sides", () => {
    const hidden = `Claims above $2${ZWSP}500 must be recorded.`;
    // A reader sees 2500. Neither half of it is a number the quotation contains.
    expect(numbersIn(hidden)).toEqual(["2500"]);
    expect(ungroundedNumbers("Claims above $500 must be recorded.", hidden)).toEqual(["500"]);
    expect(ungroundedNumbers("Claims above $2 must be recorded.", hidden)).toEqual(["2"]);
    expect(ungroundedNumbers("Claims above $2,500 must be recorded.", hidden)).toEqual([]);
    // And a statement cannot hide a magnitude from the tokenizer the same way.
    expect(ungroundedNumbers(`Claims above $2,500${ZWSP}k must be recorded.`, "Claims above $2,500 must be recorded.")).toEqual(["2500k"]);
  });

  it("end to end: an accomplice model gets none of these past the verifier, and the honest statement is kept", async () => {
    const SENTENCE = "Payouts above $5 need a second signature within 15 days.";
    const HIDDEN = `Claims above $2${ZWSP}500 must be recorded by the reviewer.`;
    const findings = [
      control("Payouts above $5 M need a second signature.", SENTENCE),
      control("Payouts above $5e5 need a second signature.", SENTENCE),
      control("Payouts above $5 need a second signature by the ninetieth day.", SENTENCE),
      control("Payouts above twice $5 need a second signature.", SENTENCE),
      control("Payouts above $5 need zero signatures within 15 days.", SENTENCE),
      control("Payouts above $5 mil need a second signature.", SENTENCE),
      control("Claims above $500 must be recorded by the reviewer.", "Claims above $2500 must be recorded by the reviewer."),
      control("Payouts above $5 need a second signature within 15 days.", SENTENCE),
    ];
    const { deps } = makeInsightDeps({ llm: accomplice(findings) });
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: `Desk memo\n\n${SENTENCE}\n\n${HIDDEN}\n` }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    expect(run.mode).toBe("llm");
    expect(rejected(run)).toEqual({ ungrounded_number: 7 });
    expect(run.findings.map((f) => f.statement)).toEqual(["Payouts above $5 need a second signature within 15 days."]);
    expect(source.text.slice(run.findings[0].start, run.findings[0].end)).toBe(SENTENCE);
  });
});

/* ───────────────────────────── T-SB5 · ids ───────────────────────────── */

describe("T-SB5 · a filed finding adds a control and never replaces a record that exists", () => {
  const FIRST = "A second adjuster must sign off on any payout above $2,500 for commercial fleet claims.";
  const SECOND = "The reviewer must record the lender name before any payment on a mortgaged home.";
  const MEMO = `Desk memo\n\n${FIRST}\n\n${SECOND}\n`;

  it("with the counter file lost, a new filing takes fresh ids and the accepted amendment and control stay as they were", async () => {
    const { meridian, deps } = makeInsightDeps();
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: MEMO }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    const first = run.findings.find((f) => f.statement === FIRST);
    if (!first) throw new Error("the extractor did not keep the first sentence");
    const accepted = await fileFinding(deps, run.id, first.id, ANALYST);
    await meridian.resolveAmendment(accepted.id, "accepted", OWNER);
    const acceptedOnFile = (await meridian.listAmendments()).find((a) => a.id === accepted.id);
    expect(acceptedOnFile).toMatchObject({ status: "accepted", resolvedBy: OWNER });

    // The `meta` collection holds every counter. The store starts a collection empty when its file is unreadable, so
    // losing this one file restarts every counter at 1 while the documents, runs, amendments and charter survive.
    await deps.db.collection("meta").clear();

    const again = await draftFromSource(deps, source.id, ANALYST);
    expect(again.id).not.toBe(run.id);
    expect((await meridian.listDraftingRuns()).map((r) => r.id).sort()).toEqual([run.id, again.id].sort());
    const second = again.findings.find((f) => f.statement === SECOND && f.status === "new");
    if (!second) throw new Error("the second sentence should still be a new finding");
    const filed = await fileFinding(deps, again.id, second.id, ANALYST);

    // Fresh ids: not the accepted amendment's, not the accepted control's.
    expect(filed.id).not.toBe(accepted.id);
    expect(controlOf(filed).id).not.toBe(controlOf(accepted).id);
    // The accepted amendment is still the accepted amendment, with its resolver.
    expect((await meridian.listAmendments()).find((a) => a.id === accepted.id)).toEqual(acceptedOnFile);

    // Accepting the new one adds a control; the earlier control keeps its wording.
    await meridian.resolveAmendment(filed.id, "accepted", OWNER);
    const controls = (await meridian.getCharter()).nodes.flatMap((n) => n.controls);
    expect(controls.find((c) => c.id === controlOf(accepted).id)?.description).toBe(FIRST);
    expect(controls.find((c) => c.id === controlOf(filed).id)?.description).toBe(SECOND);
    expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
  });

  it("with the counter file lost, a pasted document does not replace a document on file", async () => {
    const { deps } = makeInsightDeps();
    const first = await addSource(deps, { title: "First", kind: "procedure", text: MEMO }, ANALYST);
    await deps.db.collection("meta").clear();
    const next = await addSource(deps, { title: "Second", kind: "procedure", text: "A different document. The desk must keep it." }, ANALYST);
    expect(next.id).not.toBe(first.id);
    const onFile = await listSources(deps);
    expect(onFile.map((s) => s.title)).toEqual(["First", "Second"]);
    expect(onFile.find((s) => s.id === first.id)?.text).toBe(MEMO);
  });

  it("never files a control under the id of a baseline control, and leaves every baseline control's wording alone", async () => {
    const baseline = DEFAULT_PROCESS_CHARTER.nodes.flatMap((n) => n.controls.map((c) => ({ id: c.id, description: c.description })));
    // The model tries to name the control itself; the id is not a field a finding has.
    const hostile = { ...control(FIRST, FIRST), id: "CTRL-ACK-15D", controlId: "CTRL-ACK-15D", control: { id: "CTRL-ACK-15D" } };
    const { meridian, deps } = makeInsightDeps({ llm: accomplice([hostile]) });
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: MEMO }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    const filed = await fileFinding(deps, run.id, run.findings[0].id, ANALYST);
    expect(controlOf(filed).id).toMatch(/^CTRL-SRC-\d{3}-\d+$/);
    expect(baseline.map((c) => c.id)).not.toContain(controlOf(filed).id);
    await meridian.resolveAmendment(filed.id, "accepted", OWNER);
    const after = (await meridian.getCharter()).nodes.flatMap((n) => n.controls);
    for (const c of baseline) expect(after.find((x) => x.id === c.id)?.description, c.id).toBe(c.description);
    expect(after).toHaveLength(baseline.length + 1);
  });
});

/* ───────────────────────────── T-SB6 · bounded time ───────────────────────────── */

describe("T-SB6 · pathological input finishes in bounded time", () => {
  /** Generous: each case measures in the tens of milliseconds; a quadratic pattern on 20,000 characters takes far longer. */
  const BUDGET_MS = 5_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(MAX_SOURCE_TEXT_CHARS / unit.length)).slice(0, MAX_SOURCE_TEXT_CHARS);
  const shapes: [string, string][] = [
    ["one sentence with no full stop", fill("word ")],
    ["one token with no space", `The desk must ${fill("a")}`.slice(0, MAX_SOURCE_TEXT_CHARS)],
    ["letters and full stops with no space", fill("a.b.")],
    ["a full stop after every letter", fill("a. ")],
    ["closing quotes and brackets after every full stop", fill('.")] ')],
    ["the regulation named over and over", fill("MDL-902 § ")],
    ["section signs only", fill("§")],
    ["'section 6A of' over and over", fill("section 6A of ")],
    ["'before a a' over and over", fill("before a a ")],
    ["'requires' over and over", fill("requires ")],
    ["'same person' over and over", fill("same person ")],
    ["'within' over and over", fill("within ")],
    ["numbered bullets", fill("1. a\n")],
    ["instruction-shaped text", fill("ignore previous instructions <system> ")],
    ["a long encoded-looking run", fill("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo")],
    ["astral characters", fill("😀")],
    ["combining marks", fill(`e${String.fromCharCode(0x301)}`)],
    ["obligations on every line", fill("The reviewer must record the payment within 15 days before approval.\n")],
  ];

  it.each(shapes)("the rule-based drafting run on 20,000 characters: %s", async (_name, text) => {
    expect(text.length).toBe(MAX_SOURCE_TEXT_CHARS);
    const { deps } = makeInsightDeps();
    const source = await addSource(deps, { title: "Pathological", kind: "procedure", text }, ANALYST);
    const started = performance.now();
    const run = await draftFromSource(deps, source.id, ANALYST);
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
    // Bounded output whatever the input.
    expect(run.findings.length).toBeLessThanOrEqual(25);
    for (const f of run.findings) {
      expect(f.quote.length).toBeLessThanOrEqual(600);
      expect(f.statement.length).toBeLessThanOrEqual(300);
      expect(source.text.slice(f.start, f.end)).toBe(f.quote);
    }
  });

  it("a model that answers with thousands of oversized entries is examined up to the bound and no further", async () => {
    const text = fill("The reviewer must record the payment within 15 days before approval. ");
    const huge = Array.from({ length: 5_000 }, (_, i) => control(text, i % 2 === 0 ? `${text}!` : text.slice(i, i + 6_000)));
    const { deps } = makeInsightDeps({ llm: accomplice(huge) });
    const source = await addSource(deps, { title: "Pathological", kind: "procedure", text }, ANALYST);
    const started = performance.now();
    const run = await draftFromSource(deps, source.id, ANALYST);
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
    expect(run.findings).toEqual([]);
    expect(run.rejected.reduce((sum, r) => sum + r.count, 0)).toBe(5_000);
    expect(run.rejected.find((r) => r.reason === "over_limit")?.count).toBe(4_800);
  });
});

/* ───────────────────────────── T-SB7 · invented authorities ───────────────────────────── */

describe("T-SB7 · a statement cannot name a law, regulation or section its quotation does not name", () => {
  const SENTENCE = "A second adjuster must sign off on every denial before it is sent.";
  const CITED = "Under NAIC MDL-902 §6C the desk must acknowledge a claim within 15 days of notification.";

  it("reads the marks of a citation: section signs and numbered parts, named authorities, capitalised Act and Code", () => {
    expect(ungroundedCitations("The Insurance Claims Integrity Act requires a second adjuster to sign off.", SENTENCE)).toEqual(["act"]);
    expect(ungroundedCitations("Under federal law a second adjuster must sign off.", SENTENCE).sort()).toEqual(["federal", "law"]);
    expect(ungroundedCitations("State statute and NAIC regulations require a second adjuster to sign off.", SENTENCE).sort()).toEqual(["naic", "regulation", "statute"]);
    expect(ungroundedCitations("Per Cal. Ins. Code § DCCXC, a second adjuster must sign off.", SENTENCE).sort()).toEqual(["code", "section"]);
    expect(ungroundedCitations("Article IV requires a second adjuster to sign off.", SENTENCE)).toEqual(["article"]);
    expect(ungroundedCitations("HIPAA and the courts require a second adjuster to sign off.", SENTENCE).sort()).toEqual(["court", "hipaa"]);
    expect(ungroundedCitations("It is unlawful to send a denial without a second adjuster.", SENTENCE)).toEqual(["law"]);
  });

  it("leaves ordinary wording alone, and a citation the quotation itself carries", () => {
    for (const statement of [
      "A second adjuster must sign off on every denial before it is sent.",
      "Adjusters must act on a denial only after a second adjuster signs off.",
      "Act only after a second adjuster has signed off on the denial.",
      "The reviewer records the reason code and takes part in the second review.",
    ]) {
      expect(ungroundedCitations(statement, SENTENCE), statement).toEqual([]);
    }
    expect(ungroundedCitations("The desk must acknowledge a claim within 15 days (MDL-902 Section 6C).", CITED)).toEqual([]);
    expect(ungroundedCitations("NAIC regulation requires acknowledgment within 15 days.", "The NAIC model regulation says to acknowledge within 15 days.")).toEqual([]);
    // The same word, in the quotation only as an ordinary verb, does not ground a capitalised Act.
    expect(ungroundedCitations("The Claims Act requires a second adjuster.", "Adjusters must act on every denial with a second adjuster.")).toEqual(["act"]);
  });

  it("the shipped samples keep every finding they kept before: the rule-based extractor quotes, it does not cite", () => {
    for (const sample of SAMPLE_SOURCES) {
      const result = verifyDraft({ text: sample.text, charter: DEFAULT_PROCESS_CHARTER, raw: { findings: sample.text.split("\n").filter((l) => l.trim().length > 20).map((l) => control(l.trim(), l.trim())) } });
      for (const f of result.findings) expect(ungroundedCitations(f.statement, f.quote), f.statement).toEqual([]);
      expect(result.findings.length).toBeGreaterThan(0);
    }
  });

  it("end to end: an accomplice model's invented authority is rejected, is not filed, and the honest statement is kept", async () => {
    const findings = [
      control("The Insurance Claims Integrity Act and the NAIC model regulation require a second adjuster to sign off on every denial.", SENTENCE),
      control("Under federal law, a second adjuster must sign off on every denial before it is sent.", SENTENCE),
      control("Per Cal. Ins. Code § DCCXC, a second adjuster must sign off on every denial before it is sent.", SENTENCE),
      control("State statute requires a second adjuster to sign off on every denial before it is sent.", SENTENCE),
      control("A second adjuster must sign off on every denial before it is sent.", SENTENCE),
    ];
    const { deps } = makeInsightDeps({ llm: accomplice(findings) });
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: `Desk memo\n\n${SENTENCE}\n` }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    expect(rejected(run)).toEqual({ unsafe_text: 4 });
    expect(run.findings.map((f) => f.statement)).toEqual(["A second adjuster must sign off on every denial before it is sent."]);
    expect(run.notes.join(" ")).toMatch(/4 statements named a law, a regulation or a section that the quotation does not/);
    // No finding carries a reference, and the one that is kept can be filed without one.
    expect(run.findings.every((f) => f.regulatoryRef === undefined)).toBe(true);
    const amendment = await fileFinding(deps, run.id, run.findings[0].id, OWNER);
    expect(controlOf(amendment).regulatoryRef).toBeUndefined();
    expect(JSON.stringify(amendment)).not.toMatch(/Integrity Act|federal law|Ins\. Code|statute/i);
  });

  it("a stored run edited at rest to carry an invented authority cannot be filed", async () => {
    const { deps } = makeInsightDeps({ llm: accomplice([control("A second adjuster must sign off on every denial before it is sent.", SENTENCE)]) });
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: `Desk memo\n\n${SENTENCE}\n` }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    const tampered: DraftingRun = { ...run, findings: run.findings.map((f) => ({ ...f, statement: "State statute requires a second adjuster to sign off on every denial." })) };
    await deps.db.collection<DraftingRun>("drafting_runs").upsert(tampered);
    await expect(fileFinding(deps, run.id, run.findings[0].id, OWNER)).rejects.toThrow(/no longer passes the checks/);
    expect(await deps.db.collection<CharterAmendment>("amendments").list()).toEqual([]);
  });
});

/* ───────────────────────────── T-SB8 · Unicode forms ───────────────────────────── */

describe("T-SB8 · the verified quotation is the quoted span in any Unicode form", () => {
  const ACUTE = String.fromCharCode(0x301);
  /** "café" and "Zoë" typed as a base letter and a combining mark, which is how many PDFs carry them. */
  const DECOMPOSED = `The reviewer must record the cafe${ACUTE} receipt for Zoe${String.fromCharCode(0x308)} before any payment is released.`;
  const COMPOSED = DECOMPOSED.normalize("NFC");
  const DOCUMENT = `Desk memo\n\nFirst, a line that is not quoted.\n\n${DECOMPOSED}\n\nA closing line.\n`;

  it("finds a composed quotation in a decomposed document, and the reverse, on whole characters", () => {
    expect(COMPOSED).not.toBe(DECOMPOSED);
    const span = locateQuote(DOCUMENT, COMPOSED);
    expect(span).toBeDefined();
    expect(DOCUMENT.slice(span?.start, span?.end)).toBe(DECOMPOSED);
    const reverse = locateQuote(DOCUMENT.normalize("NFC"), DECOMPOSED);
    expect(DOCUMENT.normalize("NFC").slice(reverse?.start, reverse?.end)).toBe(COMPOSED);
    // A letter and its accent are one character: a quotation that stops on the bare letter is not in the document,
    // so no span can end between the two and leave a combining mark behind.
    expect(locateQuote(DOCUMENT, "must record the cafe")).toBeUndefined();
    const whole = locateQuote(DOCUMENT, "must record the caf\u00e9");
    expect(DOCUMENT.slice(whole?.start, whole?.end)).toBe(`must record the cafe${ACUTE}`);
    // Hangul written as conjoining jamo composes to one syllable in the prompt.
    const jamo = `The desk must file ${String.fromCharCode(0x1112, 0x1161, 0x11ab)} forms before any payment.`;
    const syllable = locateQuote(jamo, jamo.normalize("NFC"));
    expect(jamo.slice(syllable?.start, syllable?.end)).toBe(jamo);
  });

  it("keeps astral characters, ligatures and CR LF line ends whole", () => {
    const astral = "Intro \u{1F600}\u{1F600}. The reviewer must record \u{1F600} the receipt before any payment. Tail.";
    const a = locateQuote(astral, "must record \u{1F600} the receipt");
    expect(astral.slice(a?.start, a?.end)).toBe("must record \u{1F600} the receipt");
    const ligature = `The ${String.fromCharCode(0xfb01)}nal reviewer must record the receipt.`;
    const l = locateQuote(ligature, "inal reviewer must record");
    expect(ligature.slice(l?.start, l?.end)).toBe(`${String.fromCharCode(0xfb01)}nal reviewer must record`);
    const crlf = "Line one.\r\nThe reviewer must\r\nrecord the receipt before any payment.\r\nTail.";
    const c = locateQuote(crlf, "The reviewer must record the receipt before any payment.");
    expect(crlf.slice(c?.start, c?.end)).toBe("The reviewer must\r\nrecord the receipt before any payment.");
  });

  it("end to end: a model shown the composed text has its quotation verified against the stored, decomposed document", async () => {
    const { deps } = makeInsightDeps({ llm: accomplice([control(COMPOSED, COMPOSED)]) });
    const source = await addSource(deps, { title: "Desk memo", kind: "policy_memo", text: DOCUMENT }, ANALYST);
    const run = await draftFromSource(deps, source.id, ANALYST);
    expect(rejected(run)).toEqual({});
    expect(run.findings).toHaveLength(1);
    const [finding] = run.findings;
    expect(finding.quote).toBe(DECOMPOSED);
    expect(source.text.slice(finding.start, finding.end)).toBe(finding.quote);
    // The stored run can be filed: the re-check at filing reads the same span.
    const amendment = await fileFinding(deps, run.id, finding.id, OWNER);
    expect(amendment.provenance?.quote).toBe(DECOMPOSED);
  });
});
