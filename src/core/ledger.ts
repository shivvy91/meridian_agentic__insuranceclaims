/**
 * Compliance audit trail — append-only, SHA-256 hash-chained ledger.
 *
 * Each event commits to the previous event's hash:
 *   hash_n = sha256( prevHash_n + canonicalJSON(event_n without `hash`) )
 * so editing, deleting, or reordering any event breaks the chain at that point. Truncating the NEWEST
 * events leaves a valid shorter chain, so the head (seq + hash) is also persisted on every append and
 * `verify()` checks the chain still reaches it; each claim attestation records the head it saw, which the
 * service cross-checks as independent evidence. Limits (documented in docs/SAFETY.md): the chain is unkeyed,
 * so an attacker with write access to every store could recompute it — production anchors the head hash in
 * WORM storage or an external timestamping service.
 * This is the backbone of the NAIC MDL-902 §4 "file and record documentation" requirement:
 * pertinent events and their dates can be reconstructed and proven unaltered.
 *
 * PII minimization: `detail` is sanitized on append (emails masked, long strings truncated,
 * known free-text keys dropped). Full content lives in the claim file, not the ledger.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "./db";
import type { AuditEvent, AuditEventInput, LedgerVerification } from "./types";

export const GENESIS_HASH = "0".repeat(64);
const HEAD_DOC_ID = "ledger:head";

export interface AuditLedger {
  append(input: AuditEventInput): Promise<AuditEvent>;
  list(filter?: { claimId?: string; category?: AuditEvent["category"]; limit?: number }): Promise<AuditEvent[]>;
  verify(): Promise<LedgerVerification>;
  head(): Promise<{ seq: number; hash: string }>;
}

/** Deterministic JSON: object keys sorted recursively, undefined dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = sortDeep(val);
    }
    return out;
  }
  return v;
}

export function hashEvent(prevHash: string, event: Omit<AuditEvent, "hash">): string {
  return createHash("sha256").update(prevHash).update(canonicalJson(event)).digest("hex");
}

const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const DROP_KEYS = new Set(["narrative", "bodyHtml", "bodyText", "html", "text", "body", "bankToken", "accountNumber", "routingNumber", "ssn", "prompt", "system"]);
const MAX_STRING = 400;

export function maskEmail(s: string): string {
  return s.replace(EMAIL_RE, (_m, first: string, domain: string) => `${first}***@${domain}`);
}

/** Recursively PII-minimize an audit detail payload. */
export function sanitizeDetail(v: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (typeof v === "string") {
    const masked = maskEmail(v);
    return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…[truncated]` : masked;
  }
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitizeDetail(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (DROP_KEYS.has(k)) {
        out[k] = "[redacted]";
        continue;
      }
      out[k] = sanitizeDetail(val, depth + 1);
    }
    return out;
  }
  return v;
}

class HashChainLedger implements AuditLedger {
  /** Serializes appends: each append waits for the previous one, so seq/prevHash never collide. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: Database) {}

  private get col() {
    return this.db.collection<AuditEvent>("audit");
  }

  private async all(): Promise<AuditEvent[]> {
    return (await this.col.list()).sort((a, b) => a.seq - b.seq);
  }

  async head(): Promise<{ seq: number; hash: string }> {
    const events = await this.all();
    const last = events[events.length - 1];
    return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS_HASH };
  }

  append(input: AuditEventInput): Promise<AuditEvent> {
    const run = this.lock.then(() => this.appendUnlocked(input));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async appendUnlocked(input: AuditEventInput): Promise<AuditEvent> {
    const { seq: lastSeq, hash: prevHash } = await this.head();
    const base: Omit<AuditEvent, "hash"> = {
      seq: lastSeq + 1,
      id: `evt_${randomUUID()}`,
      ts: input.ts ?? new Date().toISOString(),
      claimId: input.claimId,
      actor: input.actor,
      action: input.action,
      category: input.category,
      step: input.step,
      mode: input.mode,
      detail: (sanitizeDetail(input.detail ?? {}) as Record<string, unknown>) ?? {},
      regulatoryRefs: input.regulatoryRefs,
      prevHash,
    };
    const event: AuditEvent = { ...base, hash: hashEvent(prevHash, base) };
    await this.col.upsert(event);
    await this.db.collection<{ id: string; seq: number; hash: string }>("meta").upsert({ id: HEAD_DOC_ID, seq: event.seq, hash: event.hash });
    return event;
  }

  async list(filter?: { claimId?: string; category?: AuditEvent["category"]; limit?: number }): Promise<AuditEvent[]> {
    let events = await this.all();
    if (filter?.claimId) events = events.filter((e) => e.claimId === filter.claimId);
    if (filter?.category) events = events.filter((e) => e.category === filter.category);
    if (filter?.limit) events = events.slice(-filter.limit);
    return events;
  }

  async verify(): Promise<LedgerVerification> {
    const events = await this.all();
    let prev = GENESIS_HASH;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.seq !== i + 1) return { ok: false, count: events.length, headHash: prev, brokenAtSeq: e.seq, reason: `sequence gap: expected ${i + 1}, found ${e.seq}` };
      if (e.prevHash !== prev) return { ok: false, count: events.length, headHash: prev, brokenAtSeq: e.seq, reason: "prevHash does not match previous event hash" };
      const { hash, ...rest } = e;
      const expected = hashEvent(prev, rest);
      if (expected !== hash) return { ok: false, count: events.length, headHash: prev, brokenAtSeq: e.seq, reason: "event content does not match its hash (tampered)" };
      prev = hash;
    }
    const persisted = await this.db.collection<{ id: string; seq: number; hash: string }>("meta").get(HEAD_DOC_ID);
    if (persisted && (persisted.seq !== events.length || persisted.hash !== prev)) {
      return {
        ok: false,
        count: events.length,
        headHash: prev,
        brokenAtSeq: Math.min(persisted.seq, events.length + 1),
        reason: `chain does not reach the persisted head (#${persisted.seq}); ${persisted.seq > events.length ? `${persisted.seq - events.length} newest event(s) missing (truncated)` : "head mismatch"}`,
      };
    }
    return { ok: true, count: events.length, headHash: prev };
  }
}

export function createLedger(db: Database): AuditLedger {
  return new HashChainLedger(db);
}
