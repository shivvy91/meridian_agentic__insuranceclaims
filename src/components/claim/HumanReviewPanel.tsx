"use client";

/**
 * Human-in-the-loop decision form (MDL-902-aware): approve, adjust the payable amount, deny citing the
 * specific provision (§7A), or request information (§6D). Validates inline, posts to
 * /api/claims/[id]/review, announces the outcome in an aria-live region, then refreshes the claim file.
 */
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState, useTransition } from "react";
import type { ClaimStatus, HumanDecision, VerificationResult } from "@/core/types";
import { callApi } from "@/lib/api-client";
import { formatCents } from "@/lib/format";
import {
  DECISION_OPTIONS,
  REASON_CODES,
  THIRD_PARTY_PAYMENT_REFUSAL,
  type ReasonCode,
  type ReviewField,
  type ReviewFormState,
  centsToDollarInput,
  decisionUnavailableReason,
  suggestedReasonCode,
  validateReviewForm,
} from "./review-form";

export interface HumanReviewPanelProps {
  claimId: string;
  status: ClaimStatus;
  recommendation?: VerificationResult["recommendation"];
  recommendedPayoutCents?: number;
  coverage?: { name: string; limitCents: number };
  /** Quick-pick provisions for a denial (verification.exclusionsTriggered). */
  exclusions: { provision: string; reason: string }[];
  /** Prefilled request-for-information checklist (intake.missingInformation). */
  missingInformation: string[];
  /** The claimant is a third party: approve and adjust are not available (the gate refuses them). */
  thirdPartyClaimant?: boolean;
}

const REVIEWER_STORAGE_KEY = "meridian.reviewer";

const SUBMIT_LABEL: Record<HumanDecision, string> = {
  approve: "Approve claim",
  adjust: "Approve adjusted amount",
  deny: "Deny claim",
  request_info: "Send information request",
};

