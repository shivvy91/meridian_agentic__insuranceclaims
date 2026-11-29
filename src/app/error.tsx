"use client";

import Link from "next/link";
import { useEffect } from "react";

/** Route-segment error boundary. Server errors arrive with a generic message and a digest for log correlation. */
export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : undefined;

  return (
    <div className="stack">
      <header className="page-header">
        <div className="page-heading">
          <p className="eyebrow">Error</p>
          <h1 className="page-title">Something went wrong</h1>
          <p className="page-subtitle">The page could not be rendered. No claim data was changed by this error.</p>
        </div>
      </header>
      <div className="callout callout-danger" role="alert">
        <p className="callout-title">This view failed to load.</p>
        <p className="small">Try again — transient failures (for example, a sandbox integration timing out) usually clear on retry.</p>
        {digest && <p className="error-digest mono">Reference: {digest}</p>}
      </div>
      <div className="row">
        <button type="button" className="btn btn-primary" onClick={() => retry()}>
          Try again
        </button>
        <Link href="/" className="btn btn-secondary">
          Command Center
        </Link>
      </div>
    </div>
  );
}
