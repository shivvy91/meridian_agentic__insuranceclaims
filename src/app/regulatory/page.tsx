// Import the runtime first: it loads the agent registry, which must be the root of the agent import
// graph (see src/core/runtime.ts) before anything else from that graph is evaluated.
import { getMeridian } from "@/core/runtime";
import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Card, PageHeader } from "@/components/ui";
import type { RoutingPolicy } from "@/core/types";
import { MDL_902, NAIC_MODEL_PROFILE, REGULATORY_PROFILES, clockCounting, describeDayCounting, formatRegulatoryDays, type RegulatoryProfile } from "@/core/regulatory";
import { formatCents } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Regulatory" };

interface ControlRow {
  requirement: string;
  section: string;
  enforcement: string;
  where: { label: string; href: string }[];
  status: "enforced" | "modeled" | "internal";
}

/** "DE-18-902: business days (ack, reply); calendar days (decision, status)" for each illustrative profile. */
function stateCountingSummary(): string {
  return REGULATORY_PROFILES.filter((p) => p.id !== NAIC_MODEL_PROFILE.id)
    .map((p) => `${p.id} — ${describeDayCounting(p).toLowerCase()}`)
    .join("; ");
}

/** Routing as the review gate enforces it: the stricter of the operator setting and the Process Charter in force. */
interface RoutingInForce {
  operator: RoutingPolicy;
  effective: RoutingPolicy;
  charterVersion: string;
}

