import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/ActionButton";
import { AiStyles } from "@/components/ai/AiStyles";
import { GradeDistributionBar, LatencyBars, ModeMixCell, StackedBar, modeSegments } from "@/components/ai/charts";
import { EvalCard, type EvalLoad } from "@/components/ai/EvalCard";
import { formatCount, formatMs, formatScore, formatUsdEstimate, widthPct } from "@/components/ai/format";
import { Badge, Card, EmptyState, KpiTile, ModeBadge, PageHeader, SeverityBadge, type BadgeTone } from "@/components/ui";
import { getMeridian } from "@/core/runtime";
import {
  FALLBACK_CATEGORY_LABELS,
  LLM_PRICE_ENV,
  parseEvalReport,
  readLlmPrices,
  summarizeAiQuality,
  summarizeLlmTelemetry,
  type AiQualitySummary,
  type LlmPriceConfig,
  type LlmTelemetrySummary,
} from "@/core/telemetry";
import type { IntegrationStatus } from "@/core/types";
import { formatDateTime, formatPercent } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "AI Operations" };

const EVAL_REPORT_RELATIVE = "evals/reports/latest.json";

/** Reads the offline evaluation report written by `npm run eval` (shipped on Vercel via outputFileTracingIncludes). */
async function loadEvalReport(): Promise<EvalLoad> {
  let text: string;
  try {
    text = await readFile(join(process.cwd(), "evals/reports/latest.json"), "utf8");
  } catch {
    return { status: "missing" };
  }
  try {
    const report = parseEvalReport(JSON.parse(text));
    return report ? { status: "ok", report } : { status: "invalid", reason: "The file is not a JSON object." };
  } catch {
    return { status: "invalid", reason: "The file is not valid JSON." };
  }
}

const pct = (n: number | null) => formatPercent(n, n !== null && n > 0 && n < 0.1 ? 1 : 0);

function fallbackTone(rate: number | null): BadgeTone | undefined {
  if (rate === null) return undefined;
  return rate === 0 ? "success" : rate <= 0.05 ? "info" : rate <= 0.2 ? "warning" : "danger";
}

const MODE_LABEL: Record<LlmTelemetrySummary["totals"]["executionMode"], string> = { none: "—", simulated: "Simulated", llm: "Claude", mixed: "Mixed" };

/* ───────────────────────────── KPI tiles ───────────────────────────── */

function Kpis({ t, pricing, runtime }: { t: LlmTelemetrySummary; pricing: LlmPriceConfig; runtime?: IntegrationStatus }) {
  const { totals } = t;
  const tokensHint =
    totals.usage.callsWithUsage === 0
      ? "No call reported usage — the rules engine consumes no tokens"
      : `input / output · ${formatCount(totals.usage.cacheReadTokens)} cache-read · ${totals.usage.callsWithUsage} call${totals.usage.callsWithUsage === 1 ? "" : "s"} with usage`;
  const costHint = t.cost
    ? `input ${formatUsdEstimate(t.cost.inputUsd)} · output ${formatUsdEstimate(t.cost.outputUsd)}${t.cost.cacheReadUsd === null ? " · cache reads unpriced" : ""}`
    : pricing.invalid.length > 0
      ? `Invalid price in ${pricing.invalid.join(", ")} — use a non-negative number (USD per million tokens)`
      : `Set ${LLM_PRICE_ENV.input} and ${LLM_PRICE_ENV.output} to estimate cost`;
  return (
    <div className="kpi-grid" role="list" aria-label="AI operations metrics">
      <div role="listitem">
        <KpiTile label="LLM calls" value={formatCount(totals.calls)} hint={`${totals.claims} claim${totals.claims === 1 ? "" : "s"} · ${t.byTask.length} task${t.byTask.length === 1 ? "" : "s"}`} tone="accent" />
      </div>
      <div role="listitem">
        <KpiTile
          label="Execution mode"
          value={MODE_LABEL[totals.executionMode]}
          hint={`${totals.llm} by Claude · ${totals.offline} offline · runtime now: ${runtime?.mode === "llm" ? "Claude" : "simulated"}`}
          tone={totals.executionMode === "llm" ? "accent" : totals.executionMode === "mixed" ? "warning" : "info"}
        />
      </div>
      <div role="listitem">
        <KpiTile
          label="Fallback rate"
          value={totals.fallbackRate === null ? "n/a" : pct(totals.fallbackRate)}
          hint={totals.attempted === 0 ? "No call attempted Claude (offline)" : `${totals.fallbacks} of ${totals.attempted} Claude attempts fell back`}
          tone={fallbackTone(totals.fallbackRate)}
        />
      </div>
      <div role="listitem">
        <KpiTile
          label="p95 latency"
          value={formatMs(totals.latency.p95Ms)}
          hint={`p50 ${formatMs(totals.latency.p50Ms)} · max ${formatMs(totals.latency.maxMs)} · nearest-rank`}
          tone="info"
        />
      </div>
      <div role="listitem">
        <KpiTile label="Tokens" value={`${formatCount(totals.usage.inputTokens)} / ${formatCount(totals.usage.outputTokens)}`} hint={tokensHint} />
      </div>
      <div role="listitem">
        <KpiTile label="Est. cost" value={t.cost ? formatUsdEstimate(t.cost.totalUsd) : "—"} hint={costHint} tone={t.cost ? "success" : undefined} />
      </div>
    </div>
  );
}

