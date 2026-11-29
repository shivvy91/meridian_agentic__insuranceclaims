import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDatabase } from "@/core/db";
import { createLedger } from "@/core/ledger";
import { createMeridian } from "@/core/runtime";
import type { AuditEvent } from "@/core/types";
import { getScenario } from "@/data/scenarios";

const freshDir = () => mkdtempSync(join(tmpdir(), "meridian-ledger-trunc-"));

describe("ledger truncation detection", () => {
  it("detects deletion of the newest events via the persisted head", async () => {
    const db = getDatabase(freshDir());
    const ledger = createLedger(db);
    for (let i = 0; i < 5; i++) await ledger.append({ actor: { type: "system", id: "test" }, action: "test.event", category: "workflow", detail: { i } });
    expect((await ledger.verify()).ok).toBe(true);
    const audit = db.collection<AuditEvent>("audit");
    const events = (await audit.list()).sort((a, b) => a.seq - b.seq);
    await audit.delete(events[4].id);
    await audit.delete(events[3].id);
    const result = await ledger.verify();
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/2 newest event\(s\) missing/);
  });

  it("cross-checks claim attestations even when the head record is also rolled back", async () => {
    const dir = freshDir();
    const meridian = createMeridian({ dataDir: dir });
    const claim = await meridian.submitClaim(getScenario("clean-auto")!.buildSubmission());
    expect(claim.status).toBe("closed");
    expect((await meridian.verifyLedger()).ok).toBe(true);

    // An attacker truncates the tail AND rewrites the persisted head to match the shorter chain.
    const db = getDatabase(dir);
    const audit = db.collection<AuditEvent>("audit");
    const events = (await audit.list()).sort((a, b) => a.seq - b.seq);
    const keep = claim.compliance.attestation!.eventCount - 3;
    for (const e of events.filter((x) => x.seq > keep)) await audit.delete(e.id);
    const last = events.find((e) => e.seq === keep)!;
    await db.collection<{ id: string; seq: number; hash: string }>("meta").upsert({ id: "ledger:head", seq: last.seq, hash: last.hash });

    const result = await meridian.verifyLedger();
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/attestation for CLM-/);
  });
});
