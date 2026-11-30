/**
 * Security review · integrity of what the insight views report.
 *
 *  - Fineness Check: an at-rest ROLLBACK of the active charter to an earlier published version (which silently drops
 *    an accepted governed threshold) is reported. Before the review it passed all three integrity checks: the rolled
 *    back document equals its own snapshot, its changelog is continuous, and none of its changelog entries lacks a
 *    ledger event. The ledger still holds the later version's bump; the check now reads it in that direction too.
 *  - Trace Register (XES) and the procedure (Markdown): a timestamp is written only for text that IS an ISO-8601
 *    instant. `Date.parse` alone turns free text such as "x 1" into a day in 2001. An XES `int` holds an integer or
 *    the attribute is left out.
 *  - An at-rest edit that leaves something other than text in a control's reference or a flow's condition used to
 *    take the Fineness Check, the Hallmarks and all three downloads down with a 500, so the one view that reports an
 *    at-rest edit could not be opened. It is now reported like any other edit.
 */
import { describe, expect, it } from "vitest";
import { makeInsightDeps } from "../helpers";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING } from "@/agents/assayer/charter";
import type { AuditEvent, EventLog, FinenessCheck, ProcessCharter } from "@/core/types";
import { buildDossier, loadDossierInputs } from "@/insights/dossier";
import { WITHHELD_REFERENCE } from "@/insights/dossier/markdown";
import { day, renderProcedureMarkdown } from "@/insights/dossier/markdown";
import { assessCharter } from "@/insights/fineness";
import { hallmarksFor } from "@/insights/hallmarks";
import { toXes } from "@/insights/xes";

const ANALYST = "process.analyst";
const OWNER = "governance.lead";
const find = (checks: readonly FinenessCheck[], id: string) => checks.find((c) => c.id === id) as FinenessCheck;
const integrity = (checks: readonly FinenessCheck[]) => Object.fromEntries(checks.filter((c) => c.group === "integrity").map((c) => [c.id, c.status]));

/* ───────────────────────────── Fineness: rollback ───────────────────────────── */