/* ───────────────────────────── Execution mode explainer ───────────────────────────── */

function ExecutionModeCard({ t, runtime }: { t: LlmTelemetrySummary; runtime?: IntegrationStatus }) {
  const live = runtime?.mode === "llm";
  return (
    <Card
      id="execution-mode"
      title="Execution mode — simulated vs Claude"
      subtitle="Same agents, same output schemas, same audit trail; only the reasoning engine changes"
      actions={runtime ? <ModeBadge mode={runtime.mode} /> : undefined}
    >
      <div className="stack-sm">
        <div className="ai-callout-grid">
          <div className="ai-mode-card" data-active={live ? "false" : "true"}>
            <h3>
              Simulated {!live && <Badge tone="accent">active</Badge>}
            </h3>
            <p className="small">
              No API key (or <code className="ai-code">MERIDIAN_LLM_MODE=simulated</code>): every AI agent runs its deterministic rules engine and returns the same
              Zod-validated schema. No network and no tokens; latency is the in-process rules engine, so it is near zero by design.
            </p>
          </div>
          <div className="ai-mode-card" data-active={live ? "true" : "false"}>
            <h3>
              Claude {live && <Badge tone="accent">active</Badge>}
            </h3>
            <p className="small">
              With <code className="ai-code">ANTHROPIC_API_KEY</code> the same agents call Claude with structured outputs (model from{" "}
              <code className="ai-code">ANTHROPIC_MODEL</code> or auto-discovered). A refusal, schema failure, max_tokens or API error falls back to the rules
              engine and the reason is written to the ledger — counted below as a fallback.
            </p>
          </div>
        </div>
        <p className="small muted">
          {runtime?.detail}
          {t.totals.models.length > 0 && <> Models observed in the ledger: {t.totals.models.join(", ")}.</>}
          {t.totals.firstAt && t.totals.lastAt && (
            <>
              {" "}
              Calls span {formatDateTime(t.totals.firstAt)} – {formatDateTime(t.totals.lastAt)}.
            </>
          )}
        </p>
        <p className="small muted">Code owns every number that matters — coverage, limits, deductibles, payouts, deadlines and routing thresholds — in both modes.</p>
      </div>
    </Card>
  );
}

/* ───────────────────────────── Tables ───────────────────────────── */

