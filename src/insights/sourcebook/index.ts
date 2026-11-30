/**
 * Sourcebook — evidence documents, drafted findings with verified quotations, filed as charter amendments (WP7).
 *
 *  - addSource / loadSampleSources: a pasted document is validated, its line endings normalised, hashed (sha256) and
 *    stored in `sources` under SRC-<nnn>. The audit event carries the id, hash, size and kind; never the text.
 *  - draftFromSource: ONE audited LLM task, `charter.draft_from_source`, with a deterministic rule-based simulation
 *    (./extract.ts). Its output is untrusted either way and is verified in code (./verify.ts). The result is stored
 *    as a DraftingRun (`drafting_runs`, DRF-<nnn>). Drafting changes nothing in the charter.
 *  - fileFinding: one verified `control` finding of status `new` becomes a PROPOSED amendment (source "sourcebook",
 *    id AMD-SRC.<STEP>-<nnn>) under the governance lock. The change is always a declared `add_control`; this module
 *    has no code path that builds an `adjust_threshold`. A person must still accept the amendment through the
 *    existing `resolveAmendment` route, and only that publishes a charter version.
 *
 * The dot in "AMD-SRC." cannot occur in a normalised reviewer reason code, so the Calibration Log never matches
 * these ids (`amendmentReasonCode`) and never merges reviewer evidence into them.
 *
 * Must not import @/core/runtime. Assayer functions come from their own files, never from the barrel.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { applyCharterChange, getActiveCharter, parseCharterChange, withGovernanceLock } from "@/agents/assayer/charter";
import type { LlmResult } from "@/core/agent";
import { ConflictError, NotFoundError, ValidationError, toValidationIssues } from "@/core/errors";
import { describeInjectionMatches, detectPromptInjection } from "@/core/guardrails";
import type { CharterAmendment, CharterControl, DraftRejection, DraftingRun, FindingKind, FindingStatus, SourceDocument, SourceFinding, SourceKind } from "@/core/types";
import type { InsightDeps } from "../deps";
import { type DraftOutput, extractFindings } from "./extract";
import { DRAFT_OUTPUT_SCHEMA, DRAFT_SYSTEM_PROMPT, DRAFT_TASK, buildDraftPrompt, promptTruncatesDocument } from "./prompt";
import { SAMPLE_SOURCES } from "./samples";
import { findCoveringControl, registryReference, safeStatement, ungroundedCitations, ungroundedNumbers, verifyDraft } from "./verify";

export const SOURCE_KINDS = ["procedure", "interview_notes", "policy_memo", "regulation_excerpt"] as const satisfies readonly SourceKind[];
export const MAX_SOURCE_TITLE_CHARS = 120;
export const MAX_SOURCE_TEXT_CHARS = 20_000;

/** Sequences behind the ids (distinct from every other counter in `meta`). */
const SOURCE_SEQUENCE = "source";
const RUN_SEQUENCE = "drafting_run";
/** Per-source counter behind CTRL-SRC-<source nnn>-<n>, so two runs of one document never produce the same control id. */
const controlSequence = (sourceId: string) => `source_control:${sourceId}`;
/** Behind AMD-SRC.<STEP>-<nnn>. The dot keeps it apart from the Calibration Log's `proposal:<CODE>` counters. */
const amendmentSequence = (segment: string) => `proposal:SRC.${segment}`;

/** The agent the drafting task runs as: the Assayer owns the charter. Also the actor of the `llm.generate` event. */
const DRAFTING_AGENT = "assayer-agent" as const;
/** Fallback reasons that mean "no model is configured" (the AI Operations page counts the same two as offline). */
const OFFLINE_REASONS: ReadonlySet<string> = new Set(["simulated_mode", "no_api_key"]);

const pad3 = (n: number) => String(n).padStart(3, "0");
const idNumber = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

const handleSchema = z.string({ error: "a name is required" }).trim().min(1, "a name is required").max(120);
const idSchema = z.string({ error: "an id is required" }).trim().min(1, "an id is required").max(64);

