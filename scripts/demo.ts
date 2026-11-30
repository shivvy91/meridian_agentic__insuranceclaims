/**
 * npm run demo [-- --keep] [-- --no-insights] [-- --export=<dir>] [-- --proving-limit=<whole dollars>]
 *
 * Runs every demo scenario end-to-end through the agent workforce (offline by default: simulated LLM,
 * mock integrations) on a movable clock: every claim is reported on day 0; then the clock time-travels one
 * day at a time — each scenario's scripted reviews are applied on their days (e.g. a document request on
 * day 0, the decision on day 61) and the daily MDL-902 SLA sweep runs, sending §7B letters as they fall due.
 * It stops once every scripted review is applied and every open claim has had its first §7B letter, then
 * verifies the hash-chained audit ledger and prints a summary.
 * It then runs the Process Insights sections over that history (Sourcebook drafting, worked paths, dwell and
 * rework, a proving run that files and accepts an impact-study amendment, the charter redline and the dossier)
 * and verifies the ledger again. --no-insights skips them; --export=<dir> writes the event log and dossier files.
 * Resets the data dir first unless --keep. Exit code 1 if the ledger fails verification, a scenario
 * errors, a claim misses its expected path, or an insights section fails.
 */
import { loadConfig } from "@/core/config";
import { headlineGrade } from "@/core/metrics";
import { createMeridian, needsSlaMonitoring } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { ClaimRecord, HumanReviewInput, SlaClock, SlaClockKey, SlaSweepResult } from "@/core/types";
import { DEMO_SCENARIOS, reviewSchedule, type DemoScenario } from "@/data/scenarios";
import { demoSection as dossierSection } from "./demo-sections/dossier";
import { demoSection as dwellSection } from "./demo-sections/dwell";
import { createDemoIo, type DemoSection } from "./demo-sections/io";
import { demoSection as pathsSection } from "./demo-sections/paths";
import { demoSection as provingSection } from "./demo-sections/proving";
import { demoSection as redlineSection } from "./demo-sections/redline";
import { demoSection as sourcebookSection } from "./demo-sections/sourcebook";

/**
 * Process Insights sections, in demo order. Sourcebook runs first so the amendment it files is on the table when
 * the proving run looks at every open amendment; the redline and dossier run after the proving section has
 * accepted its impact-study amendment, so they show the new charter version.
 */
const INSIGHT_SECTIONS: readonly (readonly [string, DemoSection])[] = [
  ["sourcebook", sourcebookSection],
  ["paths", pathsSection],
  ["dwell", dwellSection],
  ["proving", provingSection],
  ["redline", redlineSection],
  ["dossier", dossierSection],
];

const DAY_MS = 86_400_000;
/** Safety cap on the time-travel loop. */
const MAX_DAYS = 120;

/* ───────────────────────────── Terminal styling ───────────────────────────── */

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint("1");
const dim = paint("2");
const green = paint("32");
const red = paint("31");
const yellow = paint("33");
const cyan = paint("36");
const OK = green("✓");
const FAIL = red("✗");

const visibleLength = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
const pad = (s: string, width: number, align: "left" | "right" = "left") => {
  const gap = " ".repeat(Math.max(0, width - visibleLength(s)));
  return align === "left" ? s + gap : gap + s;
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);
const pct = (ratio: number | null) => (ratio === null ? "n/a" : `${Math.round(ratio * 100)}%`);
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

function section(title: string): void {
  console.log(`\n${bold(cyan("▸"))} ${bold(title)}`);
}

function table(headers: string[], rows: string[][], rightAligned: ReadonlySet<number>): void {
  const widths = headers.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ""))));
  const line = (cells: string[]) => `  ${cells.map((c, i) => pad(c, widths[i], rightAligned.has(i) ? "right" : "left")).join("  ")}`;
  console.log(bold(line(headers)));
  console.log(dim(`  ${widths.map((w) => "─".repeat(w)).join("  ")}`));
  for (const r of rows) console.log(line(r));
}

/* ───────────────────────────── Claim summaries ───────────────────────────── */

type ActualPath = DemoScenario["expectedPath"] | "failed" | "pending";

