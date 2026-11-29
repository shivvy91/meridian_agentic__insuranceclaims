/**
 * Shared, server-safe UI primitives (no hooks, no client state). Styling lives in src/app/globals.css.
 * Consumed by every page — keep the prop signatures stable.
 */
import type { ReactNode } from "react";
import type { ClaimStatus, ExecutionMode, LetterGrade } from "@/core/types";
import { STATUS_LABELS } from "@/lib/claims-view";
import { formatCents, titleCase } from "@/lib/format";

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "accent";

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

/* ───────────────────────────── Badges ───────────────────────────── */

/** Status pill. Umber sets pills in uppercase; pass `keepCase` for versions and identifiers. */
export function Badge({ tone = "neutral", children, title, keepCase }: { tone?: BadgeTone; children: ReactNode; title?: string; keepCase?: boolean }) {
  return (
    <span className={`badge badge-${tone}${keepCase ? " badge-keepcase" : ""}`} title={title}>
      {children}
    </span>
  );
}

const MODE_META: Record<ExecutionMode, { label: string; tone: BadgeTone; title: string }> = {
  llm: { label: "LLM", tone: "accent", title: "Reasoned by Claude" },
  simulated: { label: "Simulated", tone: "neutral", title: "Deterministic rules engine stood in for the LLM" },
  mock: { label: "Mock", tone: "neutral", title: "Integration ran against the in-process sandbox" },
  live: { label: "Live", tone: "success", title: "Called the real external API" },
  human: { label: "Human", tone: "info", title: "Performed by a person" },
  system: { label: "System", tone: "neutral", title: "Orchestration bookkeeping" },
};

export function ModeBadge({ mode }: { mode?: ExecutionMode }) {
  if (!mode) return <Badge title="Execution mode not recorded">—</Badge>;
  const meta = MODE_META[mode];
  return (
    <Badge tone={meta.tone} title={meta.title}>
      <span className={`mode-dot mode-dot-${mode}`} aria-hidden="true" />
      {meta.label}
    </Badge>
  );
}

const STATUS_TONE: Record<ClaimStatus, BadgeTone> = {
  received: "neutral",
  in_progress: "info",
  awaiting_human: "warning",
  info_requested: "warning",
  approved: "success",
  denied: "danger",
  paid: "success",
  closed: "accent",
  failed: "danger",
};

export function statusTone(status: ClaimStatus): BadgeTone {
  return STATUS_TONE[status] ?? "neutral";
}

export function statusLabel(status: ClaimStatus): string {
  return STATUS_LABELS[status] ?? titleCase(status);
}

export function StatusBadge({ status }: { status: ClaimStatus }) {
  return <Badge tone={STATUS_TONE[status] ?? "neutral"}>{statusLabel(status)}</Badge>;
}

const GRADE_TONE: Record<LetterGrade, BadgeTone> = { A: "success", B: "success", C: "warning", D: "warning", F: "danger" };

export function GradeBadge({ letter, score }: { letter?: LetterGrade; score?: number }) {
  if (!letter) return <Badge title="Not graded yet">—</Badge>;
  const rounded = score === undefined ? undefined : Math.round(score);
  return (
    <Badge tone={GRADE_TONE[letter]} title={rounded === undefined ? `Grade ${letter}` : `Grade ${letter} — ${rounded}/100`}>
      <strong className="grade-letter">{letter}</strong>
      {rounded !== undefined && <span className="tabular">{rounded}</span>}
    </Badge>
  );
}

type Severity = "info" | "warning" | "critical" | "low" | "medium" | "high";
const SEVERITY_TONE: Record<Severity, BadgeTone> = { info: "info", low: "info", warning: "warning", medium: "warning", critical: "danger", high: "danger" };

export function SeverityBadge({ severity }: { severity: Severity }) {
  return <Badge tone={SEVERITY_TONE[severity] ?? "neutral"}>{titleCase(severity)}</Badge>;
}

/* ───────────────────────────── Text & values ───────────────────────────── */

export function Money({ cents }: { cents?: number | null }) {
  return <span className="money tabular">{formatCents(cents)}</span>;
}

export function Mono({ children }: { children: ReactNode }) {
  return <code className="mono">{children}</code>;
}

/* ───────────────────────────── Layout ───────────────────────────── */

export function Card({
  title,
  subtitle,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  const hasHeader = title !== undefined || subtitle !== undefined || actions !== undefined;
  const headingId = id && title !== undefined ? `${id}-title` : undefined;
  return (
    <section className={cx("card", className)} id={id} aria-labelledby={headingId}>
      {hasHeader && (
        <header className="card-header">
          <div className="card-heading">
            {title !== undefined && (
              <h2 className="card-title" id={headingId}>
                {title}
              </h2>
            )}
            {subtitle !== undefined && <p className="card-subtitle">{subtitle}</p>}
          </div>
          {actions !== undefined && <div className="card-actions">{actions}</div>}
        </header>
      )}
      <div className="card-body">{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions, eyebrow }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; eyebrow?: string }) {
  return (
    <header className="page-header">
      <div className="page-heading">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 className="page-title">{title}</h1>
        {subtitle !== undefined && <p className="page-subtitle">{subtitle}</p>}
      </div>
      {actions !== undefined && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function KpiTile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: BadgeTone }) {
  return (
    <div className={cx("kpi", tone && `kpi-${tone}`)}>
      <p className="kpi-label">{label}</p>
      <p className="kpi-value tabular">{value}</p>
      {hint !== undefined && <p className="kpi-hint">{hint}</p>}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <svg className="empty-state-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M4 7.5 12 12l8-4.5M12 12v9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
      <p className="empty-state-title">{title}</p>
      {children !== undefined && <div className="empty-state-body">{children}</div>}
    </div>
  );
}

function safeStringify(data: unknown): string {
  try {
    const out = JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
    return out ?? String(data);
  } catch {
    return "[unserializable value]";
  }
}

export function JsonDetails({ summary, data }: { summary: string; data: unknown }) {
  return (
    <details className="json-details">
      <summary>{summary}</summary>
      <pre className="json-pre">{safeStringify(data)}</pre>
    </details>
  );
}

export function DefinitionList({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="dl">
      {items.map((item) => (
        <div className="dl-row" key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