const sourceInputSchema = z.object({
  title: z.string({ error: "title is required" }).trim().min(1, "title is required").max(MAX_SOURCE_TITLE_CHARS, `title is at most ${MAX_SOURCE_TITLE_CHARS} characters`),
  kind: z.enum(SOURCE_KINDS, { error: `kind must be one of ${SOURCE_KINDS.join(", ")}` }),
  text: z.string({ error: "text is required" }),
  synthetic: z.boolean().optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string, prefix = ""): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = toValidationIssues(parsed.error.issues).map((i) => ({ ...i, path: prefix ? [prefix, i.path].filter(Boolean).join(".") : i.path }));
  throw new ValidationError(`Invalid ${what}: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`, issues);
}

/** Line endings become "\n" and a leading byte-order mark is dropped. Nothing else about the text is changed. */
export function normalizeSourceText(text: string): string {
  return text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const sourcesOf = (deps: InsightDeps) => deps.db.collection<SourceDocument>("sources");
const runsOf = (deps: InsightDeps) => deps.db.collection<DraftingRun>("drafting_runs");

/** Far more ids than a store ever holds; a counter that cannot find a free one within this many steps is broken. */
const MAX_ID_PROBES = 10_000;

/**
 * The next id of a counter that is not already on file. Counters live in the `meta` collection; if that file is
 * lost or unreadable while the rest of the store survives, a counter restarts at 1 and would hand out the id of a
 * document, an amendment or a control that exists. Writing under such an id would replace the record (an accepted
 * amendment with its resolver, or the wording of an accepted control), so every id is checked before it is used.
 */
async function nextFreeId(deps: InsightDeps, sequence: string, make: (n: number) => string, taken: (id: string) => boolean | Promise<boolean>): Promise<string> {
  for (let probe = 0; probe < MAX_ID_PROBES; probe++) {
    const id = make(await deps.db.nextSequence(sequence));
    if (!(await taken(id))) return id;
  }
  throw new ConflictError("The store's id counters do not match its contents; nothing was written");
}

/** A source document without its text: what lists and API responses carry by default. */
export type SourceSummary = Omit<SourceDocument, "text">;

export function summarizeSource(source: SourceDocument): SourceSummary {
  const { text: _text, ...summary } = source;
  return summary;
}

/** A finding without the two fields that carry document text (the quotation, and the statement drafted from it). */
export type FindingSummary = Omit<SourceFinding, "quote" | "statement">;
/** A drafting run whose findings carry no document text: what the API lists unless the text is asked for. */
export type DraftingRunSummary = Omit<DraftingRun, "findings"> & { findings: FindingSummary[] };

/**
 * A drafting run without document text. A finding's quotation is a passage of the pasted document verbatim, and
 * the rule-based extractor's statement is that passage again, so a run with its findings is most of the document.
 * Ids, kinds, steps, offsets, statuses, counts and the code-written notes stay.
 */
export function summarizeDraftingRunFindings(run: DraftingRun): DraftingRunSummary {
  const findings = (Array.isArray(run.findings) ? run.findings : []).map((finding): FindingSummary => {
    const { quote: _quote, statement: _statement, ...summary } = finding;
    return summary;
  });
  return { ...run, findings };
}

/** One line for a drafting run: counts only, never document text. */
export function summarizeDraftingRun(run: DraftingRun): string {
  const n = (test: (f: SourceFinding) => boolean) => run.findings.filter(test).length;
  const rejected = run.rejected.reduce((sum, r) => sum + r.count, 0);
  const kept = run.findings.length;
  return (
    `${kept} ${kept === 1 ? "finding" : "findings"} kept (${n((f) => f.status === "new")} new, ${n((f) => f.status === "already_covered")} already covered, ${n((f) => f.status === "filed")} filed), ` +
    `${rejected} rejected by the checks; ${run.mode === "llm" ? "drafted by the model" : "drafted by the rule-based extractor (simulated)"}.`
  );
}

/* ───────────────────────────── Sources ───────────────────────────── */

/** Source documents, oldest first (by SRC number). */
export async function listSources(deps: InsightDeps): Promise<SourceDocument[]> {
  return (await sourcesOf(deps).list()).sort((a, b) => idNumber(a.id) - idNumber(b.id) || a.id.localeCompare(b.id));
}

async function storeSource(deps: InsightDeps, input: { title: string; kind: SourceKind; text: string; synthetic: boolean }, addedBy: string): Promise<SourceDocument> {
  const at = deps.now().toISOString();
  const sources = sourcesOf(deps);
  const source: SourceDocument = {
    id: await nextFreeId(deps, SOURCE_SEQUENCE, (n) => `SRC-${pad3(n)}`, async (id) => (await sources.get(id)) !== undefined),
    title: input.title,
    kind: input.kind,
    text: input.text,
    chars: input.text.length,
    sha256: sha256Hex(input.text),
    addedBy,
    addedAt: at,
    synthetic: input.synthetic,
  };
  const stored = await sources.upsert(source);
  await deps.ledger.append({
    ts: at,
    actor: { type: "human", id: addedBy },
    action: "sourcebook.source.added",
    category: "workflow",
    mode: "human",
    detail: { sourceId: stored.id, sha256: stored.sha256, chars: stored.chars, kind: stored.kind, synthetic: stored.synthetic },
  });
  return stored;
}

/** Validates, hashes and stores a pasted document (id SRC-<nnn>); audits ids, hash and size, never the text. */
export async function addSource(
  deps: InsightDeps,
  input: { title: string; kind: SourceKind; text: string; synthetic?: boolean },
  addedBy: string,
): Promise<SourceDocument> {
  const who = parse(handleSchema, addedBy, "addedBy", "addedBy");
  const parsed = parse(sourceInputSchema, input, "source document");
  const text = normalizeSourceText(parsed.text);
  if (text.trim() === "") throw new ValidationError("Invalid source document: text: text is required", [{ path: "text", message: "text is required" }]);
  if (text.length > MAX_SOURCE_TEXT_CHARS) {
    const message = `text is at most ${MAX_SOURCE_TEXT_CHARS.toLocaleString("en-US")} characters (got ${text.length.toLocaleString("en-US")})`;
    throw new ValidationError(`Invalid source document: text: ${message}`, [{ path: "text", message }]);
  }
  return storeSource(deps, { title: parsed.title, kind: parsed.kind, text, synthetic: parsed.synthetic === true }, who);
}

/** Adds the shipped synthetic sample documents; idempotent by content hash. */
export async function loadSampleSources(deps: InsightDeps, addedBy: string): Promise<SourceDocument[]> {
  const who = parse(handleSchema, addedBy, "addedBy", "addedBy");
  // Check and add under one lock, so two requests that arrive together add each sample once.
  return withGovernanceLock(deps.db, async () => {
    const existing = await listSources(deps);
    const out: SourceDocument[] = [];
    for (const sample of SAMPLE_SOURCES) {
      const text = normalizeSourceText(sample.text);
      const hash = sha256Hex(text);
      const already = existing.find((s) => s.sha256 === hash);
      out.push(already ?? (await storeSource(deps, { title: sample.title, kind: sample.kind, text, synthetic: true }, who)));
    }
    return out;
  });
}

/* ───────────────────────────── Drafting ───────────────────────────── */

const countBy = <K extends string>(keys: readonly K[], values: readonly K[]): Record<K, number> => {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) if (v in out) out[v] += 1;
  return out;
};

