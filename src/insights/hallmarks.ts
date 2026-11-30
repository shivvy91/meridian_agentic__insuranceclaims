/**
 * Hallmarks — one provenance line per charter control (WP6).
 *
 * For each control on a charter: which version first carried it in its present wording, whether it came with the
 * seeded baseline or through an amendment, who resolved that amendment, what authority it cites, how many claims
 * the amendment rested on, and whether any evaluator replays it. Everything is read from version snapshots, the
 * changelog and the amendment records; nothing is inferred from wording and a verifier is never invented.
 *
 *  - sinceVersion: walk the changelog backwards from the charter while the snapshot of the previous version holds
 *    the same control (same id, kind, text and reference). A missing snapshot stops the walk with "unknown".
 *  - origin: "baseline" when the walk ends at the first changelog version; otherwise "amendment", with the amendment
 *    named by that version's changelog entry, provided that amendment's change is the one that writes this control.
 *    Otherwise `amendmentId` stays unset: the control changed after the baseline and nothing on file says who
 *    approved it.
 *  - verifier: the amendment's `resolvedBy`, and only when it was accepted. Baseline controls have no named verifier
 *    (null): they were seeded with the charter and are shown as unattested.
 *  - authority: only when the control's reference is an entry of the MDL-902 registry in src/core/regulatory.ts;
 *    it then carries the model profile's source URL and verification flag. A match means the reference exists in the
 *    registry. It is not a legal verification of the control.
 *
 * The entity / activity / agent reading (control, amendment, resolver) follows the W3C PROV vocabulary in
 * documentation only; nothing here serialises PROV.
 *
 * Pure: no clock, no I/O.
 */
import { MDL_902, NAIC_MODEL_PROFILE } from "@/core/regulatory";
import type { CalibrationEntry, CharterAmendment, CharterControl, Hallmark, ProcessCharter, StepId } from "@/core/types";
import { THRESHOLD_CONTROL_IDS, controlEnforcement } from "./control-coverage";

/** sinceVersion when a snapshot needed to establish it is missing. */
export const UNKNOWN_VERSION = "unknown";

const MDL_902_VALUES: ReadonlySet<string> = new Set(Object.values(MDL_902));

/** Whether a reference is an entry of the regulatory registry (the only references a generated document prints). */
export function isCataloguedReference(ref: unknown): ref is string {
  return typeof ref === "string" && MDL_902_VALUES.has(ref);
}

/**
 * Whether a control cites something the registry does not hold. A stored charter is data at rest, so the value is
 * read as unknown: nothing (absent, null or blank text) cites nothing, a registry entry is in the registry, and
 * anything else, text or not, is a reference that cannot be sourced and is never printed.
 */
export function citesOutsideRegistry(ref: unknown): boolean {
  if (ref === undefined || ref === null) return false;
  if (typeof ref === "string") return ref.trim() !== "" && !MDL_902_VALUES.has(ref);
  return true;
}

/** The authority behind a control's reference; undefined when it cites none or one the registry does not hold. */
export function controlAuthority(control: Pick<CharterControl, "regulatoryRef">): Hallmark["authority"] {
  if (!isCataloguedReference(control.regulatoryRef)) return undefined;
  return { ref: control.regulatoryRef, sourceUrl: NAIC_MODEL_PROFILE.source, verification: NAIC_MODEL_PROFILE.verification };
}

const nodesOf = (charter: ProcessCharter | undefined) => (charter && Array.isArray(charter.nodes) ? charter.nodes : []);
const changelogOf = (charter: ProcessCharter) => (Array.isArray(charter.changelog) ? charter.changelog : []);

function findControl(charter: ProcessCharter | undefined, controlId: string): CharterControl | undefined {
  for (const node of nodesOf(charter)) {
    const hit = (Array.isArray(node.controls) ? node.controls : []).find((c) => c.id === controlId);
    if (hit) return hit;
  }
  return undefined;
}

const sameControl = (a: CharterControl, b: CharterControl | undefined): boolean =>
  b !== undefined && a.id === b.id && a.kind === b.kind && a.description === b.description && (a.regulatoryRef ?? "") === (b.regulatoryRef ?? "");

/** The control id an amendment's change writes, when its shape says so (add_control, or a governed threshold). */
function controlWrittenBy(amendment: CharterAmendment): string | undefined {
  const change = amendment.change as { kind?: unknown; control?: { id?: unknown }; key?: unknown };
  if (change?.kind === "add_control" && typeof change.control?.id === "string") return change.control.id;
  if (change?.kind === "adjust_threshold" && typeof change.key === "string" && Object.hasOwn(THRESHOLD_CONTROL_IDS, change.key)) {
    return THRESHOLD_CONTROL_IDS[change.key as keyof typeof THRESHOLD_CONTROL_IDS];
  }
  return undefined;
}