function controlRows({ operator, effective, charterVersion }: RoutingInForce): ControlRow[] {
  // A limit the charter tightened is printed as enforced, with where it comes from and the operator value it overrides.
  const limit = (key: "autoApproveLimitCents" | "minGradeScore" | "maxFraudScore", format: (n: number) => string = String): string =>
    effective[key] === operator[key]
      ? format(effective[key])
      : `${format(effective[key])} (Process Charter v${charterVersion}; operator setting ${format(operator[key])} — the stricter applies)`;
  return [
    {
      requirement: "Days are calendar days",
      section: MDL_902.days,
      enforcement: `Every clock is computed by the active regulatory profile, with its own day counting per clock. The model profile counts calendar days; the illustrative state profiles count: ${stateCountingSummary()} (business days skip weekends; holidays not modeled). A deadline runs to the end of its due day (UTC; the risk state's local time zone is not modeled).`,
      where: [{ label: "Claim file → Compliance clocks", href: "/claims" }],
      status: "enforced",
    },
    {
      requirement: "Claim file allows pertinent events and dates to be reconstructed",
      section: MDL_902.fileDocumentation,
      enforcement:
        "Every agent action, decision, letter, payment, and CRM write is appended to a SHA-256 hash-chained, PII-minimized audit ledger. At close, the Compliance agent verifies the chain and attests the head hash; any claim exports as an examiner-ready audit pack.",
      where: [
        { label: "Audit Ledger", href: "/audit" },
        { label: "Claim file → Download audit pack", href: "/claims" },
      ],
      status: "enforced",
    },
    {
      requirement: "Acknowledge notification of claim within 15 days",
      section: MDL_902.ack,
      enforcement:
        "The ack clock starts at the FNOL's received-at instant. The Communications agent emails the acknowledgment at the acknowledge step. With no email on file, the letter is filed as a dated claim-file notation that written delivery is pending: it does not satisfy the clock, and a WRITTEN_DELIVERY_PENDING finding (critical once the clock is breached) tells staff to acknowledge by phone or mail and record it.",
      where: [
        { label: "Claim file → Communications", href: "/claims" },
        { label: "SLA sweep", href: "/integrations" },
      ],
      status: "enforced",
    },
    {
      requirement: "Reply to pertinent communications within 15 days",
      section: MDL_902.pertinentReply,
      enforcement: "Each profile carries the reply window, but the POC does not ingest inbound claimant correspondence, so this clock is modeled, not enforced.",
      where: [{ label: "Profiles below", href: "#profiles" }],
      status: "modeled",
    },
    {
      requirement: "Promptly provide forms, instructions, and reasonable assistance",
      section: MDL_902.forms,
      enforcement:
        "The acknowledgment links to the proof-of-loss form (with an offer to send a copy) and lists the documents still needed (from the intake agent's missing-information findings). Information requests itemize what is needed and why (control CTRL-FORMS-6D).",
      where: [{ label: "Claim file → Communications", href: "/claims" }],
      status: "enforced",
    },
    {
      requirement: "Accept or deny within 21 days of proofs of loss; written denials cite the specific provision",
      section: MDL_902.decision,
      enforcement:
        "The decision clock opens when verification finds properly executed proofs of loss and is satisfied by the written decision letter. A reviewer cannot deny without naming the provision (API 400), and the decision-notice step fails the run on any denial lacking one (CTRL-DENIAL-PROVISION). A downward adjustment is explained in the acceptance letter, quoting the provision when the reviewer cites one.",
      where: [
        { label: "Review Queue", href: "/review" },
        { label: "Claim file → Human review", href: "/claims" },
      ],
      status: "enforced",
    },
    {
      requirement: "If more time is needed, notify with reasons within the 21 days — then write 45 days from notification and every 45 days thereafter",
      section: MDL_902.moreTime,
      enforcement:
        "A status letter or information request sent before the 21-day decision date is the written more-time notice: it extends the decision clock, and the extension holds only while the 45-day letters stay on schedule. The daily SLA sweep sends that notice when the decision date is near, and a status letter with claimant-facing reasons when a 45-day cycle (counted from notification) is due within 3 days or overdue; it records breaches. Status letters stop once a decision is communicated — a cycle already missed stays breached.",
      where: [{ label: "Integrations & Ops → SLA sweep", href: "/integrations" }],
      status: "enforced",
    },
    {
      requirement: "Four-eyes on high-value or risk-flagged claims",
      section: "Internal control (Process Charter)",
      enforcement: `Straight-through processing only when verification recommends approval, payout ≤ ${limit("autoApproveLimitCents", formatCents)}, pre-decision grade ≥ ${limit("minGradeScore")}, fraud score ≤ ${limit("maxFraudScore")}, no critical deviations, and no missing information; otherwise a person decides. The review gate re-checks these limits independently of the Assayer's routing. At close, an approval while the policy was not in force fails the attestation unless the reviewer documented a coverage override (reason code and notes), and other critical Assayer deviations are carried onto the claim file as warnings.`,
      where: [{ label: "Process Charter", href: "/charter" }],
      status: "internal",
    },
    {
      requirement: "Payment only after a recorded decision",
      section: "Internal control (segregation of duties)",
      enforcement: "The payment step is skipped unless the claim carries an approved decision; payouts use idempotency keys so retries never double-pay (CTRL-PAY-AFTER-DECISION).",
      where: [{ label: "Claim file → Payment", href: "/claims" }],
      status: "internal",
    },
  ];
}

const STATUS_META: Record<ControlRow["status"], { label: string; tone: "success" | "neutral" | "info" }> = {
  enforced: { label: "Enforced", tone: "success" },
  modeled: { label: "Modeled only", tone: "neutral" },
  internal: { label: "Internal control", tone: "info" },
};

function statesLabel(p: RegulatoryProfile): string {
  return p.states === "*" ? "Default (all other states)" : p.states.join(", ");
}

