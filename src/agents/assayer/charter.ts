/**
 * The governed Process Charter — the declared claims-adjudication process every run is graded against —
 * plus its persistence and change governance.
 *
 *  - getActiveCharter(db): the active charter lives in the `charters` collection under id "active" (seeded from
 *    DEFAULT_PROCESS_CHARTER on first use). Every published version is also snapshotted as "version:<semver>"
 *    so a claim graded under an older version can be reconstructed (MDL-902 §4).
 *  - resolveAmendment(...): a human accepts or rejects a CharterAmendment. Accepting applies its change
 *    (add_control | adjust_threshold), bumps the minor version, appends the changelog, and audits
 *    `charter.amendment.resolved` + `charter.version.bumped`.
 *
 * Governed routing thresholds: ProcessCharter has no thresholds field, so accepted `adjust_threshold` changes are
 * stored on the persisted charter as an extension property (`thresholds`) and surfaced as a control on the target
 * node. Grading applies the STRICTER of the operator config and the governed charter value, so charter governance can
 * tighten routing but never loosen it past the configured ceiling.
 *
 * Import discipline: this module must not import src/agents/registry.ts (the registry imports the assayer,
 * and the orchestrator relies on the registry being the root of that cycle).
 */
import { z } from "zod";
import type { AppConfig } from "@/core/config";
import type { Database } from "@/core/db";
import { ConflictError, NotFoundError, ValidationError, toValidationIssues } from "@/core/errors";
import type { AuditLedger } from "@/core/ledger";
import { MDL_902 } from "@/core/regulatory";
import type { CharterAmendment, CharterControl, CharterNode, ProcessCharter, StepId } from "@/core/types";
import { formatCents } from "./format";

/* ───────────────────────────── Identifiers ───────────────────────────── */

/** Mirrors STEP_ORDER in src/agents/registry.ts (kept here to avoid an import cycle; a test pins them equal). */
export const CANONICAL_STEP_ORDER = [
  "intake",
  "crm_open",
  "acknowledge",
  "verify",
  "grade",
  "human_review",
  "decision_notice",
  "payment",
  "crm_settle",
  "compliance_close",
] as const satisfies readonly StepId[];

export const CONTROL_IDS = {
  fnolDated: "CTRL-FNOL-DATED",
  sorLinked: "CTRL-SOR-LINKED",
  ack15d: "CTRL-ACK-15D",
  forms6d: "CTRL-FORMS-6D",
  policyInForce: "CTRL-POL-INFORCE",
  payoutMath: "CTRL-PAYOUT-MATH",
  riskRouting: "CTRL-RISK-ROUTING",
  fourEyesHighValue: "CTRL-FOUR-EYES-HIGH-VALUE",
  denialProvision: "CTRL-DENIAL-PROVISION",
  decision21d: "CTRL-DECISION-21D",
  status45d: "CTRL-STATUS-45D",
  payAfterDecision: "CTRL-PAY-AFTER-DECISION",
  payoutIdempotent: "CTRL-PAYOUT-IDEMPOTENT",
  sorSettled: "CTRL-SOR-SETTLED",
  fileReconstructable: "CTRL-FILE-RECONSTRUCTABLE",
} as const;

export const EDGE_CONDITIONS = {
  routed: "routing = straight_through (auto-decide) | human_review (wait)",
  finalDecision: "decision ∈ {approve, adjust, deny}",
  approved: "decision = approved",
  denied: "decision = denied",
} as const;

/** Straight-through routing defaults (BUILD_SPEC §3.3) — used when no config is available (pure conformance checks). */
export const DEFAULT_ROUTING: AppConfig["routing"] = { mode: "risk_based", autoApproveLimitCents: 500_000, minGradeScore: 85, maxFraudScore: 0.25 };

/* ───────────────────────────── The default charter ───────────────────────────── */

const CHARTER_EPOCH = "2026-09-01T00:00:00.000Z";

const control = (id: string, kind: CharterControl["kind"], description: string, regulatoryRef?: string): CharterControl =>
  regulatoryRef ? { id, kind, description, regulatoryRef } : { id, kind, description };

