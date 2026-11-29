import type { Metadata } from "next";
import Link from "next/link";
import { FnolForm, type FnolPreset } from "@/components/forms/FnolForm";
import { PageHeader } from "@/components/ui";
import { getMeridian } from "@/core/runtime";
import { DEMO_SCENARIOS } from "@/data/scenarios";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "File FNOL" };

export default async function NewClaimPage() {
  const now = new Date();
  // Scenario builders are functions; only their plain-data output crosses to the client form.
  const presets: FnolPreset[] = DEMO_SCENARIOS.map((s) => ({
    id: s.id,
    title: s.title,
    description: s.description,
    expectedPath: s.expectedPath,
    submission: s.buildSubmission(now),
  }));
  const policies = (await getMeridian().policies()).map((p) => ({ number: p.policyNumber, holder: `${p.holderName} — ${p.lineOfBusiness.replace(/_/g, " ")}, ${p.state}` }));

  return (
    <div className="stack">
      <PageHeader
        eyebrow="Operate"
        title="First notice of loss"
        subtitle="Submit an FNOL from any channel. The Submission Agent extracts a structured claim, the workflow opens the claim in the system of record, acknowledges it within the MDL-902 §6A window, verifies coverage, and routes it."
        actions={
          <Link href="/claims" className="btn btn-secondary">
            Back to claims
          </Link>
        }
      />
      <FnolForm presets={presets} policies={policies} />
    </div>
  );
}