function actualPath(claim: ClaimRecord): ActualPath {
  if (claim.status === "failed") return "failed";
  if (claim.review?.straightThrough) return "straight_through";
  if (claim.status === "info_requested") return "info_request";
  switch (claim.review?.final?.decision) {
    case "approve":
      return "human_approve";
    case "adjust":
      return "human_adjust";
    case "deny":
      return "human_deny";
    default:
      return "pending";
  }
}

const PATH_LABEL: Record<ActualPath, string> = {
  straight_through: "straight-through",
  human_approve: "human approve",
  human_adjust: "human adjust",
  human_deny: "human deny",
  info_request: "info request",
  failed: "FAILED",
  pending: "pending",
};

function clockMark(clocks: SlaClock[], key: SlaClockKey): string {
  const relevant = clocks.filter((c) => c.key === key).sort((a, b) => (b.cycle ?? 1) - (a.cycle ?? 1));
  const latestSettled = relevant.find((c) => c.status !== "open") ?? relevant[0];
  if (!latestSettled) return dim("·");
  switch (latestSettled.status) {
    case "met":
      return OK;
    case "breached":
      return FAIL;
    case "not_applicable":
      return dim("–");
    case "open":
      return yellow("○");
  }
}

function slaCell(claim: ClaimRecord): string {
  return (["ack_15d", "decision_21d", "status_45d"] as const).map((k) => clockMark(claim.compliance.clocks, k)).join(" ");
}

function outcomeLine(claim: ClaimRecord): string {
  const reviewer = claim.review?.final?.reviewer ?? claim.review?.history.at(-1)?.reviewer;
  const gate = claim.review?.straightThrough ? "straight-through" : reviewer ? `human review (${reviewer}: ${claim.review?.history.at(-1)?.decision})` : "awaiting review";
  const paid = claim.payment?.status === "posted" ? ` · paid ${money(claim.payment.amountCents)}` : "";
  return `${gate} → ${claim.status}${paid}`;
}

/* ───────────────────────────── Demo flow ───────────────────────────── */

interface ScenarioRun {
  scenario: DemoScenario;
  claim?: ClaimRecord;
  error?: string;
}

const when = (start: Date, days: number) => `${pad(`+${days}d`, 5, "right")} ${dim(day(new Date(start.getTime() + days * DAY_MS)))}`;

function printSweep(start: Date, days: number, result: SlaSweepResult, byId: Map<string, string>): void {
  for (const s of result.statusLettersSent) console.log(`  ${when(start, days)}  ${cyan("✉")} ${s.claimId} ${pad(byId.get(s.claimId) ?? "", 20)} §7B status letter ${dim(s.communicationId)}`);
  for (const b of result.breaches) console.log(`  ${when(start, days)}  ${FAIL} ${b.claimId} ${pad(byId.get(b.claimId) ?? "", 20)} ${b.clock} was due ${day(b.dueAt)}`);
}

async function applyReview(meridian: MeridianService, run: ScenarioRun, review: HumanReviewInput): Promise<string> {
  if (!run.claim) return dim("skipped (no claim)");
  const current = (await meridian.getClaim(run.claim.id)) ?? run.claim;
  if (current.status !== "awaiting_human" && current.status !== "info_requested") return dim(`skipped (${current.status})`);
  try {
    run.claim = await meridian.recordHumanReview(current.id, review);
    return outcomeLine(run.claim);
  } catch (err) {
    run.error = err instanceof Error ? err.message : String(err);
    return red(run.error);
  }
}

/**
 * Day 0: every claim is reported and runs to its first pause; same-day reviews are applied. Then the clock
 * moves one day at a time: scripted reviews due that day, then the daily SLA sweep (as the cron would).
 */
