/**
 * Proving Run actions — the persisted, audited side of the replay (WP4). The pure computation lives in
 * src/insights/proving-run.ts.
 *
 *  - runProvingRun: reads the store, replays, stores one ProvingRun (`proving_runs`, id PRV-<nnn>) and appends one
 *    `charter.proving_run.completed` event carrying counts and ids only. It changes no claim and no charter.
 *  - proposeThresholdAmendment: files a tighten-only threshold change as a PROPOSED amendment (source
 *    "impact_study", id AMD-WIF.<KEY>-<nnn>) under the governance lock. A person must still accept it through
 *    resolveAmendment; nothing here publishes a charter version.
 *  - citeProvingRun: called by the runtime just before an acceptance is written. When a proving run for the
 *    amendment exists at the active charter version it appends `charter.amendment.proving_cited`, so the ledger shows
 *    which replay the decision had in front of it. With no such run it does nothing at all (it does not even read
 *    the charter or take the lock), because resolveAmendment reaches it on every acceptance. With one, it checks and
 *    appends under the governance lock and cites a run once per reviewer, so a double submit leaves one citation.
 *
 * The dot in "AMD-WIF." cannot occur in a normalised reviewer reason code, so the Calibration Log never matches these
 * ids (`amendmentReasonCode`) and never merges reviewer evidence into them.
 *
 * Must not import @/core/runtime. Assayer functions come from their own files, never from the barrel.
 */
import { z } from "zod";
import { applyCharterChange, assertThresholdStillTightens, formatThreshold, getActiveCharter, getCharterVersion, parseCharterChange, THRESHOLD_KEYS, withGovernanceLock } from "@/agents/assayer/charter";
import { ConflictError, NotFoundError, ValidationError, toValidationIssues } from "@/core/errors";
import type { CharterAmendment, ClaimRecord, ProcessCharter, ProvingRun, ProvingScenario, RoutingThresholdKey } from "@/core/types";
import type { InsightDeps } from "./deps";
import { THRESHOLD_META, assertTightening, computeProvingRun, gradedVersions, latestRunForAmendment, sortRunsNewestFirst } from "./proving-run";

/** Sequence behind PRV-<nnn> ids (distinct from every other counter in `meta`). */
const RUN_SEQUENCE = "proving_run";
/** Sequence behind AMD-WIF.<KEY>-<nnn>. The dot keeps it apart from the Calibration Log's `proposal:<CODE>` counters. */
const amendmentSequence = (segment: string) => `proposal:WIF.${segment}`;

const pad3 = (n: number) => String(n).padStart(3, "0");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const handleSchema = z.string({ error: "a name is required" }).trim().min(1, "a name is required").max(120);
const finite = z.number({ error: "must be a number" }).refine((n) => Number.isFinite(n), "must be a finite number");

const scenarioSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("amendment"), amendmentId: z.string().trim().min(1, "amendmentId is required").max(128) }),
  z.object({ kind: z.literal("what_if"), key: z.enum(THRESHOLD_KEYS), to: finite }),
]);

const proposalSchema = z.object({
  key: z.enum(THRESHOLD_KEYS),
  to: finite,
  proposedBy: handleSchema,
  provingRunId: z.string().trim().min(1).max(64).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string, prefix = ""): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = toValidationIssues(parsed.error.issues).map((i) => ({ ...i, path: prefix ? [prefix, i.path].filter(Boolean).join(".") : i.path }));
  throw new ValidationError(`Invalid ${what}: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`, issues);
}

/** Published snapshots of every charter version the claims were graded under (missing ones are simply absent). */
async function snapshotsFor(deps: InsightDeps, claims: readonly ClaimRecord[]): Promise<Map<string, ProcessCharter>> {
  const charters = new Map<string, ProcessCharter>();
  for (const version of gradedVersions(claims)) {
    const charter = await getCharterVersion(deps.db, version);
    if (charter) charters.set(version, charter);
  }
  return charters;
}

/** Counts and ids only: no reasons, no notes, no free text (AGENTS invariant 6). */
function completedDetail(run: ProvingRun): Record<string, unknown> {
  const change = run.change;
  const threshold = change.kind === "adjust_threshold";
  return {
    provingRunId: run.id,
    scenario: run.scenario.kind,
    ...(run.scenario.kind === "amendment" ? { proposalId: run.scenario.amendmentId } : {}),
    changeKind: change.kind,
    ...(threshold ? { thresholdKey: change.key, from: change.from, to: change.to } : {}),
    charterVersion: run.charterVersion,
    measurable: run.measurable,
    ...(run.measurable ? {} : { notMeasurable: threshold ? "not_tightening" : "no_evaluator" }),
    claims: run.population.claims,
    ...(run.measurable
      ? {
          replayed: run.population.replayed,
          notReplayable: run.population.notReplayable,
          baselineMismatch: run.population.baselineMismatch,
          straightThroughBefore: run.straightThrough.before.hits,
          straightThroughAfter: run.straightThrough.after.hits,
          flipped: run.flippedCount,
          syntheticReplayed: run.synthetic.hits,
        }
      : {}),
    ...(run.evidence ? { evidenceClaims: run.evidence.claims, evidenceFlipped: run.evidence.flipped, evidenceAlreadyGated: run.evidence.alreadyGated } : {}),
  };
}

