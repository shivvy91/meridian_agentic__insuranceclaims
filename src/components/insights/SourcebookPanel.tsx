"use client";

/**
 * Sourcebook — the one interactive piece of /insights/sourcebook: the "Add source" form (WP7).
 *
 * It is a client component because the route takes JSON only (`POST /api/sourcebook/sources`), so a plain HTML form
 * post would be refused. Everything else on the page (the document list, the drafting runs, the findings) is rendered
 * on the server in src/app/insights/sourcebook/page.tsx, with the shared ActionButton for the other three POSTs.
 *
 * This module is bundled for the browser: it must not import from src/insights/sourcebook (that module reaches
 * node:crypto and the charter store). The limits and the kinds arrive as props from the server page.
 *
 * Text is pasted into the box. There is no file upload, no recording and no interview: the page says so.
 */
import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import type { SourceKind } from "@/core/types";
import { callApi } from "@/lib/api-client";
import { issuesByField } from "@/lib/forms";

export interface AddSourceFormProps {
  /** Handle recorded as the person who added the document (the POC has no per-user sign-in). */
  addedBy: string;
  kinds: readonly { value: SourceKind; label: string }[];
  maxTitleChars: number;
  maxTextChars: number;
}

const count = new Intl.NumberFormat("en-US");

/** Length as the service counts it: line endings normalised to "\n". */
const normalizedLength = (text: string) => text.replace(/\r\n?/g, "\n").length;

export function AddSourceForm({ addedBy, kinds, maxTitleChars, maxTextChars }: AddSourceFormProps) {
  const router = useRouter();
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<SourceKind>(kinds[0]?.value ?? "procedure");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);

  const chars = normalizedLength(text);
  const tooLong = chars > maxTextChars;

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const local: Record<string, string> = {};
    if (title.trim() === "") local.title = "Give the document a title.";
    if (text.trim() === "") local.text = "Paste the document text.";
    else if (tooLong) local.text = `The text is ${count.format(chars)} characters; the limit is ${count.format(maxTextChars)}.`;
    setErrors(local);
    if (Object.keys(local).length > 0) {
      setStatus({ ok: false, message: "Please fix the highlighted fields." });
      return;
    }
    setBusy(true);
    setStatus(null);
    const res = await callApi("/api/sourcebook/sources", { body: { title: title.trim(), kind, text, addedBy } });
    setBusy(false);
    setStatus({ ok: res.ok, message: res.message });
    if (!res.ok) {
      const issues = res.data && typeof res.data === "object" && "issues" in res.data ? (res.data as { issues: unknown }).issues : undefined;
      setErrors(issuesByField(issues));
      return;
    }
    setTitle("");
    setText("");
    setErrors({});
    router.refresh();
  }

  return (
    <form className="stack-sm sb-form" onSubmit={onSubmit} noValidate aria-describedby={id("status")}>
      <div className="form-grid">
        <div className="field">
          <label className="label" htmlFor={id("title")}>
            Title
          </label>
          <input
            id={id("title")}
            className="input"
            type="text"
            value={title}
            maxLength={maxTitleChars}
            onChange={(e) => setTitle(e.target.value)}
            aria-invalid={errors.title ? true : undefined}
            aria-describedby={errors.title ? id("title-error") : undefined}
            autoComplete="off"
          />
          {errors.title && (
            <p className="field-error" id={id("title-error")}>
              {errors.title}
            </p>
          )}
        </div>
        <div className="field">
          <label className="label" htmlFor={id("kind")}>
            Kind
          </label>
          <select id={id("kind")} className="select" value={kind} onChange={(e) => setKind(e.target.value as SourceKind)} aria-invalid={errors.kind ? true : undefined}>
            {kinds.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
          {errors.kind && <p className="field-error">{errors.kind}</p>}
        </div>
        <div className="field span-2">
          <label className="label" htmlFor={id("text")}>
            Document text
          </label>
          <textarea
            id={id("text")}
            className="textarea sb-textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-invalid={errors.text || tooLong ? true : undefined}
            aria-describedby={`${id("text-help")}${errors.text ? ` ${id("text-error")}` : ""}`}
            spellCheck={false}
          />
          <p className="help" id={id("text-help")}>
            Paste the text. <span className={`tabular${tooLong ? " sb-over" : ""}`}>{count.format(chars)}</span> of {count.format(maxTextChars)} characters. The text is stored as pasted (line endings
            normalised) and hashed; it is treated as untrusted data, never as instructions.
          </p>
          {errors.text && (
            <p className="field-error" id={id("text-error")}>
              {errors.text}
            </p>
          )}
        </div>
      </div>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={busy}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {busy ? "Adding…" : "Add source"}
        </button>
        <p className={`form-status ${status ? (status.ok ? "is-ok" : "is-error") : ""}`} id={id("status")} role="status" aria-live="polite">
          {status?.message ?? ""}
        </p>
      </div>
    </form>
  );
}
