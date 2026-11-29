/**
 * Charter versions — the published `version:*` snapshots joined with the changelog (WP5).
 *
 * PHASE 0 STUB: the signature is final; WP5 replaces the body. It already answers (no versions) because pages call
 * it on every request.
 *
 * Must not import @/core/runtime.
 */
import type { CharterVersionRef } from "@/core/types";
import type { InsightDeps } from "./deps";

export async function listCharterVersions(deps: InsightDeps): Promise<CharterVersionRef[]> {
  return [];
}