/** Read-only replay; persists the result (`proving_runs`, id PRV-<nnn>) and audits one event with counts. */
export async function runProvingRun(deps: InsightDeps, scenario: ProvingScenario, requestedBy: string): Promise<ProvingRun> {
  const who = parse(handleSchema, requestedBy, "requestedBy", "requestedBy");
  const parsed: ProvingScenario = parse(scenarioSchema, scenario, "scenario", "scenario");

  let amendment: CharterAmendment | undefined;
  if (parsed.kind === "amendment") {
    amendment = await deps.db.collection<CharterAmendment>("amendments").get(parsed.amendmentId);
    if (!amendment) throw new NotFoundError(`Charter amendment ${parsed.amendmentId} not found`);
    if (amendment.status !== "proposed") {
      throw new ConflictError(`Charter amendment ${amendment.id} is already ${amendment.status}; a proving run replays a change that is still proposed`);
    }
  }

  const at = deps.now().toISOString();
  const [active, claims, policies] = await Promise.all([getActiveCharter(deps.db), deps.db.collection<ClaimRecord>("claims").list(), deps.policies.list()]);
  const charters = await snapshotsFor(deps, claims);
  const outcome = computeProvingRun({ scenario: parsed, amendment, active, charters, operator: deps.config.routing, claims, policies, at });

  const run: ProvingRun = { id: `PRV-${pad3(await deps.db.nextSequence(RUN_SEQUENCE))}`, at, requestedBy: who, ...outcome };
  const stored = await deps.db.collection<ProvingRun>("proving_runs").upsert(run);
  await deps.ledger.append({
    ts: at,
    actor: { type: "human", id: who },
    action: "charter.proving_run.completed",
    category: "workflow",
    mode: "system",
    detail: completedDetail(stored),
  });
  return stored;
}

export async function listProvingRuns(deps: InsightDeps): Promise<ProvingRun[]> {
  return sortRunsNewestFirst(await deps.db.collection<ProvingRun>("proving_runs").list());
}

const TITLES: Record<RoutingThresholdKey, string> = {
  "routing.autoApproveLimitCents": "Lower the straight-through payout limit",
  "routing.minGradeScore": "Raise the minimum grade for straight-through",
  "routing.maxFraudScore": "Lower the straight-through fraud-score ceiling",
};

function describeProposal(key: RoutingThresholdKey, from: number, to: number, run: ProvingRun | undefined): string {
  const change = `Impact study: ${THRESHOLD_META[key].label.toLowerCase()} ${formatThreshold(key, from)} → ${formatThreshold(key, to)}. Filed from a what-if, not from reviewer corrections.`;
  if (!run) return `${change} No proving run was filed with this proposal; run one before deciding.`;
  const { population, straightThrough, flippedCount } = run;
  return (
    `${change} Proving run ${run.id} replayed ${population.replayed} of ${plural(population.claims, "claim")} against charter v${run.charterVersion}: ` +
    `${flippedCount} of ${straightThrough.before.hits} straight-through ${straightThrough.before.hits === 1 ? "claim" : "claims"} would have been routed to a person ` +
    `(${population.baselineMismatch} excluded as baseline mismatch). It replays routing, not what a reviewer would have decided.`
  );
}