const NODES: CharterNode[] = [
  {
    id: "intake",
    label: "FNOL intake",
    agent: "intake-agent",
    lane: "Intake",
    description:
      "Receive the first notice of loss from any channel, extract a structured claim (claimant, loss type, date, damaged items, estimate), resolve the policy by number or policyholder, and list every concrete information gap. The notice date starts the §6A acknowledgment clock and the §7B status cycle.",
    controls: [
      control(CONTROL_IDS.fnolDated, "evidence", "The notification of claim is dated on receipt and every information gap is recorded for the §6D instructions.", MDL_902.fileDocumentation),
    ],
    expectedDurationMins: 5,
  },
  {
    id: "crm_open",
    label: "Open claim in system of record",
    agent: "crm-agent",
    lane: "Systems of Record",
    description:
      "Upsert the policyholder Account, link the InsurancePolicy, and create the Claim, ClaimParticipant and ClaimItem records in Salesforce Financial Services Cloud with idempotent external-id upserts.",
    controls: [control(CONTROL_IDS.sorLinked, "evidence", "The claim is linked to its policy and claimant in the system of record before adjudication begins.", MDL_902.fileDocumentation)],
    expectedDurationMins: 5,
  },
  {
    id: "acknowledge",
    label: "Acknowledge & send forms",
    agent: "comms-agent",
    lane: "Communications",
    description:
      "Acknowledge the claim in writing with the claim number, adjuster contact, proof-of-loss form, the documents still needed and what happens next. With no email on file, a dated claim-file notation records the acknowledgment.",
    controls: [
      control(CONTROL_IDS.ack15d, "sla", "Acknowledge notification of claim within 15 days (a dated claim-file notation when it is not written).", MDL_902.ack),
      control(CONTROL_IDS.forms6d, "evidence", "Provide the necessary claim forms, instructions and reasonable assistance with the acknowledgment.", MDL_902.forms),
    ],
    expectedDurationMins: 15,
  },
  {
    id: "verify",
    label: "Verify coverage & risk",
    agent: "verification-agent",
    lane: "Adjudication",
    description:
      "Independently check the claim against the policy: in force on the date of loss, the coverage part that responds to the peril, limit and deductible, exclusions, documents, duplicates and fraud indicators — then recommend approve, deny or investigate with a payable amount and reserve.",
    controls: [
      control(CONTROL_IDS.policyInForce, "precondition", "The policy must be confirmed in force on the date of loss before any payment is recommended or approved."),
      control(CONTROL_IDS.payoutMath, "precondition", "The payable amount is computed by rules as min(max(0, loss − deductible), limit of liability) — the limit of liability being the coverage limit or, for property in a special-limit category, (loss − subject loss) + special limit; the model contributes judgment, never arithmetic."),
    ],
    expectedDurationMins: 10,
  },
  {
    id: "grade",
    label: "Grade & route",
    agent: "assayer-agent",
    lane: "Governance",
    description:
      "Replay the execution trace against this charter, grade the run across six weighted dimensions (conformance, timeliness, data quality, decision quality, compliance, explainability) and route the claim straight-through or to a human reviewer with specific reasons.",
    controls: [
      control(
        CONTROL_IDS.riskRouting,
        "precondition",
        "Straight-through only when verification recommends approve, the payout is within the auto-approve limit, the fraud score is at or below the maximum, the grade meets the minimum, there is no critical deviation and intake is complete; otherwise a human decides.",
      ),
    ],
    expectedDurationMins: 2,
  },
  {
    id: "human_review",
    label: "Human review gate",
    agent: "human",
    lane: "Adjudication",
    description:
      "A licensed adjuster approves, adjusts, denies (citing the provision) or requests information. Straight-through claims are auto-decided by policy. Every human decision is compared with the agent recommendation in the Calibration Log.",
    controls: [control(CONTROL_IDS.fourEyesHighValue, "four_eyes", "Payouts above the straight-through limit require a human adjuster's decision — never an automated approval.")],
    expectedDurationMins: 1440,
  },
  {
    id: "decision_notice",
    label: "Written decision notice",
    agent: "comms-agent",
    lane: "Communications",
    description:
      "Send the written acceptance (amount and breakdown) or denial quoting the specific policy provision, condition or exclusion relied on, and keep a copy in the claim file.",
    controls: [
      control(CONTROL_IDS.denialProvision, "evidence", "A denial is in writing and references the specific policy provision, condition or exclusion relied on.", MDL_902.decision),
      control(CONTROL_IDS.decision21d, "sla", "Advise the claimant of acceptance or denial within 21 days of receiving properly executed proofs of loss.", MDL_902.decision),
      control(CONTROL_IDS.status45d, "sla", "While the investigation remains incomplete, send a letter with reasons 45 days after notification and every 45 days thereafter.", MDL_902.moreTime),
    ],
    expectedDurationMins: 15,
  },
  {
    id: "payment",
    label: "Disburse payment",
    agent: "payment-agent",
    lane: "Settlement",
    description:
      "For an approved claim with a payable amount, ensure the recipient, create the outbound payment on Stripe Global Payouts with the claim's idempotency key, track its status and confirm payment to the claimant.",
    controls: [
      control(CONTROL_IDS.payAfterDecision, "segregation_of_duties", "Payment is released only after a recorded acceptance decision, for exactly the decided amount, by an agent other than the decision maker."),
      control(CONTROL_IDS.payoutIdempotent, "precondition", "A claim disburses at most once (idempotency key <claim>:payout:v1)."),
    ],
    expectedDurationMins: 10,
  },
  {
    id: "crm_settle",
    label: "Settle system of record",
    agent: "crm-agent",
    lane: "Systems of Record",
    description: "Write the decision back to the FSC Claim, create the ClaimCoverage reserve and, when paid, the ClaimPaymentSummary.",
    controls: [control(CONTROL_IDS.sorSettled, "evidence", "The system of record reflects the final decision, reserve and payment.", MDL_902.fileDocumentation)],
    expectedDurationMins: 5,
  },
  {
    id: "compliance_close",
    label: "Attest & close",
    agent: "compliance-agent",
    lane: "Governance",
    description:
      "Evaluate every MDL-902 control, verify the hash-chained audit ledger, attest the claim file, record the assayer's final grade and close the claim.",
    controls: [
      control(
        CONTROL_IDS.fileReconstructable,
        "evidence",
        "Every completed step has audit evidence on the hash-chained ledger, so pertinent events and their dates can be reconstructed from the claim file.",
        MDL_902.fileDocumentation,
      ),
    ],
    expectedDurationMins: 5,
  },
];

