# ADR 0004 — A SHA-256 hash-chained, append-only audit ledger with PII minimization

- **Status:** Accepted
- **Applies to:** Meridian v0.1.0 (proof of concept)
- **Related:** [ADR 0001](0001-code-orchestrated-workflow.md) · [ADR 0012](0012-nextjs-vercel-cron-json-store.md) · [DATA_MODEL.md § Audit events](../DATA_MODEL.md#5-audit-event-schema-and-hash-chain)

## Context

MDL-902 §4, as summarized in [`src/core/regulatory.ts`](../../src/core/regulatory.ts), requires a claim file from which "pertinent
events and the dates of the events can be reconstructed". In an agentic system, the actors include models, integration adapters, a
straight-through policy and people. An examiner needs the full sequence of who did what, in which mode, under which rule. They also
need some assurance that the record was not changed after the fact. At the same time, the record should not become a second copy
of every claimant's narrative, letters and contact details.

## Decision

**Every meaningful action is appended to one ledger, through one writer per database.** The ledger is
`createLedger(db)` in [`src/core/ledger.ts`](../../src/core/ledger.ts), and the runtime caches exactly one instance per `Database`
(`ledgerFor` in [`src/core/runtime.ts`](../../src/core/runtime.ts)).

- **Event shape:** `AuditEvent` in [`src/core/types.ts`](../../src/core/types.ts) carries `seq`, `id`, `ts`, `claimId?`, `actor`,
  a dotted `action`, `category`, `step?`, `mode?`, `detail`, `regulatoryRefs?`, `prevHash` and `hash`.
- **Chain formula:**

  ```text
  hash_n = SHA-256( prevHash_n ‖ canonicalJSON(event_n without "hash") )
  prevHash_1 = GENESIS_HASH = "0" × 64
  canonicalJSON = JSON.stringify with object keys sorted recursively and undefined values dropped
  ```

  (`hashEvent` and `canonicalJson` in [`src/core/ledger.ts`](../../src/core/ledger.ts).)
- **Serialized appends.** `append()` waits on a promise lock, so `seq` and `prevHash` never collide inside a process.
- **Verification.** `verify()` replays the whole chain. It reports the first `seq` gap, the first `prevHash` mismatch, or the first
  content/hash mismatch, together with the event count and head hash (`LedgerVerification`).
- **The head is anchored, so truncation is detected.** On every append the ledger also persists its head (last `seq` and hash) in
  the `meta` collection, as document `ledger:head`. `verify()` fails when the replayed chain does not reach that head. The service's
  `verifyLedger()` (in [`src/core/runtime.ts`](../../src/core/runtime.ts)) also checks each attestation, as independent evidence:
  event `#eventCount` must still exist with hash `ledgerHeadHash`. A chain that ends before a recorded head has lost events.
- **PII minimization on write.** `sanitizeDetail` runs on every `detail` before it is hashed:
  - email addresses are masked to the first character and the domain (`d***@example.com`);
  - strings are cut at 400 characters;
  - arrays are capped at 50 items and nesting at 6 levels;
  - the values of `narrative`, `bodyHtml`, `bodyText`, `html`, `text`, `body`, `bankToken`, `accountNumber`, `routingNumber`, `ssn`,
    `prompt` and `system` are replaced with `"[redacted]"`.

  The full content stays in the claim file (`ClaimRecord`). The ledger holds only facts about it.
- **Uses of the chain:**
  - the compliance agent's attestation records the head hash and event count at close (`ComplianceState.attestation`);
  - the audit pack re-hashes every event of the claim and exports SHA-256 fingerprints of the letter bodies, not the bodies
    ([`src/agents/compliance/audit-pack.ts`](../../src/agents/compliance/audit-pack.ts));
  - `GET /api/audit/verify` and `npm run ledger:verify` expose `verify()`;
  - the ops check fails its "Audit ledger integrity" line on a broken chain.

## Consequences

**Positive**

- Editing a stored event, or rewriting it and recomputing its own hash, breaks verification at that event or at the next link.
  Deleting a non-final event leaves a `seq` gap. All three cases are tested in [`tests/core/ledger.test.ts`](../../tests/core/ledger.test.ts),
  and [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts) tampers with one event of a real run.
- The chain can be checked with nothing but the documented formula. An independent re-implementation (Node `crypto`, no repo
  imports) verified all 234 events produced by one `npm run demo` run when this ADR was written (the demo now produces 298,
  or 313 with the Process Insights sections).
- The ledger is safe to share with an examiner or a log pipeline: no narratives, letter bodies or full email addresses.

**Negative — what the chain does *not* prove**

- **The truncation check is only as strong as its anchors.** A hash chain alone cannot tell that its last *k* events were removed,
  because the shorter chain is still valid. Truncation is caught by comparing against the persisted head and the attestations, and
  those live in the same database. Someone who removes events *and* rewrites the head record and the attestations is not detected.
- **A rewrite of the whole store is not detected.** The chain uses no secret or signature, so anyone who can write the store can
  recompute every hash. Real tamper-evidence needs the head hash anchored outside the store: a WORM bucket, a transparency log, or a
  periodically signed checkpoint. See [`docs/ARCHITECTURE.md` § 8](../ARCHITECTURE.md#8-known-poc-limitations).
- **One global chain.** All claims share it, so `verify()` is O(total events) and the chain cannot be split per tenant or per claim
  without a format change.
- **Single writer only.** Two ledgers on one store would fork the chain. A test documents this race (`ledgerFor` tests). On
  multi-instance hosting (Vercel), each instance has its own `/tmp` store and therefore its own chain ([ADR 0012](0012-nextjs-vercel-cron-json-store.md)).
- **Minimization is by key and pattern.** A free-text field under an unexpected key name is truncated, not dropped. Agents are
  expected (per [`docs/BUILD_SPEC.md` § 0](../BUILD_SPEC.md#0-ground-rules-for-every-module)) not to put free text in `detail`.

## Alternatives considered

| Option | Why not (for the POC) |
|---|---|
| A plain append-only log with no hashing | Nothing to verify. An edited record looks the same as an original. |
| Per-claim chains | Simpler to export, but cross-claim actions (`compliance.sla_sweep`, `ops.check`, `charter.amendment.resolved`) have no natural home, and a deleted claim's whole chain could disappear without a trace. |
| HMAC or signatures over each event | Stronger, but needs key management. Better added as a periodic signed checkpoint over the head hash. |
| A managed ledger database | Production-grade, but cannot run in an offline POC. |

## Code references

- [`src/core/ledger.ts`](../../src/core/ledger.ts): `GENESIS_HASH`, `canonicalJson`, `hashEvent`, `sanitizeDetail`, `maskEmail`, `createLedger`
- [`src/core/runtime.ts`](../../src/core/runtime.ts): `ledgerFor`, `verifyLedger` (attestation cross-check)
- [`src/agents/compliance/index.ts`](../../src/agents/compliance/index.ts): attestation; [`audit-pack.ts`](../../src/agents/compliance/audit-pack.ts): `buildAuditPack`
- [`scripts/verify-ledger.ts`](../../scripts/verify-ledger.ts), [`src/app/api/audit/verify/route.ts`](../../src/app/api/audit/verify/route.ts)
- Tests: [`tests/core/ledger.test.ts`](../../tests/core/ledger.test.ts), [`tests/e2e/scenarios.test.ts`](../../tests/e2e/scenarios.test.ts)