async function playTimeline(meridian: MeridianService, start: Date, setDay: (days: number) => void): Promise<ScenarioRun[]> {
  setDay(0);
  section(`Day 0 — ${day(start)}: notification of claim`);
  const runs: ScenarioRun[] = [];
  for (const scenario of DEMO_SCENARIOS) {
    const run: ScenarioRun = { scenario };
    runs.push(run);
    try {
      run.claim = await meridian.submitClaim(scenario.buildSubmission(start));
      console.log(`  ${dim("•")} ${pad(scenario.id, 20)} ${pad(run.claim.id, 16)} ${outcomeLine(run.claim)}`);
    } catch (err) {
      run.error = err instanceof Error ? err.message : String(err);
      console.log(`  ${FAIL} ${pad(scenario.id, 20)} ${red(run.error)}`);
    }
  }
  const schedule = runs.flatMap((run) => reviewSchedule(run.scenario).map((r) => ({ run, ...r })));
  for (const r of schedule.filter((x) => x.afterDays === 0)) {
    console.log(`  ${dim("•")} ${pad(r.run.scenario.id, 20)} ${pad(r.run.claim?.id ?? "—", 16)} ${await applyReview(meridian, r.run, r.review)}`);
  }

  const lastReviewDay = Math.max(0, ...schedule.map((r) => r.afterDays));
  const byId = new Map(runs.filter((r) => r.claim).map((r) => [r.claim!.id, r.scenario.id]));
  section("Time travel — the daily MDL-902 SLA sweep, and reviews on their scheduled days");
  let sweeps = 0;
  let lettersSent = 0;
  let days = 0;
  for (days = 1; days <= MAX_DAYS; days++) {
    setDay(days);
    for (const r of schedule.filter((x) => x.afterDays === days)) {
      console.log(`  ${when(start, days)}  ${bold("⚖")} ${r.run.claim?.id ?? "—"} ${pad(r.run.scenario.id, 20)} ${await applyReview(meridian, r.run, r.review)}`);
    }
    const sweep = await meridian.slaSweep();
    sweeps += 1;
    lettersSent += sweep.statusLettersSent.length;
    printSweep(start, days, sweep, byId);
    const open = (await meridian.listClaims()).filter(needsSlaMonitoring);
    if (days >= lastReviewDay && open.every((c) => c.communications.some((m) => m.kind === "status_update"))) break;
  }
  console.log(dim(`  ${sweeps} daily sweeps (+1d … +${days}d) · ${lettersSent} §7B letter(s); other days had nothing due`));
  return runs;
}