/** Files a tighten-only threshold change as a proposed amendment (source "impact_study", id AMD-WIF.<KEY>-<nnn>). */
export async function proposeThresholdAmendment(
  deps: InsightDeps,
  input: { key: RoutingThresholdKey; to: number; proposedBy: string; provingRunId?: string },
): Promise<CharterAmendment> {
  const { key, to, proposedBy: who, provingRunId } = parse(proposalSchema, input, "impact-study amendment");

  return withGovernanceLock(deps.db, async () => {
    const at = deps.now().toISOString();
    const active = await getActiveCharter(deps.db);
    // Tighten-only, and inside the charter's own range rules. Throws ValidationError; nothing is written.
    const { from } = assertTightening(key, to, deps.config.routing, active, at);

    let run: ProvingRun | undefined;
    if (provingRunId !== undefined) {
      run = await deps.db.collection<ProvingRun>("proving_runs").get(provingRunId);
      if (!run) throw new NotFoundError(`Proving run ${provingRunId} not found`);
      if (run.scenario.kind !== "what_if" || run.scenario.key !== key || run.scenario.to !== to) {
        throw new ValidationError(`Proving run ${run.id} replayed a different change and cannot be filed with this proposal`, [{ path: "provingRunId", message: "scenario does not match key and to" }]);
      }
      if (!run.measurable) {
        throw new ValidationError(`Proving run ${run.id} could not measure the change and cannot be filed with a proposal`, [{ path: "provingRunId", message: "run is not measurable" }]);
      }
      if (run.charterVersion !== active.version) {
        throw new ConflictError(`Proving run ${run.id} was computed against charter v${run.charterVersion}; the active charter is v${active.version}. Record a new proving run.`);
      }
    }

    const amendments = deps.db.collection<CharterAmendment>("amendments");
    const duplicate = (await amendments.list()).find((p) => p.status === "proposed" && p.source === "impact_study" && p.change.kind === "adjust_threshold" && p.change.key === key && p.change.to === to);
    if (duplicate) throw new ConflictError(`${duplicate.id} already proposes ${key} at ${formatThreshold(key, to)} and is awaiting a decision`);

    const segment = THRESHOLD_META[key].idSegment;
    const amendment: CharterAmendment = {
      id: `AMD-WIF.${segment}-${pad3(await deps.db.nextSequence(amendmentSequence(segment)))}`,
      createdAt: at,
      source: "impact_study",
      title: TITLES[key],
      description: describeProposal(key, from, to, run),
      targetNode: "grade",
      change: { kind: "adjust_threshold", key, from, to },
      evidenceClaimIds: [],
      status: "proposed",
      ...(run ? { provingRunId: run.id } : {}),
    };
    const stored = await amendments.upsert(amendment);
    await deps.ledger.append({
      ts: at,
      actor: { type: "human", id: who },
      action: "charter.amendment.created",
      category: "workflow",
      mode: "human",
      detail: {
        proposalId: stored.id,
        origin: "impact_study",
        title: stored.title,
        targetNode: stored.targetNode,
        changeKind: "adjust_threshold",
        thresholdKey: key,
        from,
        to,
        evidenceClaims: 0,
        charterVersion: active.version,
        ...(run ? { provingRunId: run.id, flipped: run.flippedCount, replayed: run.population.replayed } : {}),
      },
    });
    return stored;
  });
}

const CITED_ACTION = "charter.amendment.proving_cited";

/** Appends charter.amendment.proving_cited when a run exists for this amendment at the active version; otherwise does nothing. */
export async function citeProvingRun(deps: InsightDeps, amendmentId: string, reviewer: string): Promise<void> {
  const who = typeof reviewer === "string" ? reviewer.trim() : "";
  if (!who) return;
  const runsOf = deps.db.collection<ProvingRun>("proving_runs");
  const amendments = deps.db.collection<CharterAmendment>("amendments");
  // Cheapest check first, read-only and without the lock: with no proving run on file this touches nothing else.
  const onFile = await runsOf.list();
  if (onFile.length === 0) return;
  const candidate = await amendments.get(amendmentId);
  if (!candidate || !latestRunForAmendment(onFile, candidate)) return;

  // The check and the append run under the governance lock, so acceptances of one amendment that arrive together
  // (a double submit) are looked at one after the other. The runtime calls this before it takes the lock itself.
  await withGovernanceLock(deps.db, async () => {
    const amendment = await amendments.get(amendmentId);
    // Resolved while this call waited: there is no acceptance left to cite for (resolveAmendment reports the conflict).
    if (!amendment || amendment.status !== "proposed") return;

    const active = await getActiveCharter(deps.db);
    // A run computed against an earlier charter version is stale evidence: it is not cited.
    const run = latestRunForAmendment(
      (await runsOf.list()).filter((r) => r.charterVersion === active.version),
      amendment,
    );
    if (!run) return;

    const at = deps.now().toISOString();
    try {
      // Cite only an acceptance that can be applied; resolveAmendment reports the error for one that cannot.
      const change = parseCharterChange(amendment.change);
      if (change.kind === "adjust_threshold") assertThresholdStillTightens(amendment.id, active, change);
      applyCharterChange(active, change, { at, proposalId: amendment.id });
    } catch {
      return;
    }

    // One citation per reviewer and run while the amendment is undecided: a repeated or retried acceptance by the
    // same person relies on the citation already on the ledger instead of adding another.
    const already = (await deps.ledger.list({ category: "decision" })).some(
      (e) => e.action === CITED_ACTION && e.actor.type === "human" && e.actor.id === who && e.detail.proposalId === amendment.id && e.detail.provingRunId === run.id,
    );
    if (already) return;

    await deps.ledger.append({
      ts: at,
      actor: { type: "human", id: who },
      action: CITED_ACTION,
      category: "decision",
      mode: "human",
      detail: {
        proposalId: amendment.id,
        provingRunId: run.id,
        scenario: run.scenario.kind,
        charterVersion: run.charterVersion,
        measurable: run.measurable,
        claims: run.population.claims,
        ...(run.measurable
          ? {
              replayed: run.population.replayed,
              notReplayable: run.population.notReplayable,
              baselineMismatch: run.population.baselineMismatch,
              straightThroughBefore: run.straightThrough.before.hits,
              straightThroughAfter: run.straightThrough.after.hits,
              flipped: run.flippedCount,
            }
          : {}),
      },
    });
  });
}
