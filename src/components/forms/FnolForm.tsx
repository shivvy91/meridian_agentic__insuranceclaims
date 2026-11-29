"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { AttachmentKind, FnolSubmission } from "@/core/types";
import { callApi } from "@/lib/api-client";
import { centsToDollarsInput, dollarsToCents, isoToDateInput, issuesByField, localDateTimeToIso } from "@/lib/forms";

export interface FnolPreset {
  id: string;
  title: string;
  description: string;
  expectedPath: string;
  submission: FnolSubmission;
}

const CHANNELS: { value: FnolSubmission["channel"]; label: string }[] = [
  { value: "web", label: "Web portal" },
  { value: "email", label: "Email" },
  { value: "phone", label: "Phone" },
  { value: "agent", label: "Agent / broker" },
  { value: "api", label: "API" },
];

const ATTACHMENT_KINDS: { value: AttachmentKind; label: string }[] = [
  { value: "photo", label: "Photo" },
  { value: "estimate", label: "Estimate" },
  { value: "police_report", label: "Police report" },
  { value: "invoice", label: "Invoice / receipt" },
  { value: "proof_of_loss", label: "Proof of loss" },
  { value: "other", label: "Other" },
];

const MAX_NARRATIVE = 20_000;

interface AttachmentRow {
  key: number;
  name: string;
  kind: AttachmentKind;
  description: string;
}

interface FormState {
  scenario: string;
  channel: FnolSubmission["channel"];
  claimantName: string;
  claimantEmail: string;
  claimantPhone: string;
  policyNumber: string;
  lossDate: string;
  lossLocation: string;
  estimate: string;
  narrative: string;
  receivedAt: string;
  attachments: AttachmentRow[];
  autoAdvance: boolean;
}

let rowKey = 0;
const nextKey = () => ++rowKey;

const BLANK: FormState = {
  scenario: "",
  channel: "web",
  claimantName: "",
  claimantEmail: "",
  claimantPhone: "",
  policyNumber: "",
  lossDate: "",
  lossLocation: "",
  estimate: "",
  narrative: "",
  receivedAt: "",
  attachments: [],
  autoAdvance: true,
};

function fromPreset(preset: FnolPreset, autoAdvance: boolean): FormState {
  const s = preset.submission;
  return {
    scenario: preset.id,
    channel: s.channel,
    claimantName: s.claimantName ?? "",
    claimantEmail: s.claimantEmail ?? "",
    claimantPhone: s.claimantPhone ?? "",
    policyNumber: s.policyNumber ?? "",
    lossDate: isoToDateInput(s.lossDate),
    lossLocation: s.lossLocation ?? "",
    estimate: centsToDollarsInput(s.estimatedLossCents),
    narrative: s.narrative,
    // Left blank so the notification instant (MDL-902 §6A clock start) is the moment of submission.
    receivedAt: "",
    attachments: (s.attachments ?? []).map((a) => ({ key: nextKey(), name: a.name, kind: a.kind, description: a.description ?? "" })),
    autoAdvance,
  };
}

function buildBody(form: FormState): { body?: Record<string, unknown>; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (form.narrative.trim() === "") errors.narrative = "Describe what happened.";
  const cents = dollarsToCents(form.estimate);
  if (cents === null) errors.estimatedLossCents = "Enter a dollar amount like 3180 or 3,180.00.";
  if (form.attachments.some((a) => a.name.trim() === "")) errors.attachments = "Every attachment needs a file name (or remove the row).";
  if (form.receivedAt && !localDateTimeToIso(form.receivedAt)) errors.receivedAt = "Enter a valid date and time.";
  if (Object.keys(errors).length > 0) return { errors };

  const opt = (v: string) => (v.trim() === "" ? undefined : v.trim());
  return {
    errors,
    body: {
      channel: form.channel,
      receivedAt: localDateTimeToIso(form.receivedAt),
      narrative: form.narrative.trim(),
      claimantName: opt(form.claimantName),
      claimantEmail: opt(form.claimantEmail),
      claimantPhone: opt(form.claimantPhone),
      policyNumber: opt(form.policyNumber),
      lossDate: opt(form.lossDate),
      lossLocation: opt(form.lossLocation),
      estimatedLossCents: cents ?? undefined,
      attachments: form.attachments.map((a) => ({ name: a.name.trim(), kind: a.kind, description: opt(a.description) })),
      scenario: opt(form.scenario),
    },
  };
}

