/**
 * Public showcase snapshot (ADR 0016): the build script's output, hydration of an empty store on first use, the
 * never-overwrite and once-per-dir rules, the opt-out, integrity checks, concurrent cold starts, and the
 * getMeridian() wiring.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMeridian, getMeridian } from "@/core/runtime";
import { HYDRATION_MARKER, SHOWCASE_MANIFEST, hydrateFromShowcase, isStoreEmpty, readShowcaseManifest, showcaseSettings, type ShowcaseSettings } from "@/core/showcase";
import type { BuildShowcaseResult } from "../../scripts/build-showcase";
import { SNAPSHOT_TIMEOUT_MS, buildTestSnapshot } from "../fixtures/showcase";

let snapshot: BuildShowcaseResult;
let settings: ShowcaseSettings;

beforeAll(async () => {
  snapshot = await buildTestSnapshot();
  settings = { enabled: true, dir: snapshot.outDir };
}, SNAPSHOT_TIMEOUT_MS);

const freshDir = () => join(mkdtempSync(join(tmpdir(), "meridian-hydrate-")), "data");
const collectionFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".json")).sort();

describe("scripts/build-showcase.ts", () => {
  it("writes every collection file and a manifest that matches them", () => {
    const manifest = readShowcaseManifest(snapshot.outDir);
    expect(manifest).toEqual(snapshot.manifest);
    expect(Object.keys(snapshot.manifest.files)).toEqual(expect.arrayContaining(["claims.json", "audit.json", "meta.json", "sources.json", "drafting_runs.json", "amendments.json", "proving_runs.json"]));
    expect(collectionFiles(snapshot.outDir)).toEqual([...Object.keys(snapshot.manifest.files), SHOWCASE_MANIFEST].sort());
    expect(snapshot.manifest.claims).toBeGreaterThan(20);
    expect(snapshot.manifest.ledger.count).toBeGreaterThan(100);
    expect(snapshot.manifest.cohort.endsAt).toBeDefined();
  });

  it("files one control finding that is not a deadline, leaves it proposed, and records a proving run on an open amendment", async () => {
    const dataDir = freshDir();
    expect(hydrateFromShowcase(dataDir, { settings }).status).toBe("hydrated");
    const svc = createMeridian({ dataDir });
    const filed = (await svc.listAmendments()).find((a) => a.id === snapshot.filedAmendmentId);
    expect(filed?.status).toBe("proposed");
    expect(filed?.source).toBe("sourcebook");
    expect(filed?.change.kind).toBe("add_control");
    expect((filed?.change as { control?: { kind?: string } }).control?.kind).not.toBe("sla");
    expect((await svc.listSources()).length).toBe(2);
    expect((await svc.listDraftingRuns()).length).toBe(2);
    const run = (await svc.listProvingRuns()).find((r) => r.id === snapshot.provingRunId);
    expect(run).toBeDefined();
    expect((await svc.listAmendments()).find((a) => a.id === snapshot.provedAmendmentId)?.status).toBe("proposed");
  });
});

describe("hydrateFromShowcase", () => {
  it("copies the snapshot into an empty data dir, and the copied ledger verifies as the same chain", async () => {
    const dataDir = freshDir();
    const outcome = hydrateFromShowcase(dataDir, { settings });
    expect(outcome).toMatchObject({ status: "hydrated", files: Object.keys(snapshot.manifest.files).length, claims: snapshot.manifest.claims });
    for (const name of Object.keys(snapshot.manifest.files)) {
      expect(readFileSync(join(dataDir, name)).equals(readFileSync(join(snapshot.outDir, name))), name).toBe(true);
    }
    expect(existsSync(join(dataDir, HYDRATION_MARKER))).toBe(true);

    const svc = createMeridian({ dataDir });
    const ledger = await svc.verifyLedger();
    expect(ledger).toMatchObject({ ok: true, count: snapshot.manifest.ledger.count, headHash: snapshot.manifest.ledger.headHash });
    expect((await svc.listClaims()).length).toBe(snapshot.manifest.claims);
    expect((await svc.cohortStatus()).loaded).toBe(true);
  });

  it("the hydrated store keeps working: new claims get fresh ids and the chain still verifies", async () => {
    const dataDir = freshDir();
    hydrateFromShowcase(dataDir, { settings });
    const svc = createMeridian({ dataDir });
    const before = new Set((await svc.listClaims()).map((c) => c.id));
    const [claim] = await svc.seedDemo();
    expect(before.has(claim.id)).toBe(false);
    const ledger = await svc.verifyLedger();
    expect(ledger.ok).toBe(true);
    expect(ledger.count).toBeGreaterThan(snapshot.manifest.ledger.count);
  });

  it("a wall-clock SLA sweep (the daily cron) on a freshly hydrated store changes no claim and sends nothing", async () => {
    const dataDir = freshDir();
    hydrateFromShowcase(dataDir, { settings });
    const svc = createMeridian({ dataDir });
    const before = JSON.stringify(await svc.listClaims());
    // The cohort is forward-dated: every clock still running is due after today, so nothing is late or due yet.
    expect(Date.parse(snapshot.manifest.cohort.endsAt ?? "")).toBeGreaterThan(Date.now());
    const result = await svc.slaSweep();
    expect(result.statusLettersSent).toEqual([]);
    expect(result.breaches).toEqual([]);
    expect(JSON.stringify(await svc.listClaims())).toBe(before);
    const ledger = await svc.verifyLedger();
    expect(ledger).toMatchObject({ ok: true, count: snapshot.manifest.ledger.count + 1 });
  });

  it("on a deployment older than the cohort's span, the cron sweep handles open cohort claims like any other and the ledger still verifies", async () => {
    const dataDir = freshDir();
    hydrateFromShowcase(dataDir, { settings });
    // Wall clock well past the cohort's simulated end: the snapshot was built weeks ago and never redeployed.
    const aged = new Date(Date.parse(snapshot.manifest.cohort.endsAt ?? "") + 30 * 86_400_000);
    const svc = createMeridian({ dataDir, now: () => aged });
    const before = await svc.listClaims();
    const openIds = new Set(before.filter((c) => c.status !== "closed").map((c) => c.id));
    const result = await svc.slaSweep();
    expect(result.examined).toBe(openIds.size);
    for (const letter of result.statusLettersSent) expect(openIds.has(letter.claimId)).toBe(true);
    for (const breach of result.breaches) expect(openIds.has(breach.claimId)).toBe(true);
    const after = await svc.listClaims();
    expect(after.map((c) => c.id).sort()).toEqual(before.map((c) => c.id).sort());
    // Closed claims are untouched; only the open ones may gain breach records and letters.
    const byId = new Map(after.map((c) => [c.id, c]));
    for (const c of before.filter((x) => !openIds.has(x.id))) expect(JSON.stringify(byId.get(c.id))).toBe(JSON.stringify(c));
    const ledger = await svc.verifyLedger();
    expect(ledger.ok).toBe(true);
    expect(ledger.count).toBeGreaterThan(snapshot.manifest.ledger.count);
  });

  it("leaves a data dir that holds data alone, and does not mark it", () => {
    const dataDir = freshDir();
    mkdirSync(dataDir, { recursive: true });
    const claims = JSON.stringify([{ id: "CLM-LOCAL-1" }]);
    writeFileSync(join(dataDir, "claims.json"), claims);
    expect(hydrateFromShowcase(dataDir, { settings })).toEqual({ status: "skipped", reason: "not_empty" });
    expect(readFileSync(join(dataDir, "claims.json"), "utf8")).toBe(claims);
    expect(collectionFiles(dataDir)).toEqual(["claims.json"]);
    expect(existsSync(join(dataDir, HYDRATION_MARKER))).toBe(false);
  });

  it("never overwrites a ledger even when there are no claims, nor a file it cannot read", () => {
    const withLedger = freshDir();
    mkdirSync(withLedger, { recursive: true });
    writeFileSync(join(withLedger, "audit.json"), JSON.stringify([{ id: "evt-1", seq: 1 }]));
    expect(hydrateFromShowcase(withLedger, { settings }).status).toBe("skipped");
    expect(JSON.parse(readFileSync(join(withLedger, "audit.json"), "utf8"))).toHaveLength(1);

    const unreadable = freshDir();
    mkdirSync(unreadable, { recursive: true });
    writeFileSync(join(unreadable, "claims.json"), "{not json");
    expect(isStoreEmpty(unreadable)).toBe(false);
    expect(hydrateFromShowcase(unreadable, { settings }).status).toBe("skipped");
  });

  it("treats collection files that hold empty arrays as an empty store", () => {
    const dataDir = freshDir();
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "claims.json"), "[]");
    writeFileSync(join(dataDir, "audit.json"), "[]");
    expect(hydrateFromShowcase(dataDir, { settings }).status).toBe("hydrated");
  });

  it("hydrates a data dir once: a hydrated store that is later reset stays empty", async () => {
    const dataDir = freshDir();
    expect(hydrateFromShowcase(dataDir, { settings }).status).toBe("hydrated");
    const svc = createMeridian({ dataDir });
    await svc.reset();
    expect(isStoreEmpty(dataDir)).toBe(true);
    expect(hydrateFromShowcase(dataDir, { settings })).toEqual({ status: "skipped", reason: "already_handled" });
    expect((await svc.listClaims()).length).toBe(0);
  });

  it("is off with MERIDIAN_SHOWCASE=off, and without a snapshot", () => {
    for (const value of ["off", "OFF", "false", "0", "no"]) expect(showcaseSettings({ MERIDIAN_SHOWCASE: value }, "/nowhere")).toEqual({ enabled: false });
    const dataDir = freshDir();
    expect(hydrateFromShowcase(dataDir, { settings: showcaseSettings({ MERIDIAN_SHOWCASE: "off", MERIDIAN_SHOWCASE_DIR: snapshot.outDir }) })).toEqual({ status: "skipped", reason: "disabled" });
    expect(existsSync(dataDir)).toBe(false);
    expect(hydrateFromShowcase(freshDir(), { settings: { enabled: true } })).toEqual({ status: "skipped", reason: "no_snapshot" });
    expect(hydrateFromShowcase(freshDir(), { settings: { enabled: true, dir: freshDir() } })).toEqual({ status: "skipped", reason: "no_snapshot" });
    expect(hydrateFromShowcase(":memory:", { settings })).toEqual({ status: "skipped", reason: "memory_store" });
  });

  it("finds the snapshot from MERIDIAN_SHOWCASE_DIR, else <cwd>/showcase only when that directory exists", () => {
    const cwd = mkdtempSync(join(tmpdir(), "meridian-cwd-"));
    expect(showcaseSettings({}, cwd)).toEqual({ enabled: true, dir: undefined });
    mkdirSync(join(cwd, "showcase"));
    expect(showcaseSettings({}, cwd)).toEqual({ enabled: true, dir: join(cwd, "showcase") });
    expect(showcaseSettings({ MERIDIAN_SHOWCASE_DIR: "snap" }, cwd)).toEqual({ enabled: true, dir: resolve(cwd, "snap") });
  });

  it("refuses a snapshot whose files do not match the manifest, and copies nothing", () => {
    const tampered = join(mkdtempSync(join(tmpdir(), "meridian-tampered-")), "showcase");
    cpSync(snapshot.outDir, tampered, { recursive: true });
    const claims = readFileSync(join(tampered, "claims.json"), "utf8");
    writeFileSync(join(tampered, "claims.json"), claims.replace("CLM-", "CLX-"));
    const dataDir = freshDir();
    const outcome = hydrateFromShowcase(dataDir, { settings: { enabled: true, dir: tampered } });
    expect(outcome.status).toBe("failed");
    expect(collectionFiles(dataDir)).toEqual([]);
    expect(existsSync(join(dataDir, HYDRATION_MARKER))).toBe(false);

    writeFileSync(join(tampered, SHOWCASE_MANIFEST), JSON.stringify({ format: 1, files: { "../etc.json": { bytes: 1, sha256: "0".repeat(64) } } }));
    expect(hydrateFromShowcase(freshDir(), { settings: { enabled: true, dir: tampered } }).status).toBe("failed");
  });

  it("concurrent cold starts on one data dir hydrate it exactly once", async () => {
    const dataDir = freshDir();
    const startAt = Date.now() + 1_500;
    const child = (): Promise<{ status: string; reason?: string }> =>
      new Promise((done, fail) => {
        const proc = spawn(process.execPath, ["--import", "tsx", "tests/fixtures/hydrate-child.ts", dataDir, snapshot.outDir, String(startAt)], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        proc.stdout.on("data", (b: Buffer) => (out += b.toString()));
        proc.stderr.on("data", (b: Buffer) => (err += b.toString()));
        proc.on("error", fail);
        proc.on("close", (code) => (code === 0 ? done(JSON.parse(out.trim().split("\n").at(-1) ?? "{}")) : fail(new Error(`child exited ${code}: ${err}`))));
      });
    const outcomes = await Promise.all([child(), child(), child(), child()]);
    expect(outcomes.filter((o) => o.status === "hydrated")).toHaveLength(1);
    for (const o of outcomes.filter((x) => x.status !== "hydrated")) expect(o).toEqual({ status: "skipped", reason: "already_handled" });
    expect(readdirSync(dataDir).filter((f) => /\.json\.showcase-\d+$/.test(f))).toEqual([]);
    const ledger = await createMeridian({ dataDir }).verifyLedger();
    expect(ledger).toMatchObject({ ok: true, count: snapshot.manifest.ledger.count });
  }, 60_000);
});

describe("getMeridian() hydrates the process store on first use", () => {
  const g = globalThis as { __meridianService?: unknown };
  const saved = { service: g.__meridianService, dataDir: process.env.MERIDIAN_DATA_DIR, flag: process.env.MERIDIAN_SHOWCASE, dir: process.env.MERIDIAN_SHOWCASE_DIR };
  afterEach(() => {
    g.__meridianService = saved.service;
    process.env.MERIDIAN_DATA_DIR = saved.dataDir;
    process.env.MERIDIAN_SHOWCASE = saved.flag;
    if (saved.dir === undefined) delete process.env.MERIDIAN_SHOWCASE_DIR;
    else process.env.MERIDIAN_SHOWCASE_DIR = saved.dir;
  });

  it("serves the snapshot when the store is empty", async () => {
    g.__meridianService = undefined;
    process.env.MERIDIAN_DATA_DIR = freshDir();
    delete process.env.MERIDIAN_SHOWCASE;
    process.env.MERIDIAN_SHOWCASE_DIR = snapshot.outDir;
    const svc = getMeridian();
    expect((await svc.listClaims()).length).toBe(snapshot.manifest.claims);
    expect((await svc.verifyLedger()).ok).toBe(true);
  });

  it("stays empty with MERIDIAN_SHOWCASE=off", async () => {
    g.__meridianService = undefined;
    process.env.MERIDIAN_DATA_DIR = freshDir();
    process.env.MERIDIAN_SHOWCASE = "off";
    process.env.MERIDIAN_SHOWCASE_DIR = snapshot.outDir;
    expect((await getMeridian().listClaims()).length).toBe(0);
  });
});