const FINDING_KINDS: readonly FindingKind[] = ["control", "exception_path", "open_question"];
const FINDING_STATUSES: readonly FindingStatus[] = ["new", "already_covered", "filed"];

/** One audited LLM task with a deterministic simulation; every finding is verified in code. Changes nothing in the charter. */
export async function draftFromSource(deps: InsightDeps, sourceId: string, requestedBy: string): Promise<DraftingRun> {
  const who = parse(handleSchema, requestedBy, "requestedBy", "requestedBy");
  const id = parse(idSchema, sourceId, "sourceId", "sourceId");
  const source = await sourcesOf(deps).get(id);
  if (!source) throw new NotFoundError(`Source document ${id} not found`);
  if (typeof source.text !== "string" || sha256Hex(source.text) !== source.sha256) {
    throw new ConflictError(`Source document ${source.id} no longer matches its recorded hash; add the document again before drafting from it`);
  }

  const charter = await getActiveCharter(deps.db);
  const simulate = (): DraftOutput => extractFindings(source.text, charter);

  let answer: LlmResult<DraftOutput> | undefined;
  try {
    answer = await deps.llm.generate({
      agent: DRAFTING_AGENT,
      task: DRAFT_TASK,
      system: DRAFT_SYSTEM_PROMPT,
      prompt: buildDraftPrompt(source, charter),
      schema: DRAFT_OUTPUT_SCHEMA,
      simulate,
      effort: "medium",
    });
  } catch {
    answer = undefined;
  }
  // The shipped clients fall back on their own; a client that throws or answers nothing still ends in the audible
  // simulation.
  const result: LlmResult<DraftOutput> = answer && typeof answer === "object" ? answer : { data: simulate(), mode: "simulated", fallbackReason: "client_error", latencyMs: 0 };
  const mode: DraftingRun["mode"] = result.mode === "llm" ? "llm" : "simulated";
  // A reason is a short code ("no_api_key", "refusal:cyber", "api_error:529"); anything else is cut down to one.
  const fallbackReason = mode === "simulated" && typeof result.fallbackReason === "string" ? result.fallbackReason.replace(/[^\w:.-]/g, "").slice(0, 60) || undefined : undefined;
  await deps.ledger.append({
    ts: deps.now().toISOString(),
    actor: { type: "agent", id: DRAFTING_AGENT },
    action: "llm.generate",
    category: "llm",
    mode,
    detail: { task: DRAFT_TASK, model: result.model, fallbackReason, usage: result.usage, latencyMs: result.latencyMs },
  });

  // Identical for both modes: the output is untrusted whoever wrote it.
  const verified = verifyDraft({ text: source.text, charter, raw: result.data });
  // The title is user-entered and goes into the prompt too, so it is screened with the text.
  const injection = detectPromptInjection(`${source.title}\n${source.text}`);

  const notes: string[] = [];
  if (mode === "simulated") {
    // Offline by configuration is not a failed call: no model was asked.
    notes.push(
      fallbackReason && !OFFLINE_REASONS.has(fallbackReason)
        ? `Drafted by the rule-based extractor because the model call did not complete (${fallbackReason}). It keeps sentences that match fixed patterns and misses anything phrased differently.`
        : "Drafted by the rule-based extractor, not by a model. It keeps sentences that match fixed patterns and misses anything phrased differently.",
    );
  }
  if (mode === "llm" && promptTruncatesDocument(source.text)) {
    notes.push(
      "The model was not shown the end of this document: some of its characters (ligatures, full-width forms) get longer when the text is normalised for the prompt, and the prompt is cut at a fixed length. Findings from the last part of the document may be missing.",
    );
  }
  if (injection.flagged) {
    notes.push(
      `The document contains text that reads like instructions to a model (${describeInjectionMatches(injection.matches)}). It was treated as data: drafting ran, and every finding passed the same checks as for any other document.`,
    );
  }
  notes.push(...verified.notes);

  const at = deps.now().toISOString();
  const run: DraftingRun = {
    id: await nextFreeId(deps, RUN_SEQUENCE, (n) => `DRF-${pad3(n)}`, async (candidate) => (await runsOf(deps).get(candidate)) !== undefined),
    sourceId: source.id,
    sourceSha256: source.sha256,
    at,
    requestedBy: who,
    mode,
    ...(fallbackReason ? { fallbackReason } : {}),
    charterVersion: charter.version,
    findings: verified.findings,
    rejected: verified.rejected,
    injectionSuspected: injection.flagged,
    notes,
  };
  const stored = await runsOf(deps).upsert(run);
  await deps.ledger.append({
    ts: at,
    actor: { type: "human", id: who },
    action: "sourcebook.draft.completed",
    category: "workflow",
    mode,
    // Ids, hashes, codes and counts only: no statement, no quotation, no document text.
    detail: {
      draftingRunId: stored.id,
      sourceId: stored.sourceId,
      sha256: stored.sourceSha256,
      charterVersion: stored.charterVersion,
      ...(stored.fallbackReason ? { fallbackReason: stored.fallbackReason } : {}),
      findings: stored.findings.length,
      byStatus: countBy(
        FINDING_STATUSES,
        stored.findings.map((f) => f.status),
      ),
      byKind: countBy(
        FINDING_KINDS,
        stored.findings.map((f) => f.kind),
      ),
      rejected: Object.fromEntries(stored.rejected.map((r) => [r.reason, r.count])) as Record<DraftRejection, number>,
      rejectedTotal: stored.rejected.reduce((sum, r) => sum + r.count, 0),
      malformed: verified.malformed,
      injectionSuspected: stored.injectionSuspected,
      injectionCategories: injection.matches,
    },
  });
  return stored;
}