const linear = (from: StepId, to: StepId, condition?: string) => (condition ? { from, to, condition } : { from, to });

export const DEFAULT_PROCESS_CHARTER: ProcessCharter = {
  id: "meridian-claims-adjudication",
  version: "1.0.0",
  name: "Claims Adjudication — Process Charter",
  description:
    "Meridian's governed process for personal-lines first-party claims: intake, system-of-record sync, MDL-902 acknowledgment, verification, assayer grading and routing, the human review gate, written decision, disbursement, settlement and compliance attestation.",
  nodes: NODES,
  edges: [
    linear("intake", "crm_open"),
    linear("crm_open", "acknowledge"),
    linear("acknowledge", "verify"),
    linear("verify", "grade"),
    linear("grade", "human_review", EDGE_CONDITIONS.routed),
    linear("human_review", "decision_notice", EDGE_CONDITIONS.finalDecision),
    linear("decision_notice", "payment", EDGE_CONDITIONS.approved),
    linear("decision_notice", "crm_settle", EDGE_CONDITIONS.denied),
    linear("payment", "crm_settle"),
    linear("crm_settle", "compliance_close"),
  ],
  updatedAt: CHARTER_EPOCH,
  changelog: [
    {
      version: "1.0.0",
      at: CHARTER_EPOCH,
      change: "Initial governed Process Charter: 10 steps, NAIC MDL-902 timeliness/evidence controls, four-eyes on high-value payouts, payment segregated after decision.",
    },
  ],
};

/** Charter nodes in declared order — the token-replay reference sequence. */
export function charterStepOrder(charter: ProcessCharter): StepId[] {
  return charter.nodes.map((n) => n.id);
}

export function findNode(charter: ProcessCharter, step: StepId): CharterNode | undefined {
  return charter.nodes.find((n) => n.id === step);
}

/** The node that hosts a control (so deviations against it can be pinned to a step). */
export function controlHost(charter: ProcessCharter, controlId: string): StepId | undefined {
  return charter.nodes.find((n) => n.controls.some((c) => c.id === controlId))?.id;
}

/* ───────────────────────────── Governed thresholds ───────────────────────────── */

export const THRESHOLD_KEYS = ["routing.autoApproveLimitCents", "routing.minGradeScore", "routing.maxFraudScore"] as const;
export type ThresholdKey = (typeof THRESHOLD_KEYS)[number];
export type CharterThresholds = Partial<Record<ThresholdKey, number>>;

