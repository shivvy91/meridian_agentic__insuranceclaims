/**
 * Sourcebook — evidence documents, drafted findings with verified quotations, filed as charter amendments (WP7).
 *
 * PHASE 0 STUB: signatures are final; WP7 replaces the bodies. `listSources` and `listDraftingRuns` already answer
 * (nothing stored) because pages call them on every request.
 *
 * Must not import @/core/runtime.
 */
import type { CharterAmendment, DraftingRun, SourceDocument, SourceKind } from "@/core/types";
import type { InsightDeps } from "../deps";

export async function listSources(deps: InsightDeps): Promise<SourceDocument[]> {
  return [];
}

/** Validates, hashes and stores a pasted document (id SRC-<nnn>); audits ids, hash and size, never the text. */
export async function addSource(
  deps: InsightDeps,
  input: { title: string; kind: SourceKind; text: string; synthetic?: boolean },
  addedBy: string,
): Promise<SourceDocument> {
  throw new Error("not implemented: WP7");
}

/** Adds the shipped synthetic sample documents; idempotent by content hash. */
export async function loadSampleSources(deps: InsightDeps, addedBy: string): Promise<SourceDocument[]> {
  throw new Error("not implemented: WP7");
}

/** One audited LLM task with a deterministic simulation; every finding is verified in code. Changes nothing in the charter. */
export async function draftFromSource(deps: InsightDeps, sourceId: string, requestedBy: string): Promise<DraftingRun> {
  throw new Error("not implemented: WP7");
}

export async function listDraftingRuns(deps: InsightDeps, sourceId?: string): Promise<DraftingRun[]> {
  return [];
}

/** Files one verified control finding as a proposed amendment (source "sourcebook"). A person must still accept it. */
export async function fileFinding(deps: InsightDeps, runId: string, findingId: string, proposedBy: string): Promise<CharterAmendment> {
  throw new Error("not implemented: WP7");
}
