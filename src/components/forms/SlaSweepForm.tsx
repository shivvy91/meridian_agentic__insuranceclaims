"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import type { SlaSweepResult } from "@/core/types";
import { callApi } from "@/lib/api-client";
import { formatDate, formatDateTime } from "@/lib/format";

const DAY_MS = 86_400_000;
// Day counts follow each claim's regulatory profile (calendar days in the model; some states count business
// days), so the hints name the model windows and the breach labels carry no day count.
const PRESETS: { days: number; label: string; hint: string }[] = [
  { days: 0, label: "Today", hint: "Sweep as of now" },
  { days: 16, label: "+16 days", hint: "Past the §6A 15-day acknowledgment window (model profile)" },
  { days: 19, label: "+19 days", hint: "Sends §7B more-time notices for decisions due within 3 days" },
  { days: 22, label: "+22 days", hint: "Past the §7A 21-day decision window (model profile)" },
  { days: 44, label: "+44 days", hint: "Sends §7B status letters due within 3 days (45 days from notification)" },
];

const CLOCK_LABELS: Record<SlaSweepResult["breaches"][number]["clock"], string> = {
  ack_15d: "§6A acknowledgment",
  decision_21d: "§7A decision",
  status_45d: "§7B status letter",
};

/**
 * Runs the MDL-902 timeliness sweep, optionally "as of" a future date (time travel), and summarizes
 * what it did: claims examined, §7B status letters sent, and breaches outstanding.
 */
export function SlaSweepForm() {
  const router = useRouter();
  const uid = useId();
  const [asOf, setAsOf] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [result, setResult] = useState<SlaSweepResult | null>(null);

  function preset(days: number) {
    setAsOf(days === 0 ? "" : new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10));
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const res = await callApi<{ result?: SlaSweepResult }>("/api/sla-sweep", { body: asOf ? { asOf } : {} });
    setBusy(false);
    setMessage({ ok: res.ok, text: res.message });
    setResult(res.ok && res.data?.result ? res.data.result : null);
    if (res.ok) router.refresh();
  }

  return (
    <div className="stack">
      <form className="stack-sm" onSubmit={onSubmit}>
        <div className="field">
          <label className="label" htmlFor={`${uid}-asof`}>
            As of <span className="optional">(optional)</span>
          </label>
          <div className="row">
            <input id={`${uid}-asof`} type="date" className="input input-search" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-describedby={`${uid}-help`} />
            <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={busy}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {busy ? "Sweeping…" : "Run SLA sweep"}
            </button>
          </div>
          <p className="help" id={`${uid}-help`}>
            Blank sweeps as of now. A future date time-travels the demo: clocks are evaluated and status letters are dated as of that day (00:00 UTC).
          </p>
        </div>
        <div className="row row-tight" role="group" aria-label="Quick dates">
          {PRESETS.map((p) => (
            <button key={p.days} type="button" className="pill" title={p.hint} onClick={() => preset(p.days)}>
              {p.label}
            </button>
          ))}
        </div>
        <p className={`form-status ${message ? (message.ok ? "is-ok" : "is-error") : ""}`} role="status" aria-live="polite">
          {message?.text ?? ""}
        </p>
      </form>

      {result && (
        <div className="stack-sm">
          <p className="small muted">
            Swept as of {formatDateTime(result.asOf)} · {result.examined} open claim{result.examined === 1 ? "" : "s"} examined
          </p>
          <div className="grid-2">
            <div>
              <h3 className="section-title">Status letters sent (§7B)</h3>
              {result.statusLettersSent.length === 0 ? (
                <p className="small muted">None due.</p>
              ) : (
                <ul className="small">
                  {result.statusLettersSent.map((s) => (
                    <li key={s.communicationId}>
                      <Link href={`/claims/${encodeURIComponent(s.claimId)}`} className="mono">
                        {s.claimId}
                      </Link>{" "}
                      <span className="muted mono">{s.communicationId}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3 className="section-title">Breaches outstanding</h3>
              {result.breaches.length === 0 ? (
                <p className="small muted">No breached clocks.</p>
              ) : (
                <ul className="small">
                  {result.breaches.map((b) => (
                    <li key={`${b.claimId}:${b.clock}:${b.dueAt}`}>
                      <Link href={`/claims/${encodeURIComponent(b.claimId)}`} className="mono">
                        {b.claimId}
                      </Link>{" "}
                      — {CLOCK_LABELS[b.clock]}, due {formatDate(b.dueAt)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
