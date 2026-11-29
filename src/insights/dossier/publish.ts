/**
 * Charter Dossier — the publication record (WP6): appends `charter.dossier.published` with the file hashes.
 *
 * PHASE 0 STUB: the signature is final; WP6 replaces the body.
 *
 * Must not import @/core/runtime.
 */
import type { DossierManifest } from "@/core/types";
import type { InsightDeps } from "../deps";

export async function recordDossierPublished(deps: InsightDeps, manifest: DossierManifest, publishedBy: string): Promise<void> {
  throw new Error("not implemented: WP6");
}