describe("Fineness Check · an at-rest rollback of the active charter", () => {
  /** A store whose charter is v1.1.0 after one accepted, tightening threshold amendment. */
  async function amended() {
    const ctx = makeInsightDeps({ config: { routing: { ...DEFAULT_ROUTING } } });
    await ctx.meridian.getCharter();
    const amendment = await ctx.meridian.proposeThresholdAmendment({ key: "routing.autoApproveLimitCents", to: 250_000, proposedBy: ANALYST });
    await ctx.meridian.resolveAmendment(amendment.id, "accepted", OWNER);
    return { ...ctx, amendment };
  }

  it("is clean before the rollback: v1.1.0, every integrity check passes, the governed limit is in force", async () => {
    const { meridian } = await amended();
    const inputs = await loadDossierInputs(meridian);
    expect(inputs.charter.version).toBe("1.1.0");
    expect(integrity(inputs.context.fineness.checks)).toEqual({
      "integrity.active_matches_snapshot": "pass",
      "integrity.changelog_continuous": "pass",
      "integrity.bumps_on_ledger": "pass",
    });
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(250_000);
  });

  it("fails integrity.bumps_on_ledger and stamps the dossier draft when the active document is replaced by the v1.0.0 snapshot", async () => {
    const { meridian, deps, amendment } = await amended();
    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const baseline = await charters.get("version:1.0.0");
    if (!baseline) throw new Error("no v1.0.0 snapshot");
    // The edit: outside any amendment, the active document becomes the earlier version again.
    await charters.upsert({ id: "active", charter: baseline.charter });

    // What the rollback does: the accepted, governed limit is gone from routing.
    expect((await meridian.routingInForce()).effective.autoApproveLimitCents).toBe(DEFAULT_ROUTING.autoApproveLimitCents);

    const inputs = await loadDossierInputs(meridian);
    expect(inputs.charter.version).toBe("1.0.0");
    const checks = inputs.context.fineness.checks;
    // The two checks that looked at the document alone still pass: it IS a well-formed v1.0.0.
    expect(find(checks, "integrity.active_matches_snapshot").status).toBe("pass");
    expect(find(checks, "integrity.changelog_continuous").status).toBe("pass");
    // The ledger says v1.1.0 was published.
    const ledger = find(checks, "integrity.bumps_on_ledger");
    expect(ledger.status).toBe("fail");
    expect(ledger.subjects).toEqual([`v1.1.0: ${amendment.id} is on the ledger and not in the changelog`]);
    expect(ledger.detail).toMatch(/records 1 version bump that the active charter's changelog does not list/);
    expect(ledger.detail).toMatch(/rolled back at rest/);
    expect(ledger.detail).toMatch(/does not stop the pipeline/);
    expect(inputs.context.fineness.stamp).toBe("draft");
    expect(buildDossier(inputs.charter, inputs.context).stamp).toBe("draft");
  });

  it("does not apply to a past version read from its snapshot, where later bumps are expected", async () => {
    const { meridian } = await amended();
    const past = await loadDossierInputs(meridian, "1.0.0");
    expect(past.isActive).toBe(false);
    expect(find(past.context.fineness.checks, "integrity.bumps_on_ledger").status).toBe("pass");
    expect(past.context.fineness.stamp).toBe("final");
  });

  it("reports both directions together, and ignores bump events without a version", () => {
    const bump = (proposalId: unknown, to: unknown): AuditEvent =>
      ({ id: `e-${String(to)}`, seq: 1, ts: "2026-11-02T12:00:00.000Z", actor: { type: "human", id: OWNER }, action: "charter.version.bumped", category: "workflow", mode: "human", detail: { proposalId, to } }) as unknown as AuditEvent;
    const v2: ProcessCharter = {
      ...structuredClone(DEFAULT_PROCESS_CHARTER),
      version: "1.1.0",
      changelog: [...DEFAULT_PROCESS_CHARTER.changelog, { version: "1.1.0", at: "2026-11-02T12:00:00.000Z", change: "Added control", proposalId: "AMD-X-001" }],
    };
    const snapshots = new Map([
      ["1.0.0", DEFAULT_PROCESS_CHARTER],
      ["1.1.0", v2],
    ]);
    const assess = (events: AuditEvent[], isActive = true) => find(assessCharter(v2, { snapshots, amendments: [], events, isActive }).checks, "integrity.bumps_on_ledger");

    expect(assess([bump("AMD-X-001", "1.1.0")]).status).toBe("pass");
    const both = assess([bump("AMD-Z-009", "1.2.0")]);
    expect(both.status).toBe("fail");
    expect(both.subjects).toEqual(["v1.1.0: AMD-X-001", "v1.2.0: AMD-Z-009 is on the ledger and not in the changelog"]);
    expect(both.detail).toMatch(/Also, 1 amendment version in the changelog has no charter\.version\.bumped event/);
    // Malformed rows are not evidence of anything.
    expect(assess([bump("AMD-X-001", "1.1.0"), bump("AMD-Z-009", undefined), bump(undefined, "9.9.9")]).status).toBe("pass");
    // Not the active document: only the forward direction is checked.
    expect(assess([bump("AMD-X-001", "1.1.0"), bump("AMD-Z-009", "1.2.0")], false).status).toBe("pass");
  });
});

/* ───────────────────────────── Timestamps ───────────────────────────── */

describe("generated files never print a date that nobody wrote", () => {
  const logWith = (at: string): EventLog => ({
    cases: [
      {
        caseId: "CLM-2026-000001",
        charterVersion: "1.0.0",
        closed: true,
        ledgerBacked: true,
        attributes: { channel: "web", lossType: "collision", lineOfBusiness: "auto", jurisdiction: "CA", routing: "human_review", outcome: "approved", fraudBand: "none", payoutBand: "1k_to_5k", synthetic: false },
      },
    ],
    events: [{ caseId: "CLM-2026-000001", seq: 1, at, activity: "intake", lifecycle: "complete", resource: "intake-agent", resourceType: "agent" }],
    degradedCaseIds: [],
  });

  it("XES: free text that Date.parse would read as a date is written as text, not as time:timestamp", () => {
    for (const at of ["x 1", "garbage 7", "1", "Tuesday", "2026", "12/31/2026", "]]> 1"]) {
      const xml = toXes(logWith(at));
      expect(xml, at).not.toContain("time:timestamp");
      expect(xml, at).toContain('<string key="meridian:at"');
      expect(xml, at).not.toMatch(/2001-\d\d-\d\d/);
    }
  });

  it("XES: an ISO-8601 instant, with Z or an offset, is a timestamp in UTC", () => {
    expect(toXes(logWith("2026-11-02T12:00:00.000Z"))).toContain('<date key="time:timestamp" value="2026-11-02T12:00:00.000Z"/>');
    expect(toXes(logWith("2026-11-02T12:00:00Z"))).toContain('<date key="time:timestamp" value="2026-11-02T12:00:00.000Z"/>');
    expect(toXes(logWith("2026-11-02T14:00:00.000+02:00"))).toContain('<date key="time:timestamp" value="2026-11-02T12:00:00.000Z"/>');
    // The right shape and an impossible date is still not a date.
    expect(toXes(logWith("2026-13-45T99:00:00.000Z"))).not.toContain("time:timestamp");
  });

  it("XES: a duration beyond the safe integers is left out rather than printed in exponent form", () => {
    const log = logWith("2026-11-02T12:00:00.000Z");
    log.events[0].durationMs = 1e21;
    const xml = toXes(log);
    expect(xml).not.toContain("meridian:durationMs");
    expect(xml).not.toContain("e+");
    log.events[0].durationMs = 1_234.4;
    expect(toXes(log)).toContain('<int key="meridian:durationMs" value="1234"/>');
  });

  it("XES: every int attribute holds an integer: a sequence or attempt that is not one is left out, never printed as NaN or 1e+21", () => {
    const INT = /<int key="[^"]*" value="([^"]*)"\/>/g;
    for (const bad of [1e21, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "7" as unknown as number, undefined as unknown as number]) {
      const log = logWith("2026-11-02T12:00:00.000Z");
      log.events[0].seq = bad;
      log.events[0].attempt = bad;
      log.events[0].durationMs = bad;
      const xml = toXes(log);
      const values = [...xml.matchAll(INT)].map((m) => m[1]);
      expect(values.length, String(bad)).toBeGreaterThan(0);
      for (const value of values) expect(value, String(bad)).toMatch(/^-?\d+$/);
      expect(xml, String(bad)).not.toContain('key="meridian:seq"');
      // The event itself is still there, with its name and its time.
      expect(xml).toContain('<string key="concept:name" value="intake"/>');
    }
    // Two events whose order cannot be read from their sequence keep the order they were given in.
    const log = logWith("2026-11-02T12:00:00.000Z");
    log.events = [
      { ...log.events[0], seq: Number.NaN, activity: "intake" },
      { ...log.events[0], seq: Number.NaN, activity: "verify" },
    ];
    const xml = toXes(log);
    expect(xml.indexOf('value="intake"')).toBeLessThan(xml.indexOf('value="verify"'));
    expect(toXes(logWith("2026-11-02T12:00:00.000Z"))).toContain('<int key="meridian:seq" value="1"/>');
  });

  it("Markdown: day() prints the day of an ISO date or instant and the escaped text of anything else", () => {
    expect(day("2026-09-01T10:30:00.000Z")).toBe("2026-09-01");
    expect(day("2026-09-01")).toBe("2026-09-01");
    expect(day("x 1")).toBe("x 1");
    expect(day("garbage 7")).toBe("garbage 7");
    expect(day("1")).toBe("1");
    expect(day("<b>| 2001")).toBe("&lt;b&gt;\\| 2001");
    expect(day(undefined)).toBe("");
  });

  it("Markdown: a charter whose dates are not dates prints them as text in the header and the change history", () => {
    const charter: ProcessCharter = { ...structuredClone(DEFAULT_PROCESS_CHARTER), updatedAt: "x 1" };
    charter.changelog = [{ ...charter.changelog[0], at: "garbage 7" }];
    const amendments: never[] = [];
    const fineness = assessCharter(charter, { snapshots: new Map(), amendments, events: [], isActive: true });
    const md = renderProcedureMarkdown(charter, {
      routing: { operator: DEFAULT_ROUTING, effective: DEFAULT_ROUTING },
      fineness,
      hallmarks: hallmarksFor(charter, new Map(), amendments, []),
      amendments,
      isActive: true,
    });
    expect(md).toContain("- Charter last changed: x 1 (active version)");
    expect(md).toMatch(/\| v1\.0\.0 \| garbage 7 \|/);
    expect(md).not.toMatch(/2001-\d\d-\d\d/);
  });
});

/* ───────────────────────────── A charter that is not the shape it should be ───────────────────────────── */

describe("an at-rest edit that leaves a non-text value in the charter is reported, not a 500", () => {
  async function editedAtRest(mutate: (charter: ProcessCharter) => void) {
    const { meridian, deps } = makeInsightDeps();
    await meridian.getCharter();
    const charters = deps.db.collection<{ id: string; charter: ProcessCharter }>("charters");
    const active = await charters.get("active");
    if (!active) throw new Error("no active charter");
    mutate(active.charter);
    await charters.upsert(active);
    const inputs = await loadDossierInputs(meridian);
    return { inputs, dossier: buildDossier(inputs.charter, inputs.context) };
  }
  const file = (dossier: ReturnType<typeof buildDossier>, format: string) => dossier.files.find((f) => f.format === format)?.content ?? "";
  const NOT_TEXT: unknown[] = [902, null, true, { section: "6A" }, ["NAIC MDL-902 §6A"]];

  it.each(NOT_TEXT.map((value) => [JSON.stringify(value), value] as const))("a control's regulatory reference set to %s", async (_label, value) => {
    const { inputs, dossier } = await editedAtRest((c) => {
      (c.nodes[2].controls[0] as { regulatoryRef: unknown }).regulatoryRef = value;
    });
    const controlId = inputs.charter.nodes[2].controls[0].id;
    // The edit is what the integrity check exists to report.
    expect(find(inputs.context.fineness.checks, "integrity.active_matches_snapshot").status).toBe("fail");
    expect(dossier.stamp).toBe("draft");
    // Whatever is there in place of a reference is not an entry of the registry, and is never printed as one.
    if (value !== null) {
      expect(find(inputs.context.fineness.checks, "controls.references_in_registry").subjects).toContain(controlId);
      expect(file(dossier, "md")).toContain(WITHHELD_REFERENCE);
      expect(file(dossier, "bpmn")).toContain("reference withheld: not in the regulatory registry");
      expect((JSON.parse(file(dossier, "json")) as { referencesOutsideRegistry: string[] }).referencesOutsideRegistry).toContain(controlId);
    }
    expect(file(dossier, "md")).not.toContain("[object Object]");
  });

  it.each(NOT_TEXT.map((value) => [JSON.stringify(value), value] as const))("a flow's condition set to %s", async (_label, value) => {
    const { inputs, dossier } = await editedAtRest((c) => {
      (c.edges[1] as { condition: unknown }).condition = value;
    });
    expect(find(inputs.context.fineness.checks, "integrity.active_matches_snapshot").status).toBe("fail");
    expect(dossier.stamp).toBe("draft");
    expect(dossier.files.map((f) => f.format)).toEqual(["md", "bpmn", "json"]);
    expect(file(dossier, "bpmn")).toContain("</bpmn:definitions>");
  });
});
