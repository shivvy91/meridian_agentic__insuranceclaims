/**
 * Sourcebook — LLM contract for the one task this feature adds: `charter.draft_from_source` (WP7).
 *
 * The model reads one pasted document and drafts findings: statements about the claims process, each with the
 * sentence it rests on. That is all it does. It never proposes a threshold, never supplies a regulatory reference
 * and never files anything; whatever it returns goes through ./verify.ts before a person sees it.
 *
 * Trust boundary: the document is untrusted text. It is fenced with `wrapUntrusted`, the system prompt carries
 * UNTRUSTED_CONTENT_POLICY, and the hard guarantees are in code (grounding, the number guard, the text screen, the
 * bounds, and the fact that a finding can only ever become a declared `add_control`).
 *
 * Schema: z.object / z.string / z.enum / z.array only, every field required ("none" stands for "not applicable").
 */
import { z } from "zod";
import { CANONICAL_STEP_ORDER } from "@/agents/assayer/charter";
import { DEFAULT_UNTRUSTED_MAX_CHARS, UNTRUSTED_CONTENT_POLICY, sanitizeUntrustedText, wrapUntrusted } from "@/core/guardrails";
import type { ProcessCharter, SourceDocument } from "@/core/types";
import type { DraftOutput } from "./extract";
import { MAX_FINDINGS } from "./verify";

/** Audit label of the task (`llm.generate` events and the AI Operations page). */
export const DRAFT_TASK = "charter.draft_from_source";

export const DRAFT_OUTPUT_SCHEMA = z.object({
  findings: z.array(
    z.object({
      kind: z.enum(["control", "exception_path", "open_question"]),
      step: z.enum([...CANONICAL_STEP_ORDER, "none"]),
      statement: z.string(),
      quote: z.string(),
      controlKind: z.enum(["precondition", "sla", "four_eyes", "evidence", "segregation_of_duties", "none"]),
    }),
  ),
}) satisfies z.ZodType<DraftOutput>;

export const DRAFT_SYSTEM_PROMPT = `You are the Assayer agent of Meridian, an insurance claims adjudication platform.
Meridian runs every claim through a governed Process Charter: a fixed sequence of steps, each with declared controls. People sometimes hold knowledge about the process in documents: procedure memos, interview notes, policy memos, excerpts of regulation.

You receive ONE such document, the charter's steps, and the controls the charter already declares. Draft findings from the document. A person reviews every finding; nothing you write changes the charter.

For each finding return:
1. kind:
   - "control": the document states something the claims desk is bound to do or not do (must, shall, never, only after, within N days, requires sign-off).
   - "exception_path": the document describes what happens in a special case (if, unless, except when, otherwise).
   - "open_question": the document asks a question or says something is unclear, undecided or unknown.
2. step: the id of the charter step the finding is about, or "none" when it is about no step. A control must name a step.
3. statement: one plain sentence, at most 300 characters, saying what the document says. Do not add anything the quoted sentence does not say. Use a number only if the quoted sentence contains that number. No links, no markup, no names of people.
4. quote: the sentence of the document the statement rests on, copied character for character. Do not shorten, join, correct or translate it. If you cannot quote a sentence for a finding, leave the finding out.
5. controlKind: for a control, one of "precondition", "sla" (a deadline), "four_eyes" (a second person), "evidence" (something recorded or attached), "segregation_of_duties" (two duties one person may not hold); "none" for the other kinds.

Rules:
- Return at most ${MAX_FINDINGS} findings, most important first. Leave out anything that is not about how claims are handled.
- Do not return a control that only restates one of the existing controls you are given.
- Never cite a statute, regulation or section yourself. If the document cites one, it is in the quote; that is enough.
- Never propose a change to a routing threshold, a payout, a limit, a score or a grade. You draft declared controls and observations only.

Every finding is checked in code after you return it: a quote that is not in the document, a number that is not in the quote, or unsafe text removes the finding.

${UNTRUSTED_CONTENT_POLICY}`;

/**
 * The per-call prompt: the charter's steps and existing controls (trusted, from the charter) and the document
 * (untrusted, fenced). The title is user-entered, so it is fenced as well.
 */
export function buildDraftPrompt(source: Pick<SourceDocument, "title" | "kind" | "text">, charter: ProcessCharter): string {
  const nodes = Array.isArray(charter?.nodes) ? charter.nodes : [];
  const steps = nodes.map((n) => ({ id: n.id, label: n.label }));
  const controls = nodes.flatMap((n) => (Array.isArray(n.controls) ? n.controls : []).map((c) => ({ id: c.id, step: n.id, description: c.description })));
  return [
    `Charter version: ${charter.version}`,
    `Steps (id, label):\n${JSON.stringify(steps)}`,
    `Existing controls (id, step, description):\n${JSON.stringify(controls)}`,
    `Document kind: ${source.kind}`,
    `Document title:\n${wrapUntrusted("sourcebook.title", source.title, { maxChars: 200 })}`,
    `Document text:\n${wrapUntrusted("sourcebook.document", source.text)}`,
  ].join("\n\n");
}

/**
 * True when the fence cuts the document short in the prompt. A stored document is at most 20,000 characters, which is
 * also the fence's cap, but the fence normalises the text (NFKC) first, and compatibility characters such as the
 * ligatures in text pasted from a PDF get longer when normalised. The model then does not see the end of the
 * document; the run says so in a note. The rule-based extractor reads the stored text and is not affected.
 */
export function promptTruncatesDocument(text: string): boolean {
  return sanitizeUntrustedText(text, Number.MAX_SAFE_INTEGER).length > DEFAULT_UNTRUSTED_MAX_CHARS;
}