function Field({
  id,
  label,
  optional,
  help,
  error,
  children,
  className,
}: {
  id: string;
  label: string;
  optional?: boolean;
  help?: ReactNode;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`field ${className ?? ""}`}>
      <label className="label" htmlFor={id}>
        {label} {optional && <span className="optional">(optional)</span>}
      </label>
      {children}
      {help && !error && (
        <p className="help" id={`${id}-help`}>
          {help}
        </p>
      )}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

export function FnolForm({ presets, policies }: { presets: FnolPreset[]; policies: { number: string; holder: string }[] }) {
  const router = useRouter();
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [form, setForm] = useState<FormState>(BLANK);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ tone: "ok" | "error" | "info"; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const preset = presets.find((p) => p.id === form.scenario);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));
  const described = (name: string, hasHelp = false) => (errors[name] ? `${id(name)}-error` : hasHelp ? `${id(name)}-help` : undefined);

  function choosePreset(scenarioId: string) {
    const next = presets.find((p) => p.id === scenarioId);
    setForm(next ? fromPreset(next, form.autoAdvance) : { ...BLANK, autoAdvance: form.autoAdvance });
    setErrors({});
    setStatus(null);
  }

  function updateAttachment(key: number, patch: Partial<AttachmentRow>) {
    setForm((f) => ({ ...f, attachments: f.attachments.map((a) => (a.key === key ? { ...a, ...patch } : a)) }));
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    const { body, errors: clientErrors } = buildBody(form);
    setErrors(clientErrors);
    if (!body) {
      setStatus({ tone: "error", message: "Please fix the highlighted fields." });
      return;
    }
    setSubmitting(true);
    setStatus({ tone: "info", message: form.autoAdvance ? "Submitting — the agents are working the claim…" : "Submitting…" });
    const res = await callApi<{ claim?: { id: string } }>(`/api/claims${form.autoAdvance ? "" : "?autoAdvance=false"}`, { body });
    const claimId = res.data?.claim?.id;
    if (res.ok && claimId) {
      setStatus({ tone: "ok", message: `${res.message} Opening the claim file…` });
      router.push(`/claims/${encodeURIComponent(claimId)}`);
      return;
    }
    setSubmitting(false);
    const serverIssues = res.data && typeof res.data === "object" && "issues" in res.data ? (res.data as { issues: unknown }).issues : undefined;
    setErrors(issuesByField(serverIssues));
    setStatus({ tone: "error", message: res.message });
  }

  return (
    <form className="stack" onSubmit={onSubmit} noValidate aria-describedby={id("status")}>
      <section className="card" aria-labelledby={id("scenario-title")}>
        <header className="card-header">
          <div className="card-heading">
            <h2 className="card-title" id={id("scenario-title")}>
              Start from a demo scenario
            </h2>
            <p className="card-subtitle">Prefills the form with a synthetic FNOL that exercises a specific path through the Process Charter.</p>
          </div>
        </header>
        <div className="card-body stack-sm">
          <div className="field">
            <label className="label" htmlFor={id("scenario")}>
              Scenario
            </label>
            <select id={id("scenario")} className="select" value={form.scenario} onChange={(e) => choosePreset(e.target.value)}>
              <option value="">Blank form</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
          {preset && (
            <p className="help">
              {preset.description} <span className="badge badge-accent">Expected path: {preset.expectedPath.replace(/_/g, " ")}</span>
            </p>
          )}
        </div>
      </section>

      <section className="card" aria-labelledby={id("claimant-title")}>
        <header className="card-header">
          <h2 className="card-title" id={id("claimant-title")}>
            Claimant &amp; policy
          </h2>
        </header>
        <div className="card-body form-grid">
          <Field id={id("claimantName")} label="Claimant name" optional>
            <input id={id("claimantName")} className="input" autoComplete="name" value={form.claimantName} onChange={(e) => set("claimantName", e.target.value)} />
          </Field>
          <Field id={id("claimantEmail")} label="Email" optional error={errors.claimantEmail} help="Letters (acknowledgment, decisions) go here; with no email the agent records a dated claim-file notation.">
            <input
              id={id("claimantEmail")}
              type="email"
              className="input"
              autoComplete="email"
              value={form.claimantEmail}
              onChange={(e) => set("claimantEmail", e.target.value)}
              aria-invalid={errors.claimantEmail ? true : undefined}
              aria-describedby={described("claimantEmail", true)}
            />
          </Field>
          <Field id={id("claimantPhone")} label="Phone" optional error={errors.claimantPhone}>
            <input
              id={id("claimantPhone")}
              type="tel"
              className="input"
              autoComplete="tel"
              value={form.claimantPhone}
              onChange={(e) => set("claimantPhone", e.target.value)}
              aria-invalid={errors.claimantPhone ? true : undefined}
              aria-describedby={described("claimantPhone")}
            />
          </Field>
          <Field id={id("policyNumber")} label="Policy number" optional error={errors.policyNumber} help="If unknown, intake resolves the policy from the claimant's email or name.">
            <input
              id={id("policyNumber")}
              className="input mono"
              list={id("policies")}
              value={form.policyNumber}
              onChange={(e) => set("policyNumber", e.target.value)}
              aria-invalid={errors.policyNumber ? true : undefined}
              aria-describedby={described("policyNumber", true)}
            />
            <datalist id={id("policies")}>
              {policies.map((p) => (
                <option key={p.number} value={p.number}>
                  {p.holder}
                </option>
              ))}
            </datalist>
          </Field>
        </div>
      </section>

      <section className="card" aria-labelledby={id("loss-title")}>
        <header className="card-header">
          <h2 className="card-title" id={id("loss-title")}>
            Loss details
          </h2>
        </header>
        <div className="card-body form-grid">
          <Field id={id("lossDate")} label="Date of loss" optional error={errors.lossDate}>
            <input
              id={id("lossDate")}
              type="date"
              className="input"
              value={form.lossDate}
              onChange={(e) => set("lossDate", e.target.value)}
              aria-invalid={errors.lossDate ? true : undefined}
              aria-describedby={described("lossDate")}
            />
          </Field>
          <Field id={id("estimate")} label="Estimated loss (USD)" optional error={errors.estimatedLossCents} help="Claimant's or contractor's estimate; verification computes the payable amount.">
            <input
              id={id("estimate")}
              inputMode="decimal"
              className="input tabular"
              placeholder="0.00"
              value={form.estimate}
              onChange={(e) => set("estimate", e.target.value)}
              aria-invalid={errors.estimatedLossCents ? true : undefined}
              aria-describedby={errors.estimatedLossCents ? `${id("estimate")}-error` : `${id("estimate")}-help`}
            />
          </Field>
          <Field id={id("lossLocation")} label="Location of loss" optional className="span-2" error={errors.lossLocation}>
            <input id={id("lossLocation")} className="input" value={form.lossLocation} onChange={(e) => set("lossLocation", e.target.value)} />
          </Field>
          <Field
            id={id("narrative")}
            label="What happened?"
            className="span-2"
            error={errors.narrative}
            help={`${form.narrative.length.toLocaleString("en-US")} / ${MAX_NARRATIVE.toLocaleString("en-US")} characters. The intake agent extracts loss type, damaged items, amounts, police report numbers, and injuries from this text.`}
          >
            <textarea
              id={id("narrative")}
              className="textarea"
              required
              maxLength={MAX_NARRATIVE}
              rows={6}
              value={form.narrative}
              onChange={(e) => set("narrative", e.target.value)}
              aria-invalid={errors.narrative ? true : undefined}
              aria-describedby={described("narrative", true)}
            />
          </Field>
        </div>
      </section>

      <section className="card" aria-labelledby={id("attachments-title")}>
        <header className="card-header">
          <div className="card-heading">
            <h2 className="card-title" id={id("attachments-title")}>
              Attachments
            </h2>
            <p className="card-subtitle">Metadata only in the POC. A signed proof of loss — or an estimate plus photos — starts the MDL-902 §7A 21-day decision clock.</p>
          </div>
          <div className="card-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setForm((f) => ({ ...f, attachments: [...f.attachments, { key: nextKey(), name: "", kind: "photo", description: "" }] }))}
            >
              Add attachment
            </button>
          </div>
        </header>
        <div className="card-body stack-sm">
          {form.attachments.length === 0 && <p className="small muted">No attachments. Intake will flag missing documents.</p>}
          {form.attachments.map((a, i) => (
            <fieldset key={a.key} className="attachment-row">
              <legend className="sr-only">Attachment {i + 1}</legend>
              <div className="field">
                <label className="label small" htmlFor={id(`att-name-${a.key}`)}>
                  File name
                </label>
                <input id={id(`att-name-${a.key}`)} className="input" value={a.name} onChange={(e) => updateAttachment(a.key, { name: e.target.value })} />
              </div>
              <div className="field">
                <label className="label small" htmlFor={id(`att-kind-${a.key}`)}>
                  Kind
                </label>
                <select id={id(`att-kind-${a.key}`)} className="select" value={a.kind} onChange={(e) => updateAttachment(a.key, { kind: e.target.value as AttachmentKind })}>
                  {ATTACHMENT_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="label small" htmlFor={id(`att-desc-${a.key}`)}>
                  Description <span className="optional">(optional)</span>
                </label>
                <input id={id(`att-desc-${a.key}`)} className="input" value={a.description} onChange={(e) => updateAttachment(a.key, { description: e.target.value })} />
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm attachment-remove"
                onClick={() => setForm((f) => ({ ...f, attachments: f.attachments.filter((x) => x.key !== a.key) }))}
                aria-label={`Remove attachment ${i + 1}${a.name ? ` (${a.name})` : ""}`}
              >
                Remove
              </button>
            </fieldset>
          ))}
          {errors.attachments && <p className="field-error">{errors.attachments}</p>}
        </div>
      </section>

      <section className="card" aria-labelledby={id("submit-title")}>
        <header className="card-header">
          <h2 className="card-title" id={id("submit-title")}>
            Intake channel &amp; processing
          </h2>
        </header>
        <div className="card-body stack">
          <div className="form-grid">
            <Field id={id("channel")} label="Channel">
              <select id={id("channel")} className="select" value={form.channel} onChange={(e) => set("channel", e.target.value as FnolSubmission["channel"])}>
                {CHANNELS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field id={id("receivedAt")} label="Notice received at" optional error={errors.receivedAt} help="Notification of claim — starts the §6A 15-day acknowledgment clock. Blank = now.">
              <input
                id={id("receivedAt")}
                type="datetime-local"
                className="input"
                value={form.receivedAt}
                onChange={(e) => set("receivedAt", e.target.value)}
                aria-invalid={errors.receivedAt ? true : undefined}
                aria-describedby={described("receivedAt", true)}
              />
            </Field>
          </div>
          <label className="checkbox-row">
            <input type="checkbox" checked={form.autoAdvance} onChange={(e) => set("autoAdvance", e.target.checked)} />
            <span>
              Run the workflow immediately
              <span className="help">
                Agents work the claim until it reaches the human review gate or closes. Uncheck to only create the claim file.
              </span>
            </span>
          </label>
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={submitting} aria-busy={submitting}>
              {submitting && <span className="spinner" aria-hidden="true" />}
              {submitting ? "Submitting…" : "Submit FNOL"}
            </button>
            <button type="button" className="btn btn-ghost" disabled={submitting} onClick={() => choosePreset("")}>
              Clear form
            </button>
            <p id={id("status")} className={`form-status ${status?.tone === "ok" ? "is-ok" : status?.tone === "error" ? "is-error" : ""}`} role="status" aria-live="polite">
              {status?.message ?? ""}
            </p>
          </div>
        </div>
      </section>
    </form>
  );
}