/** Drafting runs, newest first (by DRF number); optionally those of one source. */
export async function listDraftingRuns(deps: InsightDeps, sourceId?: string): Promise<DraftingRun[]> {
  const wanted = typeof sourceId === "string" && sourceId.trim() !== "" ? sourceId.trim() : undefined;
  const runs = await runsOf(deps).list();
  return (wanted ? runs.filter((r) => r.sourceId === wanted) : runs).sort((a, b) => idNumber(b.id) - idNumber(a.id) || b.id.localeCompare(a.id));
}

/* ───────────────────────────── Filing ───────────────────────────── */

/** With its article, for the amendment title ("Add an evidence control to …"). */
const CONTROL_KIND_LABEL: Record<CharterControl["kind"], string> = {
  precondition: "a precondition",
  sla: "a deadline",
  four_eyes: "a four-eyes",
  evidence: "an evidence",
  segregation_of_duties: "a segregation-of-duties",
};

const isSourcebookProposal = (a: CharterAmendment) => a.source === "sourcebook" && a.status === "proposed" && a.provenance !== undefined;

/** Files one verified control finding as a proposed amendment (source "sourcebook"). A person must still accept it. */
export async function fileFinding(deps: InsightDeps, runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment> {
  const who = parse(handleSchema, proposedBy, "proposedBy", "proposedBy");
  const wantedRun = parse(idSchema, runId, "runId", "runId");
  const wantedFinding = parse(idSchema, findingId, "findingId", "findingId");

  return withGovernanceLock(deps.db, async () => {
    const run = await runsOf(deps).get(wantedRun);
    if (!run) throw new NotFoundError(`Drafting run ${wantedRun} not found`);
    const finding: SourceFinding | undefined = (Array.isArray(run.findings) ? run.findings : []).find((f) => f.id === wantedFinding);
    if (!finding) throw new NotFoundError(`Finding ${wantedFinding} not found in drafting run ${run.id}`);

    if (finding.status === "filed") {
      throw new ConflictError(`Finding ${finding.id} of ${run.id} is already filed${finding.amendmentId ? ` as ${finding.amendmentId}` : ""}`);
    }
    if (finding.kind !== "control") {
      const what = finding.kind === "exception_path" ? "an exception path" : "an open question";
      throw new ValidationError(`Finding ${finding.id} of ${run.id} is ${what}; only a control finding can be filed as an amendment`, [{ path: "findingId", message: "not a control finding" }]);
    }
    if (finding.status !== "new") {
      throw new ValidationError(`Finding ${finding.id} of ${run.id} is already covered${finding.coveredBy ? ` by ${finding.coveredBy}` : ""}; only a new finding can be filed`, [
        { path: "findingId", message: "not a new finding" },
      ]);
    }
    if (!finding.step || !finding.controlKind) {
      throw new ValidationError(`Finding ${finding.id} of ${run.id} names no step or control kind and cannot be filed`, [{ path: "findingId", message: "incomplete control finding" }]);
    }

    // The quotation is the evidence, so it is checked again against the document as stored now.
    const source = await sourcesOf(deps).get(run.sourceId);
    if (!source) throw new ConflictError(`Source document ${run.sourceId} is no longer on file; a finding cannot be filed without its document`);
    const intact = typeof source.text === "string" && sha256Hex(source.text) === run.sourceSha256 && source.text.slice(finding.start, finding.end) === finding.quote;
    if (!intact) throw new ConflictError(`Source document ${source.id} no longer matches drafting run ${run.id}; draft from the document again`);
    // With the quotation re-established from the document, the statement is put through the same text, number and
    // citation checks again, and the reference is derived again from the quotation: nothing is taken on trust from
    // the stored run.
    const statement = safeStatement(finding.statement);
    if (!statement || statement !== finding.statement || ungroundedNumbers(statement, finding.quote).length > 0 || ungroundedCitations(statement, finding.quote).length > 0) {
      throw new ConflictError(`Finding ${finding.id} of ${run.id} no longer passes the checks it was kept under; draft from the document again`);
    }
    const reference = registryReference(finding.quote);

    const at = deps.now().toISOString();
    const active = await getActiveCharter(deps.db);
    const node = active.nodes.find((n) => n.id === finding.step);
    if (!node) throw new ConflictError(`The active charter v${active.version} has no step "${finding.step}"; draft from the document again`);

    // The charter may have gained this control since the run (an earlier filing was accepted).
    const covering = findCoveringControl(finding, active);
    if (covering) throw new ConflictError(`Finding ${finding.id} of ${run.id} is already covered by ${covering.controlId} in charter v${active.version}`);

    // The same passage of the same document may already be waiting for a decision (filed from another run).
    const amendments = deps.db.collection<CharterAmendment>("amendments");
    const onFile = await amendments.list();
    const waiting = onFile.find(
      (a) => isSourcebookProposal(a) && a.provenance?.sourceSha256 === run.sourceSha256 && a.provenance.start === finding.start && a.provenance.end === finding.end && a.targetNode === finding.step,
    );
    if (waiting) throw new ConflictError(`${waiting.id} already proposes this passage of ${source.id} and is awaiting a decision`);

    const sourceNumber = /^SRC-(\d+)$/.exec(source.id)?.[1] ?? pad3(idNumber(source.id));
    // `add_control` replaces a control that has the same id, so the id must be one no control and no amendment on
    // file uses: a filed finding can add a sentence to the charter and can never reword one that is already there.
    const controlIdsInUse = new Set<string>([
      ...active.nodes.flatMap((n) => (Array.isArray(n.controls) ? n.controls : []).map((c) => c.id)),
      ...onFile.flatMap((a) => {
        const id = (a.change as { control?: { id?: unknown } } | undefined)?.control?.id;
        return typeof id === "string" ? [id] : [];
      }),
    ]);
    const control: CharterControl = {
      id: await nextFreeId(deps, controlSequence(source.id), (n) => `CTRL-SRC-${sourceNumber}-${n}`, (id) => controlIdsInUse.has(id)),
      description: statement,
      kind: finding.controlKind,
      ...(reference ? { regulatoryRef: reference } : {}),
    };
    // Always a declared control. Validated by the charter's own schema, and applied to a copy to prove it can be
    // accepted; nothing is published here.
    const change = parseCharterChange({ kind: "add_control", node: finding.step, control });
    if (change.kind !== "add_control") throw new ValidationError("A Sourcebook finding can only add a declared control", [{ path: "change.kind", message: "unsupported" }]);
    applyCharterChange(active, change, { at });

    const segment = finding.step.toUpperCase();
    const amendment: CharterAmendment = {
      id: await nextFreeId(deps, amendmentSequence(segment), (n) => `AMD-SRC.${segment}-${pad3(n)}`, (id) => onFile.some((a) => a.id === id)),
      createdAt: at,
      source: "sourcebook",
      title: `Add ${CONTROL_KIND_LABEL[control.kind]} control to ${node.label}`,
      description:
        `${finding.statement} Drafted from ${source.id}, drafting run ${run.id}, finding ${finding.id}; the quotation was found in the document, which does not make the document right. ` +
        "Declared only: accepting it adds the control to the charter text, and nothing evaluates it until someone writes an evaluator." +
        // The flag travels to the place where the decision is made.
        (run.injectionSuspected ? " The document was flagged for text that reads like instructions to a model: read the quotation before deciding." : ""),
      targetNode: finding.step,
      change: { kind: "add_control", node: change.node, control: change.control },
      evidenceClaimIds: [],
      status: "proposed",
      provenance: {
        sourceId: source.id,
        sourceTitle: source.title,
        sourceSha256: run.sourceSha256,
        draftingRunId: run.id,
        findingId: finding.id,
        quote: finding.quote,
        start: finding.start,
        end: finding.end,
      },
    };
    const stored = await amendments.upsert(amendment);
    await runsOf(deps).upsert({ ...run, findings: run.findings.map((f) => (f.id === finding.id ? { ...f, status: "filed" as const, amendmentId: stored.id } : f)) });

    await deps.ledger.append({
      ts: at,
      actor: { type: "human", id: who },
      action: "charter.amendment.created",
      category: "workflow",
      mode: "human",
      // Ids, hashes and codes only: the statement and the quotation stay in the amendment and the drafting run.
      detail: {
        id: stored.id,
        proposalId: stored.id,
        origin: "sourcebook",
        sourceId: source.id,
        sourceSha256: run.sourceSha256,
        draftingRunId: run.id,
        findingId: finding.id,
        targetNode: stored.targetNode,
        changeKind: "add_control",
        controlId: control.id,
        controlKind: control.kind,
        ...(control.regulatoryRef ? { regulatoryRef: control.regulatoryRef } : {}),
        evidenceClaims: 0,
        charterVersion: active.version,
        injectionSuspected: run.injectionSuspected === true,
      },
    });
    return stored;
  });
}