/** A persisted charter may carry governed thresholds (accepted `adjust_threshold` proposals). */
export type GovernedCharter = ProcessCharter & { thresholds?: CharterThresholds };

/** Governed thresholds on a charter (validated; anything malformed is ignored). */
export function charterThresholds(charter: ProcessCharter): CharterThresholds {
  const raw: unknown = (charter as { thresholds?: unknown }).thresholds;
  if (!raw || typeof raw !== "object") return {};
  const out: CharterThresholds = {};
  for (const key of THRESHOLD_KEYS) {
    const v: unknown = (raw as Record<string, unknown>)[key];
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

/** Routing thresholds in force: the stricter of the operator config and the governed charter. */
export function effectiveRouting(routing: AppConfig["routing"], charter: ProcessCharter): AppConfig["routing"] {
  const t = charterThresholds(charter);
  return {
    mode: routing.mode,
    autoApproveLimitCents: Math.min(routing.autoApproveLimitCents, t["routing.autoApproveLimitCents"] ?? Number.POSITIVE_INFINITY),
    minGradeScore: Math.max(routing.minGradeScore, t["routing.minGradeScore"] ?? Number.NEGATIVE_INFINITY),
    maxFraudScore: Math.min(routing.maxFraudScore, t["routing.maxFraudScore"] ?? Number.POSITIVE_INFINITY),
  };
}

export function thresholdValue(routing: AppConfig["routing"], key: ThresholdKey): number {
  switch (key) {
    case "routing.autoApproveLimitCents":
      return routing.autoApproveLimitCents;
    case "routing.minGradeScore":
      return routing.minGradeScore;
    case "routing.maxFraudScore":
      return routing.maxFraudScore;
  }
}

export function formatThreshold(key: ThresholdKey, value: number): string {
  if (key === "routing.autoApproveLimitCents") return formatCents(value);
  if (key === "routing.maxFraudScore") return value.toFixed(2);
  return String(value);
}

const THRESHOLD_CONTROLS: Record<ThresholdKey, { id: string; kind: CharterControl["kind"]; describe: (to: string, from: string) => string }> = {
  "routing.autoApproveLimitCents": {
    id: "CTRL-THRESHOLD-AUTO-APPROVE-LIMIT",
    kind: "four_eyes",
    describe: (to, from) => `Governed threshold: payouts above ${to} route to human review (previously ${from}).`,
  },
  "routing.minGradeScore": {
    id: "CTRL-THRESHOLD-MIN-GRADE",
    kind: "precondition",
    describe: (to, from) => `Governed threshold: an Assayer grade below ${to} routes to human review (previously ${from}).`,
  },
  "routing.maxFraudScore": {
    id: "CTRL-THRESHOLD-MAX-FRAUD-SCORE",
    kind: "precondition",
    describe: (to, from) => `Governed threshold: a fraud score above ${to} routes to human review (previously ${from}).`,
  },
};

function validThreshold(key: ThresholdKey, value: number): boolean {
  if (!Number.isFinite(value) || value < 0) return false;
  if (key === "routing.maxFraudScore") return value <= 1;
  if (key === "routing.minGradeScore") return value <= 100;
  return Number.isInteger(value);
}

/* ───────────────────────────── Change application (pure) ───────────────────────────── */

const stepIdSchema = z.enum(CANONICAL_STEP_ORDER);
const controlSchema = z.object({
  id: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(1_000),
  kind: z.enum(["precondition", "sla", "four_eyes", "evidence", "segregation_of_duties"]),
  regulatoryRef: z.string().trim().max(120).optional(),
});

export const charterChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add_control"), node: stepIdSchema, control: controlSchema }),
  z.object({ kind: z.literal("adjust_threshold"), key: z.enum(THRESHOLD_KEYS), from: z.number(), to: z.number() }),
]);
export type CharterChange = z.infer<typeof charterChangeSchema>;

export function parseCharterChange(change: unknown): CharterChange {
  const parsed = charterChangeSchema.safeParse(change);
  if (!parsed.success) {
    const issues = toValidationIssues(parsed.error.issues);
    throw new ValidationError(
      `Unsupported charter change (expected add_control or adjust_threshold): ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")}`,
      issues,
    );
  }
  return parsed.data;
}

