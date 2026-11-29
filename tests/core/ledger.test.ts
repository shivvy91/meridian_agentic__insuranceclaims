import { describe, expect, it, vi } from "vitest";

vi.mock("@/agents/registry", () => ({ STEP_ORDER: [], STEP_HANDLERS: {}, AGENT_ROSTER: [] }));
vi.mock("@/agents/assayer", () => ({}));
vi.mock("@/agents/comms", () => ({}));
vi.mock("@/agents/ops", () => ({}));
vi.mock("@/integrations", () => ({}));

import { getDatabase } from "@/core/db";
import { GENESIS_HASH, createLedger } from "@/core/ledger";
import { ledgerFor } from "@/core/runtime";
import type { AuditEvent, AuditEventInput } from "@/core/types";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const freshDb = () => getDatabase(mkdtempSync(join(tmpdir(), "meridian-ledger-")));
const event = (n: number, claimId = "CLM-2026-000001"): AuditEventInput => ({
  claimId,
  actor: { type: "agent", id: "intake-agent" },
  action: `test.event.${n}`,
  category: "workflow",
  mode: "simulated",
  detail: { n, contact: "dana.whitfield@example.com", narrative: "secret narrative" },
});

async function seeded(count: number) {
  const db = freshDb();
  const ledger = ledgerFor(db);
  for (let i = 1; i <= count; i++) await ledger.append(event(i));
  const col = db.collection<AuditEvent>("audit");
  const all = (await col.list()).sort((a, b) => a.seq - b.seq);
  return { db, ledger, col, all };
}

describe("audit ledger verification", () => {
  it("verifies an intact chain and reports its head", async () => {
    const { ledger, all } = await seeded(5);
    const result = await ledger.verify();
    expect(result).toEqual({ ok: true, count: 5, headHash: all[4].hash });
    expect(all[0].prevHash).toBe(GENESIS_HASH);
    expect(all.slice(1).every((e, i) => e.prevHash === all[i].hash)).toBe(true);
  });

  it("minimizes PII on append (emails masked, free text dropped)", async () => {
    const { all } = await seeded(1);
    expect(all[0].detail).toEqual({ n: 1, contact: "d***@example.com", narrative: "[redacted]" });
  });

  it("detects an edited event stored back into the audit collection", async () => {
    const { ledger, col, all } = await seeded(5);
    await col.upsert({ ...all[2], detail: { ...all[2].detail, n: 999 } });
    const result = await ledger.verify();
    expect(result.ok).toBe(false);
    expect(result.brokenAtSeq).toBe(3);
    expect(result.reason).toMatch(/tampered/);
  });

  it("detects a rewritten event even when its own hash is recomputed (the next link breaks)", async () => {
    const { ledger, col, all } = await seeded(4);
    const { createHash } = await import("node:crypto");
    const { canonicalJson } = await import("@/core/ledger");
    const forged = { ...all[1], action: "test.event.forged" };
    const { hash: _old, ...rest } = forged;
    const rehash = createHash("sha256").update(forged.prevHash).update(canonicalJson(rest)).digest("hex");
    await col.upsert({ ...forged, hash: rehash });
    const result = await ledger.verify();
    expect(result.ok).toBe(false);
    expect(result.brokenAtSeq).toBe(3);
  });

  it("detects a deleted event (sequence gap)", async () => {
    const { ledger, col, all } = await seeded(4);
    await col.delete(all[1].id);
    const result = await ledger.verify();
    expect(result).toMatchObject({ ok: false, brokenAtSeq: 3 });
    expect(result.reason).toMatch(/sequence gap/);
  });
});

describe("ledgerFor", () => {
  it("returns one ledger per database, so concurrent writers never fork the chain", async () => {
    const db = freshDb();
    expect(ledgerFor(db)).toBe(ledgerFor(db));
    expect(ledgerFor(db)).not.toBe(ledgerFor(freshDb()));
    await Promise.all(Array.from({ length: 20 }, (_, i) => ledgerFor(db).append(event(i))));
    const result = await ledgerFor(db).verify();
    expect(result).toMatchObject({ ok: true, count: 20 });
  });

  it("documents why: two independent ledgers on one db race and corrupt the chain", async () => {
    const db = freshDb();
    const a = createLedger(db);
    const b = createLedger(db);
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).append(event(i))));
    expect((await a.verify()).ok).toBe(false);
  });
});
