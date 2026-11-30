/**
 * Demo section — Proving Run and impact-study amendments (WP4).
 *
 * 1. Replays the stored claims against each proposed amendment already in the store (an added control is reported
 *    as not measurable, never as "0 affected").
 * 2. Runs a what-if on the straight-through payout limit and prints the claims that would have gone to a person.
 * 3. Files the what-if as a proposed impact-study amendment, has a different person accept it, and shows the charter
 *    version bump and the ledger event that cites the proving run.
 *
 * Flags: `--proving-limit=<whole dollars>` sets the what-if value (default $2,500, or half the limit in force when
 * that is already at or below $2,500).
 *
 * Every share is printed as "k of n"; a percentage appears only from 30 cases (formatShare).
 */
import { formatThreshold } from "@/agents/assayer/charter";
import { ConflictError, ValidationError } from "@/core/errors";
import type { CharterAmendment, ProvingRun } from "@/core/types";
import { MAX_FLIPS_LISTED, summarizeRun } from "@/insights/proving-run";
import { flagValue, type DemoSection } from "./io";

/** Who records the runs and files the what-if, and who decides it: two different people. */
const ANALYST = "process.analyst";
const OWNER = "governance.lead";

const LIMIT = "routing.autoApproveLimitCents" as const;
const DEFAULT_LIMIT_CENTS = 250_000;
const MAX_AMENDMENT_REPLAYS = 3;
const MAX_FLIP_ROWS = 10;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (cents: number) => usd.format(cents / 100);

function whatIfLimit(args: readonly string[], inForceCents: number): number {
  const flag = flagValue(args, "proving-limit");
  if (flag !== undefined && /^\d{1,9}$/.test(flag)) return Number(flag) * 100;
  return inForceCents > DEFAULT_LIMIT_CENTS ? DEFAULT_LIMIT_CENTS : Math.floor(inForceCents / 200) * 100;
}

function printRun(io: Parameters<DemoSection>[1], run: ProvingRun): void {
  io.line(`   ${run.id}: ${summarizeRun(run)}`);
  if (run.evidence && run.evidence.claims > 0) {
    io.line(`   Of this amendment's ${run.evidence.claims} evidence claim(s): ${run.evidence.flipped} would have been routed differently, ${run.evidence.alreadyGated} already went to a person.`);
  }
  if (run.flipped.length > 0) {
    io.table(
      ["Claim", "Graded under", "Payout", "Fraud", "Grade", "Added reasons"],
      run.flipped.slice(0, MAX_FLIP_ROWS).map((f) => [f.claimId, `v${f.charterVersion}`, dollars(f.payoutCents), f.fraudScore.toFixed(2), String(f.gradeScore), f.addedReasons.join("; ")]),
      new Set([2, 3, 4]),
    );
    const listed = Math.min(run.flipped.length, MAX_FLIP_ROWS);
    if (run.flippedCount > listed) io.line(io.dim(`   … and ${run.flippedCount - listed} more (the run stores the first ${MAX_FLIPS_LISTED} by claim id).`));
  }
  for (const note of run.notes) io.line(io.dim(`   · ${note}`));
}

export const demoSection: DemoSection = async (meridian, io, args) => {
  io.section("Proving Run");

  const before = await meridian.routingInForce();
  io.line(
    `Routing in force under charter v${before.charterVersion}: limit ${formatThreshold(LIMIT, before.effective.autoApproveLimitCents)}, ` +
      `minimum grade ${before.effective.minGradeScore}, fraud ceiling ${before.effective.maxFraudScore.toFixed(2)} (the stricter of operator config and charter).`,
  );

  // 1. Proposed amendments already in the store.
  const proposed = (await meridian.listAmendments())
    .filter((p) => p.status === "proposed" && p.source !== "impact_study")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  if (proposed.length === 0) io.line("1. No proposed amendment from other origins is in the store, so there is nothing to replay yet.");
  const replayed = proposed.slice(0, MAX_AMENDMENT_REPLAYS);
  for (const [i, proposal] of replayed.entries()) {
    const label = replayed.length > 1 ? `1${String.fromCharCode(97 + i)}` : "1";
    io.line(`${label}. Proposed amendment ${proposal.id} (${proposal.title})`);
    printRun(io, await meridian.runProvingRun({ kind: "amendment", amendmentId: proposal.id }, ANALYST));
  }
  if (proposed.length > MAX_AMENDMENT_REPLAYS) io.line(io.dim(`   ${proposed.length - MAX_AMENDMENT_REPLAYS} more proposed amendment(s) not replayed here.`));

  // 2. What-if on the straight-through limit.
  const to = whatIfLimit(args, before.effective.autoApproveLimitCents);
  io.line(`2. What-if: straight-through payout limit ${formatThreshold(LIMIT, before.effective.autoApproveLimitCents)} → ${formatThreshold(LIMIT, to)}`);
  let run: ProvingRun;
  try {
    run = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to }, ANALYST);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    io.line(`   Not run: ${err.message}`);
    return;
  }
  printRun(io, run);
  if (!run.measurable) {
    io.line("   Nothing to file: only a value that tightens the routing in force can be proposed.");
    return;
  }

  // 3. File it, then a different person accepts it.
  let filed: CharterAmendment;
  try {
    filed = await meridian.proposeThresholdAmendment({ key: LIMIT, to, proposedBy: ANALYST, provingRunId: run.id });
    io.line(`3. Filed ${filed.id} (impact study, proposed) by ${ANALYST} with proving run ${run.id}. Nothing has changed yet.`);
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    const open = (await meridian.listAmendments()).find((p) => p.status === "proposed" && p.source === "impact_study" && p.change.key === LIMIT && p.change.to === to);
    if (!open) throw err;
    filed = open;
    io.line(`3. ${filed.id} already proposes this change and is awaiting a decision; replaying it instead of filing a duplicate.`);
    printRun(io, await meridian.runProvingRun({ kind: "amendment", amendmentId: filed.id }, ANALYST));
  }

  await meridian.resolveAmendment(filed.id, "accepted", OWNER);
  const after = await meridian.routingInForce();
  io.line(
    `   Accepted by ${OWNER}: charter v${before.charterVersion} → v${after.charterVersion}; ` +
      `limit in force ${formatThreshold(LIMIT, before.effective.autoApproveLimitCents)} → ${formatThreshold(LIMIT, after.effective.autoApproveLimitCents)}.`,
  );
  const cited = (await meridian.listAudit()).filter((e) => e.action === "charter.amendment.proving_cited" && e.detail.proposalId === filed.id).at(-1);
  io.line(
    cited
      ? `   Ledger #${cited.seq} charter.amendment.proving_cited: the acceptance cites ${String(cited.detail.provingRunId)} (counts only; the reasons stay in the run).`
      : "   No proving run was cited for this acceptance.",
  );

  io.line(io.dim("A proving run replays routing, not what a reviewer would have decided. It reads today's claim file and assumes the operator config has not changed since grading;"));
  io.line(io.dim("claims whose stored routing does not reproduce are excluded as baseline mismatch. Only the three governed thresholds can be measured."));
};
