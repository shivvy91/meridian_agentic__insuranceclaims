import Link from "next/link";
import { EmptyState, PageHeader } from "@/components/ui";

export default function NotFound() {
  return (
    <div className="stack">
      <PageHeader eyebrow="404" title="Not found" subtitle="That page, claim, or record does not exist — or the data was reset." />
      <EmptyState title="Nothing here">
        <p>Claim numbers look like CLM-2026-000123. If you reset the demo, earlier claim files and ledger events are gone.</p>
        <div className="row row-center">
          <Link href="/" className="btn btn-primary">
            Command Center
          </Link>
          <Link href="/claims" className="btn btn-secondary">
            All claims
          </Link>
        </div>
      </EmptyState>
    </div>
  );
}
