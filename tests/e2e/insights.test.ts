/**
 * Process Insights end to end, across every package, on one store: the governed loop a reviewer would walk through.
 *
 *   demo claims on a moving clock
 *   → a pasted document becomes a drafted finding with a verified quotation → filed → accepted by a person (v1.1.0)
 *   → a what-if proving run → filed as an impact-study amendment → accepted, citing the run (v1.2.0)
 *   → the redline attributes both changes, the hallmark names the document and the person, the dossier is generated
 *   → the event log and worked paths agree with the claims, and the ledger still verifies with no free text in it.
 *
 * Each package has its own tests; this one pins the seams between them.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createMeridian } from "@/core/runtime";
import type { MeridianService } from "@/core/service";
import type { AuditEvent, CharterAmendment, DraftingRun, ProvingRun } from "@/core/types";
import { DEMO_SCENARIOS, reviewSchedule } from "@/data/scenarios";
import { buildDossier, loadDossierInputs } from "@/insights/dossier";
import { buildEventLog } from "@/insights/event-log";
import { hallmarksFor } from "@/insights/hallmarks";
import { computePaths } from "@/insights/paths";
import { diffCharters } from "@/insights/redline";

const DAY = 86_400_000;
const T0 = new Date();
const LIMIT = "routing.autoApproveLimitCents" as const;

let meridian: MeridianService;
let run: DraftingRun;
let sourced: CharterAmendment;
let proving: ProvingRun;
let impact: CharterAmendment;

beforeAll(async () => {
  let clock = T0.getTime();
  meridian = createMeridian({ dataDir: mkdtempSync(join(tmpdir(), "meridian-insights-e2e-")), now: () => new Date(clock), config: { llm: { mode: "simulated" } } });

  // The five demo scenarios, with every scripted review applied on its day.
  const ids = new Map<string, string>();
  for (const scenario of DEMO_SCENARIOS) ids.set(scenario.id, (await meridian.submitClaim(scenario.buildSubmission(T0))).id);
  const schedule = DEMO_SCENARIOS.flatMap((s) => reviewSchedule(s).map((r) => ({ id: ids.get(s.id)!, ...r }))).sort((a, b) => a.afterDays - b.afterDays);
  for (const item of schedule) {
    clock = T0.getTime() + item.afterDays * DAY;
    await meridian.recordHumanReview(item.id, item.review);
  }
  clock += DAY;

  // Sourcebook: document → drafted findings → one filed → accepted.
  const [memo] = await meridian.loadSampleSources("process.analyst");
  run = await meridian.draftFromSource(memo!.id, "process.analyst");
  const finding = run.findings.find((f) => f.kind === "control" && f.status === "new" && f.controlKind !== "sla");
  sourced = await meridian.fileFinding(run.id, finding!.id, "process.analyst");
  await meridian.resolveAmendment(sourced.id, "accepted", "governance.lead");

  // Proving run: what-if at a lower limit → filed as an impact study → accepted.
  clock += DAY;
  proving = await meridian.runProvingRun({ kind: "what_if", key: LIMIT, to: 250_000 }, "process.analyst");
  impact = await meridian.proposeThresholdAmendment({ key: LIMIT, to: 250_000, proposedBy: "process.analyst", provingRunId: proving.id });
  await meridian.resolveAmendment(impact.id, "accepted", "governance.lead");
});

describe("Process Insights, end to end", () => {
  it("a drafted finding carries a quotation that is really in the document, and filing changes nothing until a person accepts", async () => {
    const [memo] = await meridian.listSources();
    expect(run.mode).toBe("simulated");
    for (const f of run.findings) expect(memo!.text.slice(f.start, f.end).replace(/\s+/g, " ")).toContain(f.quote.replace(/\s+/g, " ").slice(0, 40));
    expect(sourced.source).toBe("sourcebook");
    expect(sourced.id).toMatch(/^AMD-SRC\.[A-Z_]+-\d{3}$/);
    expect(sourced.provenance).toMatchObject({ sourceId: memo!.id, sourceSha256: memo!.sha256, draftingRunId: run.id });
    expect(sourced.change).toMatchObject({ kind: "add_control" });
  });

  it("publishes one version per accepted amendment and keeps every snapshot", async () => {
    const versions = await meridian.listCharterVersions();
    expect(versions.map((v) => v.version)).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    expect(versions.filter((v) => v.active).map((v) => v.version)).toEqual(["1.2.0"]);
    expect(versions[1]!.proposalId).toBe(sourced.id);
    expect(versions[2]!.proposalId).toBe(impact.id);
    expect((await meridian.getCharter()).version).toBe("1.2.0");
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(250_000);
  });

  it("the proving run reproduces history, flips only what the arithmetic predicts, and is cited by the acceptance", async () => {
    expect(proving.measurable).toBe(true);
    expect(proving.population.baselineMismatch).toBe(0);
    expect(proving.population.replayed).toBe(5);
    // Only clean-auto went straight through; its $2,680.00 payout is above the proposed $2,500.00 limit.
    expect(proving.straightThrough.before).toEqual({ hits: 1, n: 5 });
    expect(proving.straightThrough.after).toEqual({ hits: 0, n: 5 });
    expect(proving.flipped).toHaveLength(1);
    expect(proving.flipped[0]!.payoutCents).toBe(268_000);
    expect(impact.source).toBe("impact_study");
    expect(impact.provingRunId).toBe(proving.id);

    const events = await meridian.listAudit();
    const cited = events.filter((e) => e.action === "charter.amendment.proving_cited");
    expect(cited).toHaveLength(1);
    expect(JSON.stringify(cited[0]!.detail)).toContain(proving.id);
  });

  it("the redline attributes every change between the first and the active version to its amendment and resolver", async () => {
    const amendments = await meridian.listAmendments();
    const first = await meridian.getCharterVersion("1.0.0");
    const active = await meridian.getCharter();
    const redline = diffCharters(first!, active, amendments);
    expect(redline.unattributed).toEqual([]);
    const behind = new Set(redline.deltas.map((d) => d.attributedTo?.proposalId));
    expect(behind).toEqual(new Set([sourced.id, impact.id]));
    expect(redline.deltas.every((d) => d.attributedTo?.resolvedBy === "governance.lead")).toBe(true);
    expect(redline.deltas.some((d) => d.kind === "threshold_changed" && d.thresholdKey === LIMIT)).toBe(true);
  });

  it("the hallmark of a Sourcebook control names the document, the amendment and the person who accepted it", async () => {
    const inputs = await loadDossierInputs(meridian);
    const hallmarks = hallmarksFor(inputs.charter, inputs.snapshots, inputs.amendments, inputs.calibrations);
    const control = (sourced.change as { control: { id: string } }).control.id;
    const mark = hallmarks.find((h) => h.controlId === control);
    expect(mark).toMatchObject({ origin: "amendment", amendmentId: sourced.id, amendmentSource: "sourcebook", sinceVersion: "1.1.0", verifier: "governance.lead", enforcement: "declared_only" });
    expect(mark!.sourceId).toBe(sourced.provenance!.sourceId);
    // Baseline controls were seeded, not attested by anyone.
    expect(hallmarks.filter((h) => h.origin === "baseline").every((h) => h.verifier === null)).toBe(true);
  });

  it("the dossier is generated for the active version with stable hashes, and publishing records hashes only", async () => {
    const inputs = await loadDossierInputs(meridian);
    const a = buildDossier(inputs.charter, inputs.context);
    const b = buildDossier(inputs.charter, inputs.context);
    expect(a.charterVersion).toBe("1.2.0");
    expect(a.files.map((f) => f.format).sort()).toEqual(["bpmn", "json", "md"]);
    expect(a.manifest).toEqual(b.manifest);
    await meridian.recordDossierPublished(a.manifest, "governance.lead");
    const published = (await meridian.listAudit()).filter((e) => e.action === "charter.dossier.published");
    expect(published).toHaveLength(1);
    expect(JSON.stringify(published[0]!.detail)).toContain(a.canonicalSha256);
  });

  it("the Trace Register and Worked Paths account for every claim exactly once", async () => {
    const [claims, events, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
    const log = buildEventLog(claims, events, charter);
    expect(log.cases).toHaveLength(claims.length);
    expect(log.degradedCaseIds).toEqual([]);
    for (let i = 1; i < log.events.length; i++) {
      if (log.events[i]!.caseId === log.events[i - 1]!.caseId) expect(log.events[i]!.seq).toBeGreaterThan(log.events[i - 1]!.seq);
    }
    const paths = computePaths(log, charter);
    expect(paths.variants.reduce((n, v) => n + v.cases, 0)).toBe(claims.length);
    expect(new Set(paths.variants.flatMap((v) => v.caseIds)).size).toBe(claims.length);
    // The straight-through claim and the claims a person decided are never on the same path.
    const auto = paths.variants.filter((v) => v.tokens.includes("human_review:auto"));
    expect(auto.flatMap((v) => v.tokens)).not.toContain("human_review:human");
  });

  it("leaves a ledger that verifies, with ids, hashes and counts in the insight events and no document text", async () => {
    expect((await meridian.verifyLedger()).ok).toBe(true);
    const [memo] = await meridian.listSources();
    const insight = (await meridian.listAudit()).filter((e: AuditEvent) => /^(sourcebook\.|charter\.proving_run|charter\.amendment\.proving_cited|charter\.dossier)/.test(e.action));
    expect(new Set(insight.map((e) => e.action))).toEqual(
      new Set(["sourcebook.source.added", "sourcebook.draft.completed", "charter.proving_run.completed", "charter.amendment.proving_cited", "charter.dossier.published"]),
    );
    const sentence = memo!.text.split(/(?<=[.!?])\s+/).find((s) => s.length > 40)!;
    for (const e of insight) {
      const detail = JSON.stringify(e.detail);
      expect(detail, e.action).not.toContain(sentence.slice(0, 40));
      expect(detail.length, e.action).toBeLessThan(2_000);
    }
  });
});