const acceptedResolver = (a: CharterAmendment | undefined): string | null => {
  const who = a?.status === "accepted" && typeof a.resolvedBy === "string" ? a.resolvedBy.trim() : "";
  return who === "" ? null : who;
};

function evidenceClaims(amendment: CharterAmendment | undefined, calibrations: readonly CalibrationEntry[]): number {
  if (!amendment) return 0;
  const ids = new Set<string>(Array.isArray(amendment.evidenceClaimIds) ? amendment.evidenceClaimIds : []);
  for (const c of calibrations) if (c.proposalId === amendment.id && typeof c.claimId === "string") ids.add(c.claimId);
  return ids.size;
}

/**
 * Hallmarks for `charter`, reading earlier versions from `snapshots` (keyed by version). The charter itself is the
 * evidence for its own version, so an active document edited at rest is described as it is, not as its snapshot.
 */
export function hallmarksFor(
  charter: ProcessCharter,
  snapshots: ReadonlyMap<string, ProcessCharter>,
  amendments: readonly CharterAmendment[],
  calibrations: readonly CalibrationEntry[],
): Hallmark[] {
  const changelog = changelogOf(charter);
  const versions = changelog.map((e) => e.version);
  const headIndex = versions.lastIndexOf(charter.version);
  const amendmentById = new Map(amendments.map((a) => [a.id, a] as const));
  const out: Hallmark[] = [];

  for (const node of nodesOf(charter)) {
    for (const control of Array.isArray(node.controls) ? node.controls : []) {
      // Walk back while the previous published version holds the same control.
      let sinceIndex = headIndex;
      let known = headIndex !== -1;
      if (known) {
        for (let i = headIndex - 1; i >= 0; i--) {
          const snapshot = snapshots.get(versions[i]);
          if (!snapshot) {
            known = false;
            break;
          }
          if (!sameControl(control, findControl(snapshot, control.id))) break;
          sinceIndex = i;
        }
      }

      let amendment: CharterAmendment | undefined;
      let origin: Hallmark["origin"];
      let amendmentId: string | undefined;
      if (known) {
        const entry = changelog[sinceIndex];
        origin = sinceIndex === 0 ? "baseline" : "amendment";
        amendmentId = origin === "amendment" ? entry?.proposalId : undefined;
        amendment = amendmentId ? amendmentById.get(amendmentId) : undefined;
        // The version's amendment explains this control only if it is the control that amendment wrote. A control
        // that changed in the same version without being its subject was edited outside the amendment.
        const written = amendment ? controlWrittenBy(amendment) : undefined;
        if (written !== undefined && written !== control.id) {
          amendment = undefined;
          amendmentId = undefined;
        }
      } else {
        // No snapshot trail: fall back to the amendment record that wrote this control id, if one was accepted.
        amendment = [...amendments].reverse().find((a) => a.status === "accepted" && controlWrittenBy(a) === control.id);
        origin = amendment ? "amendment" : "baseline";
        amendmentId = amendment?.id;
      }

      const authority = controlAuthority(control);
      out.push({
        controlId: control.id,
        node: node.id as StepId,
        origin,
        ...(amendmentId ? { amendmentId } : {}),
        ...(amendment ? { amendmentSource: amendment.source } : {}),
        ...(amendment?.provenance?.sourceId ? { sourceId: amendment.provenance.sourceId } : {}),
        sinceVersion: known ? versions[sinceIndex] : UNKNOWN_VERSION,
        verifier: origin === "amendment" ? acceptedResolver(amendment) : null,
        ...(authority ? { authority } : {}),
        evidenceClaims: origin === "amendment" ? evidenceClaims(amendment, calibrations) : 0,
        enforcement: controlEnforcement(control.id),
      });
    }
  }
  return out;
}

/**
 * Hallmarks over a list of charter versions: the LAST element is the charter being described, the others are the
 * published snapshots of its earlier versions (any order; a version absent from the list is a missing snapshot).
 */
export function computeHallmarks(versions: readonly ProcessCharter[], amendments: readonly CharterAmendment[], calibrations: readonly CalibrationEntry[]): Hallmark[] {
  const charter = versions.at(-1);
  if (!charter) return [];
  const snapshots = new Map<string, ProcessCharter>();
  for (const v of versions.slice(0, -1)) snapshots.set(v.version, v);
  return hallmarksFor(charter, snapshots, amendments, calibrations);
}

/** "unattested (seeded baseline)" / the resolver's handle / why no resolver is shown. One wording for UI and documents. */
export function verifierLabel(h: Pick<Hallmark, "origin" | "verifier" | "amendmentId" | "sinceVersion">): string {
  if (h.verifier) return h.verifier;
  if (h.origin === "baseline") return h.sinceVersion === UNKNOWN_VERSION ? "unattested (origin not established: a version snapshot is missing)" : "unattested (seeded baseline)";
  return h.amendmentId ? "unattested (no accepted resolution on file)" : "unattested (changed after the baseline; no amendment named)";
}
