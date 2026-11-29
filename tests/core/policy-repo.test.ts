import { describe, expect, it } from "vitest";
import { createPolicyRepository, levenshtein, nameSimilarity, normalizePersonName } from "@/core/policy-repo";
import type { Policy } from "@/core/types";
import { SAMPLE_POLICIES } from "@/data/policies";

describe("createPolicyRepository", () => {
  const repo = createPolicyRepository();

  it("finds a policy by number, trimmed and case-insensitive", async () => {
    expect((await repo.get("AUTO-TX-100245"))?.holderName).toBe("Dana Whitfield");
    expect((await repo.get("  auto-tx-100245 "))?.policyNumber).toBe("AUTO-TX-100245");
    expect(await repo.get("AUTO-TX-999999")).toBeUndefined();
    expect(await repo.get("")).toBeUndefined();
  });

  it("lists the whole sample book", async () => {
    expect((await repo.list()).map((p) => p.policyNumber)).toEqual(SAMPLE_POLICIES.map((p) => p.policyNumber));
  });

  it("returns clones so callers cannot mutate the book", async () => {
    const p = await repo.get("HO3-CO-220931");
    if (!p) throw new Error("missing");
    p.coverages[0].limitCents = 1;
    p.status = "cancelled";
    const again = await repo.get("HO3-CO-220931");
    expect(again?.status).toBe("in_force");
    expect(again?.coverages[0].limitCents).toBe(48_000_000);
    (await repo.list())[0].holderName = "Mallory";
    expect((await repo.list())[0].holderName).toBe("Dana Whitfield");
  });

  it("matches holder email exactly (case-insensitive) before trying the name", async () => {
    expect((await repo.findByHolder({ email: "TOMAS.OKAFOR@example.com" }))?.policyNumber).toBe("REN-DE-510066");
    expect(await repo.findByHolder({ email: "tomas.okafor@example.org" })).toBeUndefined();
    expect((await repo.findByHolder({ email: "dana.whitfield@example.com", name: "Ruth Calloway" }))?.policyNumber).toBe("AUTO-TX-100245");
    expect((await repo.findByHolder({ email: "nobody@example.com", name: "Ruth Calloway" }))?.policyNumber).toBe("AUTO-KY-410552");
  });

  it("matches names fuzzily: accents, case, punctuation, token order, small typos", async () => {
    expect((await repo.findByHolder({ name: "Tomas Okafor" }))?.policyNumber).toBe("REN-DE-510066");
    expect((await repo.findByHolder({ name: "okafor, tomás" }))?.policyNumber).toBe("REN-DE-510066");
    expect((await repo.findByHolder({ name: "Priya Natarjan" }))?.policyNumber).toBe("HO3-FL-330178");
    expect(await repo.findByHolder({ name: "Priscilla Nguyen" })).toBeUndefined();
    expect(await repo.findByHolder({})).toBeUndefined();
  });

  it("refuses to guess between two different insureds who match equally well", async () => {
    const base = SAMPLE_POLICIES[0] as Policy;
    const twins = createPolicyRepository([
      { ...base, policyNumber: "A-1", holderName: "Jon Smith", holderEmail: "a@example.com" },
      { ...base, policyNumber: "A-2", holderName: "Jan Smith", holderEmail: "b@example.com" },
    ]);
    expect(await twins.findByHolder({ name: "Jen Smith" })).toBeUndefined();
    expect((await twins.findByHolder({ name: "Jon Smith" }))?.policyNumber).toBe("A-1");
  });
});

describe("name matching primitives", () => {
  it("normalizes names and measures edit distance", () => {
    expect(normalizePersonName("  Tomás   O'Kafor ")).toBe("tomas okafor");
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("", "abc")).toBe(3);
    expect(nameSimilarity("dana whitfield", "dana whitfield")).toBe(1);
    expect(nameSimilarity("whitfield dana", "dana whitfield")).toBe(0.95);
    expect(nameSimilarity("dana whitfeld", "dana whitfield")).toBeCloseTo(0.8);
    expect(nameSimilarity("dan white", "dana whitfield")).toBe(0);
  });
});
