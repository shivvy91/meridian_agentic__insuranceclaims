"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { callApi } from "@/lib/api-client";

export interface ActionButtonProps {
  endpoint: string;
  method?: "POST" | "DELETE";
  body?: unknown;
  label: string;
  pendingLabel?: string;
  /** When set, the user must confirm this prompt before the request is sent. */
  confirm?: string;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm" | "md";
  /** Navigate here on success; otherwise the current route is refreshed. */
  redirectTo?: string;
}

/**
 * Calls a JSON API endpoint, announces the outcome in an aria-live region, then refreshes (or
 * navigates) so server components re-render with the new state.
 */
export function ActionButton({ endpoint, method = "POST", body, label, pendingLabel, confirm, variant = "secondary", size = "md", redirectTo }: ActionButtonProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const pending = busy || refreshing;

  async function onClick() {
    if (pending) return;
    if (confirm && !window.confirm(confirm)) return;
    setBusy(true);
    setResult(null);
    const res = await callApi(endpoint, { method, body });
    setBusy(false);
    setResult({ ok: res.ok, message: res.message });
    if (!res.ok) return;
    startTransition(() => {
      if (redirectTo) router.push(redirectTo);
      else router.refresh();
    });
  }

  const classes = ["btn", `btn-${variant}`, size === "sm" ? "btn-sm" : ""].filter(Boolean).join(" ");
  return (
    <span className="action">
      <button type="button" className={classes} onClick={onClick} disabled={pending} aria-busy={pending}>
        {pending && <span className="spinner" aria-hidden="true" />}
        {pending ? (pendingLabel ?? `${label}…`) : label}
      </button>
      <span className={`action-result ${result ? (result.ok ? "is-ok" : "is-error") : ""}`} role="status" aria-live="polite">
        {result?.message ?? ""}
      </span>
    </span>
  );
}
