/**
 * The shared Phase 0 contract that every insight package builds on: the new collections exist and are wiped by
 * reset(), the facade exposes every insight method, and the shared frame components render.
 * (Deliberately silent about stub behaviour: the packages replace the stub bodies.)
 */
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getDatabase, type CollectionName } from "@/core/db";
import { InsightsNav, ShareText, SyntheticBanner } from "@/components/insights/frame";
import { makeInsightDeps } from "../helpers";

const INSIGHT_COLLECTIONS: CollectionName[] = ["proving_runs", "sources", "drafting_runs"];

describe("insight collections", () => {
  it("are file-backed like the others and removed by reset()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-test-db-"));
    const db = getDatabase(dir);
    for (const name of INSIGHT_COLLECTIONS) {
      await db.collection<{ id: string }>(name).upsert({ id: "x" });
      expect(existsSync(join(dir, `${name}.json`))).toBe(true);
    }
    await db.reset();
    for (const name of INSIGHT_COLLECTIONS) {
      expect(existsSync(join(dir, `${name}.json`))).toBe(false);
      expect(await db.collection(name).size()).toBe(0);
    }
  });

  it("are emptied by the service's reset()", async () => {
    const { meridian, deps } = makeInsightDeps();
    for (const name of INSIGHT_COLLECTIONS) await deps.db.collection<{ id: string }>(name).upsert({ id: "x" });
    await deps.db.collection<{ id: string }>("meta").upsert({ id: "cohort:current" });
    await meridian.reset();
    for (const name of INSIGHT_COLLECTIONS) expect(await deps.db.collection(name).list()).toEqual([]);
    expect(await deps.db.collection("meta").get("cohort:current")).toBeUndefined();
  });
});

describe("MeridianService facade", () => {
  it("exposes every process-insight and Sourcebook method", () => {
    const { meridian } = makeInsightDeps();
    const methods = [
      "listCharterVersions",
      "getCharterVersion",
      "routingInForce",
      "cohortStatus",
      "seedCohort",
      "runProvingRun",
      "listProvingRuns",
      "proposeThresholdAmendment",
      "recordDossierPublished",
      "listSources",
      "addSource",
      "loadSampleSources",
      "draftFromSource",
      "listDraftingRuns",
      "fileFinding",
    ] as const;
    for (const name of methods) expect(typeof meridian[name], name).toBe("function");
  });
});

describe("insights frame", () => {
  it("InsightsNav links the six insight pages in order and marks the active one", () => {
    const html = renderToStaticMarkup(createElement(InsightsNav, { active: "proving" }));
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual(["/insights", "/insights/dwell", "/insights/proving", "/insights/versions", "/insights/dossier", "/insights/sourcebook"]);
    for (const label of ["Worked Paths", "Dwell &amp; Rework", "Proving Runs", "Versions", "Dossier", "Sourcebook"]) expect(html).toContain(label);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/href="\/insights\/proving"[^>]*aria-current="page"|aria-current="page"[^>]*href="\/insights\/proving"/);
  });

  it("ShareText prints counts, never a bare percentage", () => {
    expect(renderToStaticMarkup(createElement(ShareText, { share: { hits: 4, n: 12 } }))).toContain("4 of 12");
    expect(renderToStaticMarkup(createElement(ShareText, { share: { hits: 4, n: 12 } }))).not.toContain("%");
  });

  it("SyntheticBanner renders without a cohort", () => {
    expect(() => renderToStaticMarkup(createElement("div", null, createElement(SyntheticBanner, { cohort: { loaded: false } })))).not.toThrow();
  });
});