async function main(): Promise<number> {
  const keep = process.argv.includes("--keep");
  const config = loadConfig();
  const start = new Date();
  let clock = start.getTime();
  const meridian = createMeridian({ dataDir: config.dataDir, now: () => new Date(clock) });
  if (!keep) await meridian.reset();

  console.log(`\n  ${bold("MERIDIAN")} ${dim("· agentic claims adjudication · proof of concept")}`);
  console.log(dim(`  ${"═".repeat(60)}`));
  const charter = await meridian.getCharter();
  const modes = (await meridian.integrationStatus()).map((s) => `${s.label.split(" (")[0]}: ${s.mode === "live" || s.mode === "llm" ? green(s.mode) : s.mode}`);
  console.log(`  Data      ${config.dataDir} ${dim(keep ? "(kept)" : "(reset)")}`);
  console.log(`  Charter   ${charter.name} v${charter.version} ${dim(`(${charter.nodes.length} steps)`)}`);
  console.log(`  Agents    ${meridian.agents().length} on the roster`);
  console.log(`  Modes     ${modes.join(dim(" · "))}`);
  console.log(`  Clock     day 0 = ${day(start)} ${dim("(the demo moves this clock forward; nothing waits in real time)")}`);

  const runs = await playTimeline(meridian, start, (days) => (clock = start.getTime() + days * DAY_MS));

  section("Audit ledger");
  const ledger = await meridian.verifyLedger();
  console.log(
    ledger.ok
      ? `  ${OK} hash chain intact · ${ledger.count} events · head ${ledger.headHash.slice(0, 12)}…`
      : `  ${FAIL} ${red(`chain broken at seq ${ledger.brokenAtSeq}: ${ledger.reason}`)}`,
  );

  section("Summary");
  const latest = new Map((await meridian.listClaims()).map((c) => [c.id, c]));
  const rows = runs.map(({ scenario, claim: submitted, error }) => {
    const claim = submitted ? (latest.get(submitted.id) ?? submitted) : undefined;
    if (!claim) return [FAIL, "—", scenario.id, red(error ? "error" : "—"), "—", "—", "—", "—", "—", "—"];
    const path = actualPath(claim);
    const grade = headlineGrade(claim);
    const payout = claim.payment ? claim.payment.amountCents : (claim.decision?.payoutCents ?? 0);
    return [
      path === scenario.expectedPath ? OK : FAIL,
      claim.id,
      scenario.id,
      path === scenario.expectedPath ? PATH_LABEL[path] : red(`${PATH_LABEL[path]} (expected ${PATH_LABEL[scenario.expectedPath]})`),
      claim.decision?.outcome ?? dim(claim.status),
      claim.decision ? money(payout) : dim("—"),
      grade ? `${grade.letter} ${Math.round(grade.overallScore)}` : dim("—"),
      slaCell(claim),
      claim.crm.claimId ?? dim("—"),
      claim.payment ? `${claim.payment.outboundPaymentId} ${dim(claim.payment.status)}` : dim("—"),
    ];
  });
  table(["", "Claim", "Scenario", "Path", "Decision", "Payout", "Grade", "SLA a/d/s", "FSC Claim", "Payout"], rows, new Set([5]));
  console.log(dim(`  SLA a/d/s = acknowledgment §6A · decision §7A · status letters §7B   ${"✓"} met  ${"✗"} breached  ○ open  – n/a  · not started`));

  const metrics = await meridian.metrics();
  const proposals = await meridian.listAmendments();
  const letters = [...latest.values()].flatMap((c) => c.communications);
  const byKind = Object.entries(letters.reduce<Record<string, number>>((acc, l) => ({ ...acc, [l.kind]: (acc[l.kind] ?? 0) + 1 }), {}))
    .map(([kind, n]) => `${n} ${kind.replace(/_/g, " ")}`)
    .join(", ");
  console.log();
  console.log(`  ${bold("Totals")}  ${metrics.totalClaims} claims · paid ${bold(money(metrics.totalPaidCents))} · straight-through ${pct(metrics.straightThroughRate)} · avg grade ${metrics.avgGradeScore ?? "n/a"}`);
  console.log(`          human–agent agreement ${pct(metrics.humanAgreementRate)} · SLA met ${pct(metrics.slaMetRate)} · ${metrics.openSlaClocks} open clocks · ledger ${metrics.ledgerOk ? green("ok") : red("BROKEN")}`);
  console.log(`  ${bold("Letters")} ${letters.length} (${byKind})`);
  console.log(`  ${bold("Charter")} ${proposals.length} charter amendment(s) from human corrections${proposals.length ? `: ${proposals.map((p) => p.title).join("; ")}` : ""}`);

  const explore = `Explore it: npm run dev → http://localhost:3000   ·   npm run ledger:verify   ·   npm run sla:sweep -- --as-of=YYYY-MM-DD`;
  const pathsOk = runs.every((r) => r.claim && actualPath(latest.get(r.claim.id) ?? r.claim) === r.scenario.expectedPath);
  if (process.argv.includes("--no-insights")) {
    console.log(dim(`\n  ${explore}\n`));
    return ledger.ok && pathsOk ? 0 : 1;
  }

  // Process Insights: derived read models over the history above. Expected paths were checked before this point
  // because the proving section accepts an amendment, which changes routing for later claims only.
  console.log(`\n${bold(cyan("━━"))} ${bold("Process Insights")} ${dim("— how the work actually ran, measured from the ledger")}`);
  const io = createDemoIo();
  const args = process.argv.slice(2);
  let insightsOk = true;
  for (const [name, run] of INSIGHT_SECTIONS) {
    try {
      await run(meridian, io, args);
    } catch (err) {
      insightsOk = false;
      console.log(`  ${FAIL} ${name} section failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  section("Audit ledger after the insights sections");
  const after = await meridian.verifyLedger();
  console.log(`  ${after.ok ? OK : FAIL} ${after.ok ? "hash chain intact" : "hash chain BROKEN"} · ${after.count} events`);
  console.log(dim(`\n  ${explore}`));
  console.log(dim(`  Process Insights: http://localhost:3000/insights   ·   npm run cohort (a 70-claim synthetic history for the analytics)\n`));
  return ledger.ok && pathsOk && insightsOk && after.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`${FAIL} demo failed: ${err instanceof Error ? err.message : String(err)}`);
    if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
    process.exitCode = 1;
  },
);