export function describeCharterChange(change: CharterChange): string {
  if (change.kind === "add_control") return `Added control ${change.control.id} to ${change.node}: ${change.control.description}`;
  return `Adjusted ${change.key} from ${formatThreshold(change.key, change.from)} to ${formatThreshold(change.key, change.to)}`;
}

/** "1.4.2" → "1.5.0". Unparseable versions restart the minor line at 1.1.0. */
export function bumpMinor(version: string): string {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!m) return "1.1.0";
  return `${Number(m[1])}.${Number(m[2]) + 1}.0`;
}

/**
 * Applies a change to a copy of the charter and publishes the next minor version. Throws ValidationError for a change
 * that cannot be applied (unknown node, out-of-range threshold). Re-adding a control id replaces it (idempotent).
 */
export function applyCharterChange(charter: ProcessCharter, change: CharterChange, meta: { at: string; proposalId?: string }): GovernedCharter {
  const next: GovernedCharter = structuredClone(charter);
  if (change.kind === "add_control") {
    const node = next.nodes.find((n) => n.id === change.node);
    if (!node) throw new ValidationError(`Charter has no node "${change.node}"`, [{ path: "change.node", message: "unknown node" }]);
    upsertControl(node, change.control);
  } else {
    if (!validThreshold(change.key, change.to)) {
      throw new ValidationError(`Threshold ${change.key} cannot be set to ${change.to}`, [{ path: "change.to", message: "out of range" }]);
    }
    next.thresholds = { ...charterThresholds(charter), [change.key]: change.to };
    const spec = THRESHOLD_CONTROLS[change.key];
    const grade = next.nodes.find((n) => n.id === "grade");
    if (grade) {
      upsertControl(grade, {
        id: spec.id,
        kind: spec.kind,
        description: spec.describe(formatThreshold(change.key, change.to), formatThreshold(change.key, change.from)),
      });
    }
  }
  next.version = bumpMinor(charter.version);
  next.updatedAt = meta.at;
  next.changelog = [...charter.changelog, { version: next.version, at: meta.at, change: describeCharterChange(change), ...(meta.proposalId ? { proposalId: meta.proposalId } : {}) }];
  return next;
}

function upsertControl(node: CharterNode, c: CharterControl): void {
  const clean: CharterControl = c.regulatoryRef ? { id: c.id, kind: c.kind, description: c.description, regulatoryRef: c.regulatoryRef } : { id: c.id, kind: c.kind, description: c.description };
  const at = node.controls.findIndex((x) => x.id === c.id);
  if (at === -1) node.controls.push(clean);
  else node.controls[at] = clean;
}

/* ───────────────────────────── Persistence ───────────────────────────── */

interface StoredCharter {
  id: string;
  charter: GovernedCharter;
}

const ACTIVE_ID = "active";
const versionDocId = (version: string) => `version:${version}`;

const storedCharterSchema = z.object({
  charter: z.object({
    id: z.string(),
    version: z.string().min(1),
    name: z.string(),
    nodes: z.array(z.object({ id: z.string(), controls: z.array(z.object({ id: z.string() })) })).min(1),
    edges: z.array(z.object({ from: z.string(), to: z.string() })),
    changelog: z.array(z.object({ version: z.string() })),
  }),
});

const chartersOf = (db: Database) => db.collection<StoredCharter>("charters");

async function publish(db: Database, charter: GovernedCharter): Promise<GovernedCharter> {
  await chartersOf(db).upsert({ id: versionDocId(charter.version), charter });
  await chartersOf(db).upsert({ id: ACTIVE_ID, charter });
  return charter;
}

/** The active Process Charter, seeding the default on first use (or replacing an unreadable document). */
export async function getActiveCharter(db: Database): Promise<ProcessCharter> {
  const stored = await chartersOf(db).get(ACTIVE_ID);
  if (stored && storedCharterSchema.safeParse(stored).success) return stored.charter;
  return publish(db, structuredClone(DEFAULT_PROCESS_CHARTER));
}

/** A previously published version (for reconstructing how an older claim was graded). */
export async function getCharterVersion(db: Database, version: string): Promise<ProcessCharter | undefined> {
  const stored = await chartersOf(db).get(versionDocId(version));
  return stored && storedCharterSchema.safeParse(stored).success ? stored.charter : undefined;
}

/* ───────────────────────────── Governance lock ───────────────────────────── */

const g = globalThis as unknown as { __meridianGovernanceLocks?: WeakMap<Database, Promise<unknown>> };

