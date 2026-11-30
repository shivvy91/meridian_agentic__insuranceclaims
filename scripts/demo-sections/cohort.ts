/**
 * Demo section: the Proving Cohort summary. Read-only: it reports the cohort marker and the claims in the store,
 * and never seeds (seeding resets the store; `npm run cohort` does that on purpose, the demo must not).
 */
import type { ClaimRecord } from "@/core/types";
import { COHORT_ERROR_PREFIX, cohortErrorCount, cohortErrors } from "@/insights/cohort";
import { MIN_RATE_N, formatShare, isSyntheticClaim } from "@/insights/format";
import type { DemoSection } from "./io";

const WRAP_AT = 104;

/** Greedy word wrap for long sentences (planted effects are full sentences with claim ids). */
export function wrap(text: string, width: number = WRAP_AT): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

type GateOutcome = "straight-through" | "approved by a reviewer" | "adjusted by a reviewer" | "denied by a reviewer" | "waiting at the gate" | "other";
const OUTCOME_ORDER: GateOutcome[] = ["straight-through", "approved by a reviewer", "adjusted by a reviewer", "denied by a reviewer", "waiting at the gate", "other"];

export function gateOutcome(claim: ClaimRecord): GateOutcome {
  if (claim.review?.straightThrough) return "straight-through";
  switch (claim.review?.final?.decision) {
    case "approve":
      return "approved by a reviewer";
    case "adjust":
      return "adjusted by a reviewer";
    case "deny":
      return "denied by a reviewer";
    default:
      return claim.status === "awaiting_human" || claim.status === "info_requested" ? "waiting at the gate" : "other";
  }
}

const day = (iso: string | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 10) : "unknown");

export const demoSection: DemoSection = async (meridian, io) => {
  const [cohort, claims] = await Promise.all([meridian.cohortStatus(), meridian.listClaims()]);
  const synthetic = claims.filter(isSyntheticClaim);
  const live = claims.length - synthetic.length;

  io.section("Proving Cohort (seeded synthetic history)");
  if (!cohort.loaded) {
    io.line(`No synthetic cohort in this store: the insight sections run on the ${claims.length} claim(s) that are here.`);
    io.line(`With so few cases every share prints as "k of n"; a percentage appears only from ${MIN_RATE_N} cases.`);
    io.line(io.dim("Load about 70 synthetic claims with: npm run cohort   (resets the store; mock integrations only)"));
    return;
  }

  io.line(`${synthetic.length} synthetic FNOLs (development-split evaluation cases and demo scenarios) through the real pipeline`);
  io.line(`on a simulated clock with scripted reviewer decisions. These numbers demonstrate the measurements;`);
  io.line(`they are not findings.`);
  io.line("");
  io.line(`Seed           ${cohort.seed ?? "?"}  ${io.dim(`(${cohort.generator ?? "unknown generator"}, ${cohort.waves ?? "?"} wave(s))`)}`);
  io.line(`Simulated      day 0 = ${day(cohort.dayZero)}  ends ${day(cohort.endsAt)}`);
  io.line(`Charter        graded under ${(cohort.charterVersions ?? []).join(", ") || "no version recorded"}`);
  io.line(`Cross-claim    ${cohort.crossClaimSignals ?? 0} duplicate / split-claim indicator(s): five synthetic policies are shared by every claimant`);
  if (live > 0) io.line(`Also here      ${live} claim(s) that are not part of the cohort`);

  const counts = new Map<GateOutcome, number>();
  for (const c of synthetic) counts.set(gateOutcome(c), (counts.get(gateOutcome(c)) ?? 0) + 1);
  const infoLoops = synthetic.filter((c) => (c.review?.history ?? []).some((h) => h.decision === "request_info")).length;
  io.line("");
  io.table(
    ["Gate outcome", "Claims"],
    [
      ...OUTCOME_ORDER.filter((o) => (counts.get(o) ?? 0) > 0).map((o) => [o, formatShare({ hits: counts.get(o) ?? 0, n: synthetic.length })]),
      ["with an information request first", formatShare({ hits: infoLoops, n: synthetic.length })],
    ],
    new Set([1]),
  );

  io.line("");
  io.line("Planted effects (authored, listed so nobody reads them as findings):");
  for (const effect of cohort.plantedEffects ?? []) {
    wrap(effect).forEach((line, i) => io.line(`${i === 0 ? "•" : " "} ${line}`));
  }
  const errors = cohortErrors(cohort);
  const notes = (cohort.notes ?? []).filter((n) => !n.startsWith(COHORT_ERROR_PREFIX));
  if (notes.length > 0) {
    io.line("");
    io.line("Notes and limits:");
    for (const note of notes) wrap(note).forEach((line, i) => io.line(io.dim(`${i === 0 ? "·" : " "} ${line}`)));
  }
  if (errors.length > 0) {
    io.line("");
    const count = cohortErrorCount(cohort);
    io.line(`${count} seeding error(s)${count > errors.length ? " (the notes list the first ones and count the rest)" : ""}:`);
    for (const e of errors) wrap(e).forEach((line, i) => io.line(`${i === 0 ? "✗" : " "} ${line}`));
  }
};