export function HumanReviewPanel(props: HumanReviewPanelProps) {
  const { claimId, status, recommendation, recommendedPayoutCents, coverage, exclusions, missingInformation, thirdPartyClaimant = false } = props;
  const formContext = { coverageLimitCents: coverage?.limitCents, thirdPartyClaimant };
  const router = useRouter();
  const uid = useId();
  const fieldId = (name: string) => `${uid}-${name}`;
  const summaryRef = useRef<HTMLDivElement>(null);

  const [form, setForm] = useState<ReviewFormState>(() => ({
    reviewer: "",
    decision: "",
    amount: centsToDollarInput(recommendedPayoutCents),
    provision: "",
    checklist: missingInformation.map((text) => ({ text, checked: true })),
    customItems: "",
    notes: "",
    reasonCode: "",
  }));
  const [reasonTouched, setReasonTouched] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<ReviewField, string>>>({});
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const pending = busy || refreshing;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(REVIEWER_STORAGE_KEY);
      if (saved) setForm((f) => (f.reviewer ? f : { ...f, reviewer: saved }));
    } catch {
      /* storage unavailable (private mode / blocked): the field simply starts empty */
    }
  }, []);

  const update = <K extends keyof ReviewFormState>(key: K, value: ReviewFormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  function chooseDecision(decision: HumanDecision) {
    setForm((f) => ({ ...f, decision, reasonCode: reasonTouched ? f.reasonCode : suggestedReasonCode(decision, recommendation) }));
    setErrors((e) => ({ ...e, decision: undefined }));
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const validation = validateReviewForm(form, formContext);
    setErrors(validation.errors);
    if (!validation.input) {
      setResult(null);
      requestAnimationFrame(() => summaryRef.current?.focus());
      return;
    }
    setBusy(true);
    setResult(null);
    const res = await callApi(`/api/claims/${encodeURIComponent(claimId)}/review`, { method: "POST", body: validation.input });
    setBusy(false);
    if (!res.ok) {
      setResult({ ok: false, message: res.message });
      return;
    }
    try {
      window.localStorage.setItem(REVIEWER_STORAGE_KEY, validation.input.reviewer);
    } catch {
      /* non-essential convenience */
    }
    // The API answers { claim, message }; callApi surfaces `message` (e.g. "Approved $16,200.00. Claim … is now paid.").
    setResult({ ok: true, message: res.message === "Done." ? "Decision recorded." : res.message });
    startTransition(() => router.refresh());
  }

  const errorEntries = (Object.entries(errors) as [ReviewField, string | undefined][]).filter((e): e is [ReviewField, string] => Boolean(e[1]));
  const describedBy = (name: ReviewField, help?: string) => [help, errors[name] ? fieldId(`${name}-error`) : undefined].filter(Boolean).join(" ") || undefined;
  const fieldError = (name: ReviewField) =>
    errors[name] ? (
      <p className="field-error" id={fieldId(`${name}-error`)}>
        {errors[name]}
      </p>
    ) : null;

  return (
    <form className="rv-form" onSubmit={onSubmit} noValidate aria-describedby={fieldId("intro")}>
      <p className="small muted" id={fieldId("intro")}>
        {status === "info_requested"
          ? "Information was requested from the claimant. Record a final decision once it arrives, or request more."
          : "The Assayer routed this claim to a person. Your decision is compared with the agent recommendation in the Calibration Log."}{" "}
        Agent recommendation: <strong>{recommendation ?? "none"}</strong>
        {thirdPartyClaimant ? (
          <> · no first-party payable amount (third-party claimant)</>
        ) : (
          recommendedPayoutCents !== undefined && (
            <>
              {" "}
              · payout <strong>{formatCents(recommendedPayoutCents)}</strong>
            </>
          )
        )}
        {coverage && (
          <>
            {" "}
            · {coverage.name} limit {formatCents(coverage.limitCents)}
          </>
        )}
        .
      </p>

      {thirdPartyClaimant && (
        <div className="callout callout-warning" role="note">
          <p className="callout-title">Approve and adjust are not available for this claim</p>
          <p className="small">{THIRD_PARTY_PAYMENT_REFUSAL}</p>
        </div>
      )}

      {errorEntries.length > 0 && (
        <div className="callout callout-danger" ref={summaryRef} tabIndex={-1} role="alert">
          <p className="callout-title">Please fix {errorEntries.length === 1 ? "this issue" : `these ${errorEntries.length} issues`}:</p>
          <ul className="rv-errors">
            {errorEntries.map(([field, message]) => (
              <li key={field}>
                <a href={`#${fieldId(field === "decision" ? (thirdPartyClaimant ? "decision-deny" : "decision-approve") : field)}`}>{message}</a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="form-grid">
        <div className="field">
          <label className="label" htmlFor={fieldId("reviewer")}>
            Reviewer handle
          </label>
          <input
            id={fieldId("reviewer")}
            className="input"
            value={form.reviewer}
            onChange={(e) => update("reviewer", e.target.value)}
            placeholder="e.g. adjuster.lee"
            autoComplete="username"
            maxLength={120}
            aria-invalid={errors.reviewer ? true : undefined}
            aria-describedby={describedBy("reviewer", fieldId("reviewer-help"))}
            required
          />
          <p className="help" id={fieldId("reviewer-help")}>
            Recorded as the deciding actor in the audit ledger.
          </p>
          {fieldError("reviewer")}
        </div>
        <div className="field">
          <label className="label" htmlFor={fieldId("reason")}>
            Reason code <span className="optional">(optional)</span>
          </label>
          <select
            id={fieldId("reason")}
            className="select"
            value={form.reasonCode}
            onChange={(e) => {
              setReasonTouched(true);
              update("reasonCode", e.target.value as ReasonCode | "");
            }}
            aria-describedby={fieldId("reason-help")}
          >
            <option value="">— None —</option>
            {REASON_CODES.map((r) => (
              <option key={r.code} value={r.code}>
                {r.code} — {r.label}
              </option>
            ))}
          </select>
          <p className="help" id={fieldId("reason-help")}>
            Disagreements with the agent are grouped by reason code into Process Charter change proposals.
          </p>
        </div>
      </div>

      <fieldset className="field" aria-describedby={describedBy("decision")}>
        <legend className="label">Decision</legend>
        <div className="rv-options">
          {DECISION_OPTIONS.map((opt) => {
            const unavailable = decisionUnavailableReason(opt.value, formContext) !== undefined;
            return (
              <label key={opt.value} className="rv-option" htmlFor={fieldId(`decision-${opt.value}`)}>
                <input
                  type="radio"
                  id={fieldId(`decision-${opt.value}`)}
                  name={fieldId("decision")}
                  value={opt.value}
                  checked={form.decision === opt.value}
                  onChange={() => chooseDecision(opt.value)}
                  disabled={unavailable}
                  aria-invalid={errors.decision ? true : undefined}
                />
                <span>
                  <span className="rv-option-title">{opt.label}</span>
                  <span className="fact-sub">{unavailable ? "Not available: the claimant is a third party (see above)." : opt.help}</span>
                </span>
              </label>
            );
          })}
        </div>
        {fieldError("decision")}
      </fieldset>

      {form.decision === "adjust" && (
        <div className="field">
          <label className="label" htmlFor={fieldId("amount")}>
            Approved payout (USD)
          </label>
          <input
            id={fieldId("amount")}
            className="input"
            inputMode="decimal"
            value={form.amount}
            onChange={(e) => update("amount", e.target.value)}
            placeholder="16200.00"
            aria-invalid={errors.amount ? true : undefined}
            aria-describedby={describedBy("amount", fieldId("amount-help"))}
          />
          <p className="help" id={fieldId("amount-help")}>
            Dollars and cents; stored as integer cents.{coverage ? ` Must not exceed the ${coverage.name} limit of ${formatCents(coverage.limitCents)}.` : ""}
          </p>
          {fieldError("amount")}
        </div>
      )}

      {form.decision === "deny" && (
        <div className="field">
          <label className="label" htmlFor={fieldId("provision")}>
            Policy provision relied on
          </label>
          {exclusions.length > 0 ? (
            <div className="rv-picks" aria-label="Provisions triggered during verification">
              {exclusions.map((ex) => (
                <div key={ex.provision} className="rv-pick">
                  <span className="rv-pick-text">
                    <strong>{ex.provision}</strong>
                    <span className="fact-sub">{ex.reason}</span>
                  </span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => update("provision", ex.provision)} aria-label={`Cite ${ex.provision}`}>
                    Cite
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="help">Verification did not trigger an exclusion — cite the condition, exclusion or policy-period provision you rely on.</p>
          )}
          <textarea
            id={fieldId("provision")}
            className="textarea"
            rows={3}
            style={{ minHeight: 72 }}
            value={form.provision}
            onChange={(e) => update("provision", e.target.value)}
            placeholder="e.g. HO-3 Section I — Conditions: Duties After Loss"
            aria-invalid={errors.provision ? true : undefined}
            aria-describedby={describedBy("provision", fieldId("provision-help"))}
          />
          <p className="help" id={fieldId("provision-help")}>
            Quoted verbatim in the written denial letter (MDL-902 §7A).
          </p>
          {fieldError("provision")}
        </div>
      )}

      {form.decision === "request_info" && (
        <fieldset className="field" aria-describedby={describedBy("infoRequested", fieldId("info-help"))}>
          <legend className="label">Information to request</legend>
          {form.checklist.length > 0 ? (
            <div className="stack-sm">
              {form.checklist.map((item, i) => (
                <label key={item.text} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={item.checked}
                    onChange={(e) => update("checklist", form.checklist.map((c, j) => (j === i ? { ...c, checked: e.target.checked } : c)))}
                  />
                  <span>{item.text}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="help">Intake flagged no missing information — add the items you need below.</p>
          )}
          <label className="label" htmlFor={fieldId("infoRequested")}>
            Additional items <span className="optional">(one per line)</span>
          </label>
          <textarea
            id={fieldId("infoRequested")}
            className="textarea"
            rows={3}
            style={{ minHeight: 72 }}
            value={form.customItems}
            onChange={(e) => update("customItems", e.target.value)}
            placeholder={"Signed proof of loss form (enclosed)\nProof of ownership for the laptop"}
            aria-invalid={errors.infoRequested ? true : undefined}
          />
          <p className="help" id={fieldId("info-help")}>
            Sent to the claimant as an itemized information request (MDL-902 §6D); the claim stays open.
          </p>
          {fieldError("infoRequested")}
        </fieldset>
      )}

      <div className="field">
        <label className="label" htmlFor={fieldId("notes")}>
          Notes <span className="optional">(optional)</span>
        </label>
        <textarea
          id={fieldId("notes")}
          className="textarea"
          rows={3}
          style={{ minHeight: 80 }}
          value={form.notes}
          onChange={(e) => update("notes", e.target.value)}
          placeholder="Basis for the decision (kept in the claim file)."
          aria-invalid={errors.notes ? true : undefined}
          aria-describedby={describedBy("notes")}
        />
        {fieldError("notes")}
      </div>

      <div className="form-actions">
        <button type="submit" className={`btn ${form.decision === "deny" ? "btn-danger" : "btn-primary"}`} disabled={pending} aria-busy={pending}>
          {pending && <span className="spinner" aria-hidden="true" />}
          {pending ? "Recording…" : form.decision ? SUBMIT_LABEL[form.decision] : "Record decision"}
        </button>
        <p className={`form-status ${result ? (result.ok ? "is-ok" : "is-error") : ""}`} role="status" aria-live="polite">
          {result?.message ?? ""}
        </p>
      </div>
    </form>
  );
}