/**
 * Serializes read-modify-write of the charter and proposals per database (proposal merges from concurrent reviews,
 * concurrent resolutions). Not re-entrant: never nest calls.
 */
export function withGovernanceLock<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  g.__meridianGovernanceLocks ??= new WeakMap();
  const previous = g.__meridianGovernanceLocks.get(db) ?? Promise.resolve();
  const run = previous.then(fn);
  g.__meridianGovernanceLocks.set(
    db,
    run.catch(() => undefined),
  );
  return run;
}

/* ───────────────────────────── Proposal resolution ───────────────────────────── */

/**
 * A human accepts or rejects a proposed charter change. Accepting applies the change and publishes the next minor
 * version. Throws NotFoundError (unknown id), ConflictError (already resolved) or ValidationError (bad input or an
 * unsupported change) — in which case nothing is persisted.
 */
/**
 * Governed thresholds only ever tighten. A threshold amendment is checked against the charter as it stands at
 * acceptance, not only when it was filed: if another accepted amendment has since governed the same threshold at an
 * equal or stricter value, accepting this one would loosen routing (or change nothing) and its "from" would misstate
 * the value it replaces. Such an amendment is stale: refuse it (409) and leave it proposed for a person to reject.
 * The comparison is charter-only because routing in force is already the stricter of operator config and charter.
 */
export function assertThresholdStillTightens(id: string, charter: ProcessCharter, change: Extract<CharterChange, { kind: "adjust_threshold" }>): void {
  const governed = charterThresholds(charter)[change.key];
  if (governed === undefined) return;
  const stricterIsLower = change.key !== "routing.minGradeScore";
  const tightens = stricterIsLower ? change.to < governed : change.to > governed;
  if (!tightens) {
    throw new ConflictError(
      `Charter amendment ${id} is stale: ${change.key} is already governed at ${formatThreshold(change.key, governed)}, so moving it to ${formatThreshold(change.key, change.to)} would not tighten routing. Reject it and file a new one if a change is still wanted.`,
    );
  }
}

export async function resolveAmendment(
  db: Database,
  ledger: AuditLedger,
  id: string,
  status: "accepted" | "rejected",
  reviewer: string,
  now: Date,
): Promise<CharterAmendment> {
  if (status !== "accepted" && status !== "rejected") throw new ValidationError('status must be "accepted" or "rejected"', [{ path: "status", message: "invalid" }]);
  const who = reviewer.trim();
  if (!who) throw new ValidationError("reviewer is required", [{ path: "reviewer", message: "required" }]);
  const at = now.toISOString();
  const actor = { type: "human" as const, id: who };

  return withGovernanceLock(db, async () => {
    const proposals = db.collection<CharterAmendment>("amendments");
    const proposal = await proposals.get(id);
    if (!proposal) throw new NotFoundError(`Charter amendment ${id} not found`);
    if (proposal.status !== "proposed") throw new ConflictError(`Charter amendment ${id} is already ${proposal.status}`);

    const current = await getActiveCharter(db);
    let published: GovernedCharter | undefined;
    let change: CharterChange | undefined;
    if (status === "accepted") {
      change = parseCharterChange(proposal.change);
      if (change.kind === "adjust_threshold") assertThresholdStillTightens(id, current, change);
      published = await publish(db, applyCharterChange(current, change, { at, proposalId: id }));
    }

    const resolved: CharterAmendment = { ...proposal, status, resolvedAt: at, resolvedBy: who };
    await proposals.upsert(resolved);

    await ledger.append({
      ts: at,
      actor,
      action: "charter.amendment.resolved",
      category: "decision",
      mode: "human",
      regulatoryRefs: [MDL_902.fileDocumentation],
      detail: {
        proposalId: id,
        status,
        title: proposal.title,
        targetNode: proposal.targetNode,
        changeKind: typeof proposal.change.kind === "string" ? proposal.change.kind : undefined,
        evidenceClaims: proposal.evidenceClaimIds.length,
        charterVersion: published?.version ?? current.version,
      },
    });
    if (published && change) {
      await ledger.append({
        ts: at,
        actor,
        action: "charter.version.bumped",
        category: "workflow",
        mode: "human",
        regulatoryRefs: [MDL_902.fileDocumentation],
        detail: { charterId: published.id, from: current.version, to: published.version, proposalId: id, change: describeCharterChange(change) },
      });
    }
    return resolved;
  });
}