function AgentTable({ t, agentNames }: { t: LlmTelemetrySummary; agentNames: Record<string, string> }) {
  return (
    <Card id="agents" className="card-flush" title="Per agent" subtitle="Grouped by the agent that owns the prompt; the invoking step is in each claim's AI trace">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col" className="num">
                Calls
              </th>
              <th scope="col">Mode mix</th>
              <th scope="col" className="num">
                Fallback rate
              </th>
              <th scope="col" className="num">
                Tokens in / out
              </th>
              <th scope="col" className="num">
                Cache read
              </th>
              <th scope="col" className="num">
                p50
              </th>
              <th scope="col" className="num">
                p95
              </th>
            </tr>
          </thead>
          <tbody>
            {t.byAgent.map((a) => (
              <tr key={a.key}>
                <th scope="row" style={{ fontWeight: 560 }}>
                  {agentNames[a.key] ?? a.key}
                  <div className="small muted mono">{a.tasks.join(", ")}</div>
                </th>
                <td className="num">{a.calls}</td>
                <td>
                  <ModeMixCell mix={a.mix} />
                </td>
                <td className="num">{a.fallbackRate === null ? "n/a" : pct(a.fallbackRate)}</td>
                <td className="num">
                  {formatCount(a.usage.inputTokens)} / {formatCount(a.usage.outputTokens)}
                </td>
                <td className="num">{formatCount(a.usage.cacheReadTokens)}</td>
                <td className="num">{formatMs(a.latency.p50Ms)}</td>
                <td className="num">{formatMs(a.latency.p95Ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function TaskTable({ t, agentNames }: { t: LlmTelemetrySummary; agentNames: Record<string, string> }) {
  return (
    <Card id="tasks" className="card-flush" title="Per task" subtitle="One row per LLM task label (the `task` field of each llm.generate event)">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Task</th>
              <th scope="col">Agent</th>
              <th scope="col" className="num">
                Calls
              </th>
              <th scope="col">Mode mix</th>
              <th scope="col" className="num">
                Tokens in / out / cache
              </th>
              <th scope="col" className="num">
                p50 / p95
              </th>
            </tr>
          </thead>
          <tbody>
            {t.byTask.map((k) => (
              <tr key={k.key}>
                <th scope="row" className="mono" style={{ fontWeight: 500 }}>
                  {k.key}
                </th>
                <td className="small">{agentNames[k.agent] ?? k.agent}</td>
                <td className="num">{k.calls}</td>
                <td>
                  <ModeMixCell mix={k.mix} />
                </td>
                <td className="num">
                  {formatCount(k.usage.inputTokens)} / {formatCount(k.usage.outputTokens)} / {formatCount(k.usage.cacheReadTokens)}
                </td>
                <td className="num">
                  {formatMs(k.latency.p50Ms)} / {formatMs(k.latency.p95Ms)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function ClaimTable({ t }: { t: LlmTelemetrySummary }) {
  return (
    <Card id="claims" className="card-flush" title="Per claim" subtitle="Open a claim's AI trace to see each call in order, next to the decisions code made">
      <div className="table-wrap tall">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Claim</th>
              <th scope="col" className="num">
                Calls
              </th>
              <th scope="col">Mode mix</th>
              <th scope="col" className="num">
                Tokens in / out
              </th>
              <th scope="col" className="num">
                Total latency
              </th>
              <th scope="col">Last call</th>
            </tr>
          </thead>
          <tbody>
            {t.byClaim.map((c) => (
              <tr key={c.claimId}>
                <th scope="row" style={{ fontWeight: 500 }}>
                  <Link href={`/claims/${encodeURIComponent(c.claimId)}#ai-trace`} className="mono">
                    {c.claimId}
                  </Link>
                  <div className="small muted">{c.tasks.length} distinct tasks</div>
                </th>
                <td className="num">{c.calls}</td>
                <td>
                  <ModeMixCell mix={c.mix} />
                </td>
                <td className="num">
                  {formatCount(c.usage.inputTokens)} / {formatCount(c.usage.outputTokens)}
                </td>
                <td className="num">{formatMs(c.latency.totalMs)}</td>
                <td className="small">
                  <time dateTime={c.lastAt}>{formatDateTime(c.lastAt)}</time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/* ───────────────────────────── Fallbacks & latency ───────────────────────────── */

function FallbackCard({ t }: { t: LlmTelemetrySummary }) {
  const max = Math.max(0, ...t.fallbackReasons.map((r) => r.count));
  return (
    <Card id="fallbacks" title="Fallback reasons" subtitle="Why a call was served by the rules engine instead of Claude">
      <div className="stack-sm">
        <StackedBar segments={modeSegments({ llm: t.totals.llm, simulated: t.totals.simulated, offline: t.totals.offline, fallback: t.totals.fallbacks })} label="All LLM calls by mode" large />
        {t.fallbackReasons.length === 0 ? (
          <p className="small muted">Every call was served by Claude — no simulated calls recorded.</p>
        ) : (
          <ul className="ai-reason-list">
            {t.fallbackReasons.map((r) => (
              <li key={r.reason}>
                <div className="ai-reason-head">
                  <span className="row row-tight">
                    <Badge tone={r.isFallback ? (r.category === "refusal" ? "danger" : "warning") : "neutral"}>{FALLBACK_CATEGORY_LABELS[r.category]}</Badge>
                    <code className="mono">{r.reason}</code>
                  </span>
                  <span className="tabular small">
                    {r.count} call{r.count === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="bar-track" aria-hidden="true">
                  <div className={`bar-fill tone-${r.isFallback ? "warning" : "neutral"}`} style={{ width: `${Math.max(3, widthPct(r.count, max))}%` }} />
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="small muted">
          Offline reasons are configuration, not failures, and are excluded from the fallback rate. Fallback categories: refusals (incl. server-side refusal
          fallback exhausted), schema / parse failures, API errors, max_tokens truncation, model discovery failures.
        </p>
      </div>
    </Card>
  );
}

function LatencyCard({ t }: { t: LlmTelemetrySummary }) {
  return (
    <Card id="latency" title="Latency by task" subtitle="p50 and p95 of latencyMs per task, scaled to the slowest p95">
      <div className="stack-sm">
        <LatencyBars rows={t.byTask.map((k) => ({ key: k.key, label: k.key, latency: k.latency }))} />
        {t.totals.attempted === 0 && <p className="small muted">Offline: these are rules-engine timings. With an API key the same bars show Claude round-trips.</p>}
      </div>
    </Card>
  );
}

/* ───────────────────────────── AI quality ───────────────────────────── */

function QualityCard({ q }: { q: AiQualitySummary }) {
  const conf = (s: AiQualitySummary["confidence"]["intake"]) =>
    [s.byMode.llm.count > 0 && `Claude ${formatScore(s.byMode.llm.average)} (${s.byMode.llm.count})`, s.byMode.simulated.count > 0 && `rules ${formatScore(s.byMode.simulated.average)} (${s.byMode.simulated.count})`]
      .filter(Boolean)
      .join(" · ") || "no outputs yet";
  const dl = q.calibrationLog;
  return (
    <Card id="quality" title="AI quality" subtitle="How agent recommendations hold up: Calibration Log, Assayer grades, confidence, routing and fraud signals">
      <div className="stack">
        <div className="ai-mini-kpis" role="list" aria-label="AI quality metrics">
          <div role="listitem">
            <KpiTile label="Human–agent agreement" value={pct(dl.agreementRate)} hint={`${dl.agreed} of ${dl.entries} final human decisions`} tone="success" />
          </div>
          <div role="listitem">
            <KpiTile label="Human override rate" value={pct(dl.overrideRate)} hint="direction change or > 5% payout delta" tone={dl.overridden > 0 ? "warning" : undefined} />
          </div>
          <div role="listitem">
            <KpiTile label="Straight-through" value={pct(q.decided.straightThroughRate)} hint={`${q.decided.straightThrough} of ${q.decided.claims} decided claims`} tone="info" />
          </div>
          <div role="listitem">
            <KpiTile label="Avg grade" value={q.grades.averageScore === null ? "—" : Math.round(q.grades.averageScore)} hint={`${q.grades.graded} graded claims (headline grade)`} tone="accent" />
          </div>
          <div role="listitem">
            <KpiTile label="Verification confidence" value={formatScore(q.confidence.verification.average)} hint={conf(q.confidence.verification)} />
          </div>
          <div role="listitem">
            <KpiTile label="Intake confidence" value={formatScore(q.confidence.intake.average)} hint={conf(q.confidence.intake)} />
          </div>
        </div>

        <div className="grid-2">
          <div className="stack-sm">
            <h3 className="section-title">Grade distribution</h3>
            <GradeDistributionBar distribution={q.grades.distribution} />
            <p className="small muted">
              Narratives: {q.grades.narrativeModes.llm} by Claude, {q.grades.narrativeModes.simulated} by the rules engine. The rules compute every dimension score;
              Claude may only deduct a bounded number of points from decision quality and explainability.
            </p>
          </div>
          <div className="stack-sm">
            <h3 className="section-title">Routing mix (pre-decision grade)</h3>
            <StackedBar
              large
              label="Routing mix"
              segments={[
                { label: "Straight-through", value: q.routing.straightThrough, tone: "success" },
                { label: "Human review", value: q.routing.humanReview, tone: "warning" },
                { label: "Not yet routed", value: q.routing.notYetRouted, tone: "neutral" },
              ]}
            />
            <h3 className="section-title mt-sm">Verification recommendations</h3>
            <StackedBar
              label="Recommendation mix"
              segments={[
                { label: "Approve", value: q.recommendations.approve, tone: "success" },
                { label: "Investigate", value: q.recommendations.investigate, tone: "warning" },
                { label: "Deny", value: q.recommendations.deny, tone: "danger" },
              ]}
            />
          </div>
        </div>

        <div className="grid-2">
          <div className="stack-sm">
            <h3 className="section-title">Top fraud signals</h3>
            {q.fraudSignals.length === 0 ? (
              <p className="small muted">No fraud signals on verified claims.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <caption>
                    {q.claimsWithFraudSignals} of {q.recommendations.verified} verified claims carry at least one signal
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Signal</th>
                      <th scope="col" className="num">
                        Claims
                      </th>
                      <th scope="col" className="num">
                        Share
                      </th>
                      <th scope="col">Max severity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.fraudSignals.slice(0, 10).map((s) => (
                      <tr key={s.code}>
                        <th scope="row" className="mono" style={{ fontWeight: 500 }}>
                          {s.code}
                        </th>
                        <td className="num">{s.claims}</td>
                        <td className="num">{pct(s.share)}</td>
                        <td>
                          <SeverityBadge severity={s.maxSeverity} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div className="stack-sm">
            <h3 className="section-title">Human overrides by reason code</h3>
            {dl.overridesByReason.length === 0 ? (
              <p className="small muted">{dl.entries === 0 ? "No final human decisions recorded yet." : "Reviewers agreed with every agent recommendation."}</p>
            ) : (
              <ul className="ai-reason-list">
                {dl.overridesByReason.map((o) => (
                  <li key={o.reasonCode}>
                    <div className="ai-reason-head">
                      <code className="mono">{o.reasonCode}</code>
                      <span className="tabular small">{o.count}</span>
                    </div>
                    <div className="bar-track" aria-hidden="true">
                      <div className="bar-fill tone-warning" style={{ width: `${Math.max(3, widthPct(o.count, dl.overridden))}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="small muted">
              Each override is a Calibration Log entry; repeated reason codes merge into charter amendments on the <Link href="/charter">Process Charter</Link>{" "}
              page.
            </p>
          </div>
        </div>
      </div>
    </Card>
  );
}

/* ───────────────────────────── Page ───────────────────────────── */

export default async function AiOperationsPage() {
  const svc = getMeridian();
  const [events, claims, decisions, statuses, evalLoad] = await Promise.all([svc.listAudit(), svc.listClaims(), svc.listCalibrations(), svc.integrationStatus(), loadEvalReport()]);
  const pricing = readLlmPrices(process.env);
  const telemetry = summarizeLlmTelemetry(events, { prices: pricing.prices });
  const quality = summarizeAiQuality(claims, decisions);
  const runtime = statuses.find((s) => s.id === "anthropic");
  const agentNames: Record<string, string> = Object.fromEntries(svc.agents().map((a) => [a.id, a.name]));
  const empty = telemetry.totals.calls === 0;

  return (
    <div className="stack">
      <AiStyles />
      <PageHeader
        eyebrow="Platform"
        title="AI Operations"
        subtitle="Where the AI layer runs, how often it falls back, what it costs, and how its recommendations hold up against people — computed from the hash-chained audit ledger, the claim files and the Calibration Log."
        actions={
          <>
            <a className="btn btn-secondary" href="/api/ai/telemetry">
              JSON
            </a>
            <Link className="btn btn-ghost" href="/integrations">
              Integrations & Ops
            </Link>
          </>
        }
      />

      {empty && (
        <EmptyState title="No LLM calls recorded yet">
          <p>Every AI agent writes an llm.generate event to the audit ledger for each call. Load the demo book to populate this page.</p>
          <div className="row row-center">
            <ActionButton endpoint="/api/demo/seed" label="Load demo claims" pendingLabel="Running agents…" variant="primary" />
          </div>
        </EmptyState>
      )}

      <Kpis t={telemetry} pricing={pricing} runtime={runtime} />
      <ExecutionModeCard t={telemetry} runtime={runtime} />

      {!empty && (
        <>
          <AgentTable t={telemetry} agentNames={agentNames} />
          <div className="grid-2">
            <FallbackCard t={telemetry} />
            <LatencyCard t={telemetry} />
          </div>
        </>
      )}

      <QualityCard q={quality} />
      <EvalCard load={evalLoad} reportPath={EVAL_REPORT_RELATIVE} />

      {!empty && (
        <>
          <TaskTable t={telemetry} agentNames={agentNames} />
          <ClaimTable t={telemetry} />
          {telemetry.cost && (
            <Card title="Cost estimate method" subtitle={`Prices from ${LLM_PRICE_ENV.input}, ${LLM_PRICE_ENV.output}${telemetry.cost.prices.cacheReadUsdPerMTok !== undefined ? `, ${LLM_PRICE_ENV.cacheRead}` : ""}`}>
              <ul className="small muted">
                {telemetry.cost.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}

      <p className="small muted">
        Definitions: <strong>fallback</strong> = a call that attempted Claude but was served by the rules engine; <strong>offline</strong> = simulated by
        configuration. Percentiles are nearest-rank over recorded <code className="ai-code">latencyMs</code>. Agent attribution uses the task namespace (fnol.*,
        claim.verify, grade.*, letter.*), because shared helpers run inside other agents&apos; steps (e.g. the compliance close step requests the
        Assayer&apos;s final grade).
      </p>
    </div>
  );
}
