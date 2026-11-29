/**
 * Synthetic policy book for the POC. All people, addresses, and numbers are fictitious.
 * Dates are expressed relative to "today" at module load so demo scenarios stay valid over time.
 */
import type { Policy, SpecialLimit } from "@/core/types";

const DAY = 86_400_000;
export function daysFromNow(days: number, base: Date = new Date()): string {
  return new Date(base.getTime() + days * DAY).toISOString();
}

/**
 * HO-3 / HO-4 Coverage C special limit of liability (ISO wording: "the special limit for each category is the total
 * limit for each loss for all property in that category"). The deductible applies subject to this limit.
 */
export const THEFT_OF_JEWELRY_SPECIAL_LIMIT: SpecialLimit = {
  category: "jewelry_watches_furs",
  description: "Special limit — theft of jewelry, watches, furs, precious and semiprecious stones ($1,500)",
  limitCents: 150_000,
  perils: ["theft"],
  keywords: ["jewelry", "jewellery", "bracelet", "necklace", "ring", "rings", "earring", "watch", "diamond", "gemstone", "fur"],
};

const specialLimits = (): SpecialLimit[] => [structuredClone(THEFT_OF_JEWELRY_SPECIAL_LIMIT)];

export function buildSamplePolicies(base: Date = new Date()): Policy[] {
  const d = (n: number) => daysFromNow(n, base).slice(0, 10);
  return [
    {
      policyNumber: "AUTO-TX-100245",
      holderName: "Dana Whitfield",
      holderEmail: "dana.whitfield@example.com",
      holderPhone: "+1-512-555-0101",
      state: "TX",
      lineOfBusiness: "auto",
      effectiveDate: d(-200),
      expirationDate: d(165),
      status: "in_force",
      insuredAsset: "2022 Honda Accord EX, VIN 1HGCV1F3XNA000001",
      coverages: [
        { code: "COLL", name: "Collision", limitCents: 3_500_000, deductibleCents: 50_000, perils: ["collision"] },
        { code: "COMP", name: "Comprehensive", limitCents: 3_500_000, deductibleCents: 25_000, perils: ["theft", "vandalism", "wind_hail", "fire", "glass"] },
      ],
      exclusions: [
        {
          provision: "Personal Auto Policy Part D — Exclusions (wear and tear, freezing, mechanical breakdown)",
          description: "Damage due and confined to wear and tear, freezing, or mechanical or electrical breakdown or failure.",
          triggers: ["mechanical", "wear and tear", "breakdown"],
        },
        {
          provision: "Personal Auto Policy Part D — Exclusions (racing or speed contests)",
          description: "Loss while the vehicle is used in any prearranged or organized racing or speed contest.",
          triggers: ["racing", "speed contest"],
        },
      ],
      priorClaims: [],
    },
    {
      policyNumber: "HO3-CO-220931",
      holderName: "Marcus Ellery",
      holderEmail: "marcus.ellery@example.com",
      holderPhone: "+1-303-555-0144",
      state: "CO",
      lineOfBusiness: "homeowners",
      effectiveDate: d(-320),
      expirationDate: d(45),
      status: "in_force",
      insuredAsset: "1418 Juniper Ct, Boulder, CO 80302",
      coverages: [
        { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 48_000_000, deductibleCents: 100_000, perils: ["water_damage", "fire", "wind_hail", "vandalism", "theft"] },
        {
          code: "PERS_PROP",
          name: "Coverage C — Personal Property",
          limitCents: 24_000_000,
          deductibleCents: 100_000,
          perils: ["water_damage", "fire", "theft", "vandalism"],
          specialLimits: specialLimits(),
        },
      ],
      exclusions: [
        {
          provision: "HO-3 Section I — Exclusions (Water: flood, surface water)",
          description: "Flood, surface water, waves, tidal water, storm surge, overflow of a body of water.",
          triggers: ["flood", "surface water", "storm surge"],
        },
        {
          provision: "HO-3 Section I — Perils Insured Against: constant or repeated seepage or leakage over 14 days or more",
          description: "Constant or repeated seepage or leakage of water over a period of 14 or more days.",
          triggers: ["seepage", "slow leak", "long-term leak", "leaking for weeks", "leaking for months", "seeping for weeks", "seeping for months", "over 14 days"],
        },
      ],
      priorClaims: [{ claimNumber: "CLM-2024-004410", lossDate: d(-640), lossType: "wind_hail", paidCents: 742_000 }],
    },
    {
      policyNumber: "HO3-FL-330178",
      holderName: "Priya Natarajan",
      holderEmail: "priya.natarajan@example.com",
      holderPhone: "+1-407-555-0177",
      state: "FL",
      lineOfBusiness: "homeowners",
      effectiveDate: d(-9),
      expirationDate: d(356),
      status: "in_force",
      insuredAsset: "77 Heron Bay Dr, Orlando, FL 32801",
      coverages: [
        { code: "DWELL", name: "Coverage A — Dwelling", limitCents: 39_000_000, deductibleCents: 250_000, perils: ["water_damage", "fire", "wind_hail", "vandalism"] },
        {
          code: "PERS_PROP",
          name: "Coverage C — Personal Property",
          limitCents: 19_500_000,
          deductibleCents: 250_000,
          perils: ["theft", "fire", "vandalism", "water_damage"],
          specialLimits: specialLimits(),
        },
      ],
      exclusions: [
        {
          provision: "HO-3 Section I — Exclusions (Water: flood, surface water)",
          description: "Flood, surface water, waves, tidal water, storm surge, overflow of a body of water.",
          triggers: ["flood", "surface water", "storm surge"],
        },
      ],
      priorClaims: [
        { claimNumber: "CLM-2025-007702", lossDate: d(-400), lossType: "theft", paidCents: 1_150_000 },
        { claimNumber: "CLM-2025-009918", lossDate: d(-150), lossType: "theft", paidCents: 890_000 },
      ],
    },
    {
      policyNumber: "AUTO-KY-410552",
      holderName: "Ruth Calloway",
      holderEmail: "ruth.calloway@example.com",
      holderPhone: "+1-859-555-0190",
      state: "KY",
      lineOfBusiness: "auto",
      effectiveDate: d(-430),
      expirationDate: d(-65),
      status: "lapsed",
      insuredAsset: "2019 Ford F-150 XLT, VIN 1FTEW1E50KF000002",
      coverages: [
        { code: "COLL", name: "Collision", limitCents: 4_000_000, deductibleCents: 100_000, perils: ["collision"] },
        { code: "COMP", name: "Comprehensive", limitCents: 4_000_000, deductibleCents: 50_000, perils: ["theft", "vandalism", "wind_hail", "fire", "glass"] },
      ],
      exclusions: [],
      priorClaims: [],
    },
    {
      policyNumber: "REN-DE-510066",
      holderName: "Tomás Okafor",
      holderEmail: "tomas.okafor@example.com",
      holderPhone: "+1-302-555-0123",
      state: "DE",
      lineOfBusiness: "renters",
      effectiveDate: d(-120),
      expirationDate: d(245),
      status: "in_force",
      insuredAsset: "Apt 4B, 210 Market St, Wilmington, DE 19801",
      coverages: [
        {
          code: "PERS_PROP",
          name: "Coverage C — Personal Property",
          limitCents: 3_000_000,
          deductibleCents: 50_000,
          perils: ["theft", "fire", "water_damage", "vandalism"],
          specialLimits: specialLimits(),
        },
      ],
      exclusions: [
        {
          provision: "HO-4 Section I — Exclusions (Water: flood, surface water)",
          description: "Flood, surface water, waves, tidal water, storm surge, overflow of a body of water.",
          triggers: ["flood", "surface water", "storm surge"],
        },
      ],
      priorClaims: [],
    },
  ];
}

export const SAMPLE_POLICIES: Policy[] = buildSamplePolicies();
