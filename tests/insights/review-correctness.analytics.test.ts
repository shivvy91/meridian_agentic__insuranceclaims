/**
 * Correctness review of the Trace Register, Worked Paths and Dwell (regression tests for defects found in review).
 */
import { describe, expect, it } from "vitest";
// Helpers first: they load the agent registry, the root of the agent import graph.
import "../helpers";
import type { CaseAttributes, EventLog, TraceCase } from "@/core/types";
import { summarizeEventLog } from "@/insights/event-log";

const ATTRIBUTES: CaseAttributes = {
  channel: "web",
  lossType: "collision",
  lineOfBusiness: "auto",
  jurisdiction: "TX",
  routing: "human_review",
  outcome: "approved",
  fraudBand: "low",
  payoutBand: "1k_to_5k",
  synthetic: false,
};

const caseUnder = (caseId: string, charterVersion: string): TraceCase => ({ caseId, charterVersion, closed: true, ledgerBacked: true, attributes: ATTRIBUTES });

describe("summarizeEventLog: charter versions", () => {
  it("lists the versions cases were graded under in version order, so 1.10.0 follows 1.9.0", () => {
    // After ten accepted amendments the register holds claims graded under 1.10.0. Sorted as text that version
    // lands between 1.1.0 and 1.2.0, which reads as if it had been published before 1.2.0.
    const log: EventLog = {
      cases: ["1.10.0", "1.2.0", "1.9.0", "1.0.0", "1.1.0", "1.10.0", "2.0.0", "1.11.0"].map((v, i) => caseUnder(`C-${i}`, v)),
      events: [],
      degradedCaseIds: [],
    };
    expect(summarizeEventLog(log).charterVersions).toEqual(["1.0.0", "1.1.0", "1.2.0", "1.9.0", "1.10.0", "1.11.0", "2.0.0"]);
  });

  it("keeps a version string it cannot parse, after the ones it can", () => {
    const log: EventLog = { cases: [caseUnder("C-1", "draft"), caseUnder("C-2", "1.0.0"), caseUnder("C-3", "")], events: [], degradedCaseIds: [] };
    expect(summarizeEventLog(log).charterVersions).toEqual(["1.0.0", "", "draft"]);
  });
});
