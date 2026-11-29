/**
 * Per-claim AI trace: every `llm.generate` call on the claim in ledger order, each AI agent's output confidence,
 * and a decision-rights table showing which outcomes the model shaped and which ones code (or a person) decided.
 * Server component; reads only the claim file and its audit events.
 */
import { AiStyles } from "@/components/ai/AiStyles";
import { formatCount, formatMs, formatScore } from "@/components/ai/format";
import { Badge, Card, EmptyState, GradeBadge, ModeBadge } from "@/components/ui";
import { FALLBACK_CATEGORY_LABELS, extractLlmCalls, summarizeLlmTelemetry, type LlmCallRecord } from "@/core/telemetry";
import type { AuditEvent, ClaimRecord, ExecutionMode } from "@/core/types";
import { formatCents, formatDateTime, formatPercent, titleCase } from "@/lib/format";
import type { ReactNode } from "react";

const RESOLUTION_LABELS: Record<string, string> = {
  number: "Matched by the policy number on the form",
  narrative_number: "Matched by the policy number quoted in the narrative",
  holder_email: "Matched by policyholder email",
  holder_name: "Matched by policyholder name",
  none: "No policy matched",
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function FallbackCell({ call }: { call: LlmCallRecord }) {
  if (call.mode === "llm") return <span className="muted">—</span>;
  const category = call.fallbackCategory ?? "unspecified";
  return (
    <span className="stack-xs">
      <Badge tone={call.isFallback ? (category === "refusal" ? "danger" : "warning") : "neutral"}>{call.isFallback ? FALLBACK_CATEGORY_LABELS[category] : "Offline"}</Badge>
      {call.fallbackReason && <code className="mono small">{call.fallbackReason}</code>}
    </span>
  );
}

function TraceTable({ calls, agentNames }: { calls: LlmCallRecord[]; agentNames: Record<string, string> }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>LLM calls in ledger order (timestamps UTC). Agent = owner of the prompt; “via” = the step that invoked it.</caption>
        <thead>
          <tr>
            <th scope="col" className="num">
              Seq
            </th>
            <th scope="col">Time</th>
            <th scope="col">Step</th>
            <th scope="col">Agent · task</th>
            <th scope="col">Mode</th>
            <th scope="col">Fallback</th>
            <th scope="col" className="num">
              Tokens in / out / cache
            </th>
            <th scope="col" className="num">
              Latency
            </th>
          </tr>
        </thead>
        <tbody>
          {calls.map((c) => (
            <tr key={c.eventId}>
              <td className="num">
                <a href={`#claim-evt-${c.seq}`} className="mono" title="Jump to the audit event">
                  {c.seq}
                </a>
              </td>
              <td className="small nowrap">
                <time dateTime={c.ts}>{formatDateTime(c.ts).replace(" UTC", "")}</time>
              </td>
              <td className="small">{c.step ? titleCase(c.step) : "—"}</td>
              <td>
                <span className="stack-xs">
                  <span className="small" style={{ fontWeight: 560 }}>
                    {agentNames[c.agent] ?? c.agent}
                  </span>
                  <code className="mono small">{c.task}</code>
                  {c.invokedBy !== c.agent && <span className="small muted">via {agentNames[c.invokedBy] ?? c.invokedBy}</span>}
                </span>
              </td>
              <td>
                <ModeBadge mode={c.mode} />
              </td>
              <td>
                <FallbackCell call={c} />
              </td>
              <td className="num small">
                {c.hasUsage ? `${formatCount(c.inputTokens)} / ${formatCount(c.outputTokens)} / ${formatCount(c.cacheReadTokens)}` : <span className="muted">none</span>}
              </td>
              <td className="num small">{formatMs(c.latencyMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Output({ title, mode, children }: { title: string; mode?: ExecutionMode; children: ReactNode }) {
  return (
    <div className="ai-output">
      <h3>
        <span>{title}</span>
        {mode ? <ModeBadge mode={mode} /> : <Badge>not run</Badge>}
      </h3>
      {children}
    </div>
  );
}

function AgentOutputs({ claim, deductions }: { claim: ClaimRecord; deductions: Map<string, Record<string, number>> }) {
  const { intake, verification: v } = claim;
  const llmLetters = claim.communications.filter((m) => m.generatedBy === "llm").length;
  return (
    <div className="ai-outputs">
      <Output title="Submission agent" mode={intake?.mode}>
        {intake ? (
          <p>
            Confidence <span className="ai-figure">{formatScore(intake.confidence)}</span> · completeness{" "}
            <span className="ai-figure">{formatPercent(intake.completenessScore)}</span> · {intake.missingInformation.length} gap
            {intake.missingInformation.length === 1 ? "" : "s"} flagged
          </p>
        ) : (
          <p>No extraction yet.</p>
        )}
      </Output>
      <Output title="Verification agent" mode={v?.mode}>
        {v ? (
          <p>
            Confidence <span className="ai-figure">{formatScore(v.confidence)}</span> · fraud score <span className="ai-figure">{formatScore(v.fraudScore)}</span> ·
            recommends <span className="ai-figure">{v.recommendation}</span>
          </p>
        ) : (
          <p>Not verified yet.</p>
        )}
      </Output>
      <Output title="Assayer grades" mode={claim.grades.at(-1)?.mode}>
        {claim.grades.length === 0 ? (
          <p>Not graded yet.</p>
        ) : (
          <ul className="link-list">
            {claim.grades.map((g) => {
              const d = deductions.get(g.id);
              const total = d ? Object.values(d).reduce((s, x) => s + x, 0) : undefined;
              return (
                <li key={g.id} className="row row-tight small">
                  <GradeBadge letter={g.letter} score={g.overallScore} />
                  <span>{g.stage === "final" ? "Final" : "Pre-decision"}</span>
                  <span className="muted">
                    · narrative {g.mode === "llm" ? "by Claude" : "by rules"}
                    {total !== undefined && ` · model deducted ${total} pt${total === 1 ? "" : "s"}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Output>
      <Output title="Communications agent" mode={claim.communications.length > 0 ? (llmLetters > 0 ? "llm" : "simulated") : undefined}>
        <p>
          <span className="ai-figure">{llmLetters}</span> of <span className="ai-figure">{claim.communications.length}</span> letters carry a Claude-written opening;
          the rest use the template opening.
        </p>
      </Output>
    </div>
  );
}

interface RightsRow {
  decision: string;
  rule: string;
  who: "ai" | "bounded" | "code" | "human";
  outcome: ReactNode;
}

const WHO: Record<RightsRow["who"], { label: string; tone: "accent" | "info" | "neutral" | "success" }> = {
  ai: { label: "AI-assisted", tone: "accent" },
  bounded: { label: "Code-bounded AI", tone: "info" },
  code: { label: "Code", tone: "neutral" },
  human: { label: "Person / policy", tone: "success" },
};

function decisionRows(claim: ClaimRecord, events: readonly AuditEvent[], deductions: Map<string, Record<string, number>>): RightsRow[] {
  const { intake, verification: v, decision } = claim;
  const resolution = events.find((e) => e.action === "policy.resolved" || e.action === "policy.unresolved");
  const method = str(resolution?.detail.method);
  const pre = [...claim.grades].filter((g) => g.stage === "pre_decision").at(-1);
  const headline = [...claim.grades].filter((g) => g.stage === "final").at(-1) ?? claim.grades.at(-1);
  const headlineDeduction = headline ? deductions.get(headline.id) : undefined;
  const llmLetters = claim.communications.filter((m) => m.generatedBy === "llm").length;
  const modeText = (m?: ExecutionMode) => (m === "llm" ? "Claude" : m === "simulated" ? "rules engine" : "—");

  return [
    {
      decision: "FNOL extraction",
      rule: "Structured form fields win over the model's extraction, which wins over the deterministic extractor.",
      who: "ai",
      outcome: intake ? (
        <>
          {titleCase(intake.lossType)} · {formatCents(intake.estimatedLossCents)} · by {modeText(intake.mode)}
        </>
      ) : (
        "Pending"
      ),
    },
    {
      decision: "Policy resolution",
      rule: "Policy-book lookup: form number → number in the narrative → holder email → name. A model-extracted identifier is only a retry key.",
      who: "code",
      outcome: method ? `${RESOLUTION_LABELS[method] ?? titleCase(method)}${intake?.policyNumber ? ` (${intake.policyNumber})` : ""}` : "Pending",
    },
    {
      decision: "Coverage, limit, deductible, payout",
      rule: "Rules engine: payout = max(0, min(loss, limit) − deductible); 0 when not covered. The model never does this arithmetic.",
      who: "code",
      outcome: v ? (
        v.coverageMatched ? (
          <>
            {v.coverageMatched.code} · {v.covered ? "covered" : "not covered"} · payable {formatCents(v.recommendedPayoutCents)}
          </>
        ) : (
          "No coverage part responds"
        )
      ) : (
        "Pending"
      ),
    },
    {
      decision: "Recommendation",
      rule: "Rules decide deny and investigate; the model may only escalate approve → investigate, and its confidence is clamped to a window around the rules' estimate.",
      who: "bounded",
      outcome: v ? (
        <>
          {titleCase(v.recommendation)} · confidence {formatScore(v.confidence)} · by {modeText(v.mode)}
        </>
      ) : (
        "Pending"
      ),
    },
    {
      decision: "Fraud signals & score",
      rule: "Rules compute the indicators and the score; the model may add indicators but cannot remove one.",
      who: "bounded",
      outcome: v ? `${v.fraudSignals.length} signal${v.fraudSignals.length === 1 ? "" : "s"} · score ${formatScore(v.fraudScore)}` : "Pending",
    },
    {
      decision: "Routing",
      rule: "Straight-through only for an approve recommendation within the auto-approve limit, minimum grade and maximum fraud score, with no critical deviation or missing information.",
      who: "code",
      outcome: pre ? (pre.routing.decision === "straight_through" ? "Straight-through" : `Human review (${pre.routing.reasons.length} reason${pre.routing.reasons.length === 1 ? "" : "s"})`) : "Pending",
    },
    {
      decision: "Grade",
      rule: "Rules score all six dimensions; the model writes the narrative and may only deduct a bounded number of points from decision quality and explainability.",
      who: "bounded",
      outcome: headline ? (
        <>
          {headline.letter} {Math.round(headline.overallScore)} · narrative by {modeText(headline.mode)}
          {headlineDeduction && ` · −${Object.values(headlineDeduction).reduce((s, x) => s + x, 0)} pts by model`}
        </>
      ) : (
        "Pending"
      ),
    },
    {
      decision: "Letters (MDL-902)",
      rule: "Templates carry every regulatory element; the model may write only the opening paragraph, which is screened before use.",
      who: "bounded",
      outcome: `${llmLetters} of ${claim.communications.length} with a Claude opening`,
    },
    {
      decision: "Final decision",
      rule: "A person at the review gate, or the straight-through policy (code) when routing allows it.",
      who: "human",
      outcome: decision ? (
        <>
          {titleCase(decision.outcome)} {decision.outcome === "approved" ? formatCents(decision.payoutCents) : ""} ·{" "}
          {decision.decidedBy.type === "human" ? `reviewer ${decision.decidedBy.id}` : decision.decidedBy.id}
        </>
      ) : (
        "Pending"
      ),
    },
  ];
}

function DecisionRights({ rows }: { rows: RightsRow[] }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <caption>Where AI was used — and where code decided</caption>
        <thead>
          <tr>
            <th scope="col">Decision</th>
            <th scope="col">Decided by</th>
            <th scope="col">Rule</th>
            <th scope="col">On this claim</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.decision}>
              <th scope="row" className="small" style={{ fontWeight: 560 }}>
                {r.decision}
              </th>
              <td className="ai-who">
                <Badge tone={WHO[r.who].tone}>{WHO[r.who].label}</Badge>
              </td>
              <td className="small muted">{r.rule}</td>
              <td className="small">{r.outcome}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The claim file's "AI trace" section (anchor #ai-trace). `events` may be the claim's events or the whole ledger. */
export function AiTracePanel({ claim, events, agentNames }: { claim: ClaimRecord; events: readonly AuditEvent[]; agentNames: Record<string, string> }) {
  const own = events.filter((e) => e.claimId === claim.id);
  const calls = extractLlmCalls(own);
  const { totals } = summarizeLlmTelemetry(own);
  const deductions = new Map<string, Record<string, number>>();
  for (const e of own) {
    if (e.action !== "grading.completed") continue;
    const id = str(e.detail.gradeId);
    const d = e.detail.llmDeductions;
    if (id && d && typeof d === "object") {
      deductions.set(id, Object.fromEntries(Object.entries(d as Record<string, unknown>).filter((kv): kv is [string, number] => typeof kv[1] === "number")));
    }
  }

  return (
    <Card id="ai-trace" className="claim-section" title="AI trace" subtitle="Every LLM call on this claim, each agent's confidence, and which decisions code — not the model — made">
      <AiStyles />
      <div className="stack">
        <div className="ai-trace-summary small" aria-label="AI usage on this claim">
          <Badge tone="accent">
            {totals.calls} LLM call{totals.calls === 1 ? "" : "s"}
          </Badge>
          <Badge tone={totals.llm > 0 ? "accent" : "neutral"}>{totals.llm} by Claude</Badge>
          <Badge>{totals.offline} offline</Badge>
          <Badge tone={totals.fallbacks > 0 ? "warning" : "neutral"}>
            {totals.fallbacks} fallback{totals.fallbacks === 1 ? "" : "s"}
          </Badge>
          <span className="muted">
            · tokens {formatCount(totals.usage.inputTokens)} in / {formatCount(totals.usage.outputTokens)} out · total latency {formatMs(totals.latency.totalMs)}
          </span>
        </div>

        <AgentOutputs claim={claim} deductions={deductions} />

        {calls.length > 0 ? (
          <TraceTable calls={calls} agentNames={agentNames} />
        ) : (
          <EmptyState title="No LLM calls recorded for this claim yet">
            <p>Each AI agent writes an llm.generate event to the audit ledger when it runs.</p>
          </EmptyState>
        )}

        <DecisionRights rows={decisionRows(claim, own, deductions)} />
        {totals.attempted === 0 && totals.calls > 0 && (
          <p className="small muted">
            This claim ran offline: every AI step used its deterministic rules engine (same schemas). With ANTHROPIC_API_KEY set the same trace shows Claude calls,
            tokens, latency and any fallback reasons.
          </p>
        )}
      </div>
    </Card>
  );
}