export default async function RegulatoryPage() {
  const rows = controlRows(await getMeridian().routingInForce());
  const sources = [...new Map(REGULATORY_PROFILES.map((p) => [p.source, p.label])).entries()];

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Govern"
        title="Regulatory controls"
        subtitle="How Meridian implements the timeliness and documentation standards of the NAIC Unfair Property/Casualty Claims Settlement Practices Model Regulation (MDL-902)."
      />

      <div className="callout callout-warning" role="note">
        <p className="callout-title">Proof of concept — not legal advice</p>
        <p className="small">
          MDL-902 is a model regulation. Each state adopts its own version, with different day-counting, deadlines, and notice requirements. Meridian
          implements the model text as its default profile; the state profiles below are illustrative extension points that require legal review
          against the adopting state&apos;s current regulation. The insurer, policies, and claimants are fictitious.
        </p>
      </div>

      <Card title="Controls Meridian implements" subtitle="Requirement, where it comes from, how the platform enforces it, and where to see it working" className="card-flush">
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Requirement</th>
                <th scope="col">Section</th>
                <th scope="col">How Meridian enforces it</th>
                <th scope="col">Where to see it</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.requirement}>
                  <td>
                    <div className="stack-xs">
                      <strong>{r.requirement}</strong>
                      <span>
                        <Badge tone={STATUS_META[r.status].tone}>{STATUS_META[r.status].label}</Badge>
                      </span>
                    </div>
                  </td>
                  <td className="nowrap small">{r.section}</td>
                  <td className="small">{r.enforcement}</td>
                  <td className="small">
                    <ul className="link-list">
                      {r.where.map((w) => (
                        <li key={w.label}>
                          <Link href={w.href}>{w.label}</Link>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card
        id="profiles"
        title="Regulatory profiles"
        subtitle="The claim's risk state selects a profile when intake resolves the policy; open clocks are recomputed under it"
        className="card-flush"
      >
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Profile</th>
                <th scope="col">Verification</th>
                <th scope="col">States</th>
                <th scope="col">Day counting</th>
                <th scope="col" className="num">
                  Ack (§6A)
                </th>
                <th scope="col" className="num">
                  Reply (§6C)
                </th>
                <th scope="col" className="num">
                  Decision (§7A)
                </th>
                <th scope="col" className="num">
                  Status (§7B)
                </th>
                <th scope="col">Notes</th>
              </tr>
            </thead>
            <tbody>
              {REGULATORY_PROFILES.map((p) => (
                <tr key={p.id}>
                  <td>
                    <div className="stack-xs">
                      <strong>{p.label}</strong>
                      <code className="mono small muted">{p.id}</code>
                    </div>
                  </td>
                  <td>
                    {p.verification === "model_text" ? (
                      <Badge tone="success" title="Matches the NAIC model text">
                        Model text
                      </Badge>
                    ) : (
                      <Badge tone="warning" title="Illustrative — confirm against the adopting state's current regulation">
                        Needs legal review
                      </Badge>
                    )}
                  </td>
                  <td className="small">{statesLabel(p)}</td>
                  <td className="small">{describeDayCounting(p)}</td>
                  <td className="num nowrap">{formatRegulatoryDays(p.ackDays, clockCounting(p, "ack_15d"))}</td>
                  <td className="num nowrap">{formatRegulatoryDays(p.pertinentReplyDays, p.dayCounting)}</td>
                  <td className="num nowrap">{formatRegulatoryDays(p.decisionDays, clockCounting(p, "decision_21d"))}</td>
                  <td className="num nowrap">{formatRegulatoryDays(p.statusIntervalDays, clockCounting(p, "status_45d"))}</td>
                  <td className="small muted">{p.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid-2">
        <Card title="Sources">
          <ul className="link-list">
            {sources.map(([href, label]) => (
              <li key={href}>
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {label}
                </a>
              </li>
            ))}
          </ul>
          <p className="small muted mt-sm">
            The default profile ({NAIC_MODEL_PROFILE.id}) follows the model text. Linked state regulations are starting points for review, not verified
            implementations.
          </p>
        </Card>
        <Card title="What the POC does not cover">
          <ul className="small">
            <li>State holidays in business-day counting, the risk state&apos;s local time zone (days roll over at 00:00 UTC), and state-specific notice wording.</li>
            <li>Recording an acknowledgment made by phone or mail when no email is on file (the claim file flags it as pending; the POC has no form for it).</li>
            <li>Inbound claimant correspondence (the §6C 15-day reply clock is modeled but not tracked).</li>
            <li>Licensing, adjuster assignment rules, and state-specific fraud reporting obligations.</li>
            <li>Durable storage: the data directory is a local JSON store — use a database in production.</li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
