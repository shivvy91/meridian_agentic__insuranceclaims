import type { ClaimRecord, GradeReport, IntegrationStatus } from "@/core/types";

export function makeClaimFixture(overrides: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    id: "CLM-2026-000001",
    createdAt: "2026-11-29T12:00:00.000Z",
    updatedAt: "2026-11-29T12:00:00.000Z",
    status: "awaiting_human",
    submission: { channel: "web", receivedAt: "2026-11-29T12:00:00.000Z", narrative: "Burst pipe", claimantName: "Marcus Ellery", estimatedLossCents: 1_850_000, policyNumber: "HO3-CO-220931" },
    grades: [],
    crm: { participantIds: [], claimItemIds: [], claimCoverageIds: [], warnings: [] },
    communications: [],
    compliance: {
      jurisdiction: "CO",
      regime: "NAIC_MDL_902",
      profileId: "NAIC-MDL-902",
      clocks: [
        { key: "ack_15d", label: "Ack", regulatoryRef: "NAIC MDL-902 §6A", startedAt: "2026-11-29T12:00:00.000Z", dueAt: "2026-12-14T12:00:00.000Z", status: "met", satisfiedAt: "2026-11-29T12:01:00.000Z" },
        { key: "decision_21d", label: "Decision", regulatoryRef: "NAIC MDL-902 §7A", startedAt: "2026-11-29T12:00:00.000Z", dueAt: "2026-12-20T12:00:00.000Z", status: "open" },
        { key: "status_45d", label: "Status", regulatoryRef: "NAIC MDL-902 §7B", startedAt: "2026-11-29T12:00:00.000Z", dueAt: "2027-01-13T12:00:00.000Z", status: "open", cycle: 1 },
      ],
      findings: [],
    },
    run: { charterVersion: "1.0.0", steps: [], trace: [] },
    ...overrides,
  };
}

export function makeGrade(stage: GradeReport["stage"], gradedAt: string, overallScore: number, letter: GradeReport["letter"]): GradeReport {
  return {
    id: `grd_${stage}_${gradedAt}`,
    stage,
    gradedAt,
    charterVersion: "1.0.0",
    overallScore,
    letter,
    dimensions: [],
    deviations: [],
    agentScores: [],
    routing: { decision: "human_review", reasons: [] },
    recommendations: [],
    narrative: "",
    mode: "simulated",
  };
}

export const STATUSES: IntegrationStatus[] = [
  { id: "anthropic", label: "Claude (Anthropic API)", mode: "simulated", configured: false, detail: "", missingEnv: ["ANTHROPIC_API_KEY"] },
  { id: "stripe", label: "Stripe Global Payouts", mode: "mock", configured: false, detail: "", missingEnv: [] },
  { id: "salesforce", label: "Salesforce Financial Services Cloud", mode: "live", configured: true, detail: "", missingEnv: [] },
  { id: "email", label: "Email (Resend)", mode: "mock", configured: false, detail: "", missingEnv: [] },
  { id: "vercel", label: "Vercel deployments", mode: "mock", configured: false, detail: "", missingEnv: [] },
];
