"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { callApi } from "@/lib/api-client";

/** Starts/ends the HttpOnly admin session cookie used by mutating API routes when MERIDIAN_ADMIN_TOKEN is set. */
export function AdminTokenForm() {
  const router = useRouter();
  const uid = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  async function submit(method: "POST" | "DELETE", e?: FormEvent<HTMLFormElement>) {
    e?.preventDefault();
    if (busy) return;
    if (method === "POST" && token.trim() === "") {
      setResult({ ok: false, message: "Enter the admin token." });
      return;
    }
    setBusy(true);
    const res = await callApi("/api/admin/session", { method, body: method === "POST" ? { token } : {} });
    setBusy(false);
    setResult({ ok: res.ok, message: res.message });
    if (res.ok) {
      setToken("");
      router.refresh();
    }
  }

  return (
    <form className="row" onSubmit={(e) => submit("POST", e)}>
      <label htmlFor={`${uid}-token`} className="sr-only">
        Admin token
      </label>
      <input
        id={`${uid}-token`}
        type="password"
        className="input input-search"
        autoComplete="off"
        placeholder="MERIDIAN_ADMIN_TOKEN"
        value={token}
        onChange={(e) => setToken(e.target.value)}
      />
      <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
        Sign in
      </button>
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => submit("DELETE")}>
        Sign out
      </button>
      <span className={`action-result ${result ? (result.ok ? "is-ok" : "is-error") : ""}`} role="status" aria-live="polite">
        {result?.message ?? ""}
      </span>
    </form>
  );
}
