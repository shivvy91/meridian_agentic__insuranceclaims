# Trace Register — the event log built from the audit ledger

The Trace Register turns the hash-chained audit ledger into a process-mining event log: one case per claim, one event
per step-level ledger row, in ledger order. It is a derived read model. Nothing is stored; every request rebuilds it
from the claim files and the ledger, so it can never disagree with them for longer than one request.

| | |
|---|---|
| **Code** | [`src/insights/event-log.ts`](../../src/insights/event-log.ts) (`buildEventLog`, `summarizeEventLog`), [`src/insights/xes.ts`](../../src/insights/xes.ts) (`toXes`) |
| **Route** | [`src/app/api/insights/event-log/route.ts`](../../src/app/api/insights/event-log/route.ts) |
| **Page** | the "Trace Register" strip at the top of `/insights` ([`src/app/insights/page.tsx`](../../src/app/insights/page.tsx)) |
| **Demo** | first lines of the "Trace Register and Worked Paths" section ([`scripts/demo-sections/paths.ts`](../../scripts/demo-sections/paths.ts)) |
| **Types** | `TraceLifecycle`, `TraceEvent`, `CaseAttributes`, `TraceCase`, `EventLog` in [`src/core/types.ts`](../../src/core/types.ts) |
| **Tests** | [`tests/insights/event-log.test.ts`](../../tests/insights/event-log.test.ts), [`tests/insights/register.routes.test.ts`](../../tests/insights/register.routes.test.ts) |

## What it shows

- **On `/insights`:** four tiles — cases (closed and open), events, ledger-backed cases as "k of n" with the number of
  degraded cases, and synthetic cases as "k of n" next to the number of claims that are not from the Proving Cohort.
  Under the tiles: the time span of the events, two download buttons (XES and JSON), and the limits listed below.
  When a claim has no step rows in the ledger, a warning lists it by id.
- **Download:** `GET /api/insights/event-log?format=json|xes` (see [API](#api)).
- **Demo:** one line with case and event counts, ledger-backed versus degraded, and the synthetic share. With
  `--export=<dir>` the demo also writes `trace-register.xes` and `trace-register.json` into that directory.

## How it is computed

`buildEventLog(claims, events, charter)` is pure: no clock, no I/O, and the same input always gives a deep-equal log
(cases sorted by claim id, events sorted by sequence).

### Events

A ledger row becomes a `TraceEvent` when its action is one of the seven below, it belongs to a claim that was passed in,
and it names a known step (a charter node or one of the ten canonical step ids). Everything else in the ledger
(`claim.received`, `llm.generate`, payments, letters, grading, decisions) is not an event.

| Ledger action | `lifecycle` | XES `lifecycle:transition` | Notes |
|---|---|---|---|
| `step.started` | `start` | `start` | |
| `step.completed` | `complete` | `complete` | carries `durationMs` when the ledger recorded one |
| `step.waiting` | `suspend` | `suspend` | the review gate, or a payout still settling |
| `step.skipped` | `skip` | `autoskip` | e.g. `payment` on a denial |
| `step.failed` | `fail` | `ate_abort` | includes a payout failed or returned by the bank |
| `step.reopened` | `reopen` | `schedule` | a finished step put back to run again after a payout reversal |
| `review.info_requested` | `info_request` | `suspend` | always an event on `human_review` |

- **Order.** Events are ordered by ledger `seq` and nothing else. On the injected clock a whole run usually sits on one
  timestamp, so time cannot order it. A later `seq` with an earlier timestamp stays later.
- **Resource.** `resource` is the ledger actor's id and `resourceType` its type (`agent`, `human` or `system`). A
  straight-through gate decision is completed by `straight-through-policy` (`system`); a reviewed one by the reviewer's
  handle (`human`). That difference is what Worked Paths reads to tag the gate.
- **Attempt, mode, duration.** Copied from the row when they are well-formed: `attempt` from `detail.attempt` (from
  `detail.attempts` on a reopen row), `mode` from the row, `durationMs` from `detail.durationMs`. A value of the wrong
  type, a negative or fractional attempt, or a negative or non-finite duration is dropped, not coerced.
- **Hostile input.** The action lookup is a `Map`, so an action called `constructor` or `__proto__` matches nothing.
  Sequence numbers below 1 or with a fraction are refused.

### Cases

One `TraceCase` per claim id (a repeated id keeps the first record).

- `charterVersion`: the latest pre-decision grade's charter version; `run.charterVersion` when the claim is not graded.
- `closed`: the claim's status is `closed`.
- `attributes`, all code-owned:
  - `channel`, `lossType`, `lineOfBusiness`, `jurisdiction` (`"unknown"` when absent);
  - `routing`: what the review gate did. `straight_through` when the straight-through policy decided the claim,
    `human_review` when it waited for a person (including a gate override of a straight-through grade), otherwise the
    latest pre-decision grade's routing, and `not_graded` without a pre-decision grade;
  - `outcome`: `approved` or `denied` once a decision is on file, else `open`;
  - `fraudBand`: `none` for 0, `low` up to 0.25, `elevated` up to 0.5, `high` above, `unknown` without a score;
  - `payoutBand`: `none` for 0, `under_1k` below $1,000, `1k_to_5k` up to and including $5,000, `over_5k` above. It bands
    the payout **recommended at verification** (the amount routing compares with its limit), not the amount finally paid;
  - `synthetic`: `submission.scenario` starts with `cohort:`.

  The band edges are fixed constants in integer cents and score units. They are never fitted to the data.

### Degraded cases

A claim with **no** step rows in the ledger is not merged silently. The rule is deliberately simple: a case is
ledger-backed exactly when the ledger holds at least one step row for it.

- the case is flagged `ledgerBacked: false` and its id is listed in `degradedCaseIds`;
- its events are rebuilt from `run.trace` (end states only: no start events, no attempts, no modes, no durations);
- those events get negative sequence numbers (`-N … -1` in case-id then trace order), which order them inside their
  case and cannot be mistaken for ledger positions;
- a rebuilt gate decision is attributed to the reviewer on file, or to the straight-through policy.

A claim that has not started (empty trace, for example one submitted with `autoAdvance=false`) is flagged the same way
and simply has no events. Once a case has any step row, its trace is never consulted.

### XES

`toXes(log)` is a string builder, with no XML library. One `<trace>` per case in case order, the events of a trace in
ascending sequence order.

- Standard keys on every event: `concept:name` (the step id), `lifecycle:transition`, `org:resource`, and
  `time:timestamp` when the timestamp parses. `concept:instance` (`<step>#<attempt>`) pairs the events of one execution.
- The register's own lifecycle value is always written as `meridian:lifecycle`. `lifecycle:transition` carries the
  nearest transition of the standard lifecycle model (table above), so tools that only know the standard model still
  read every event.
- Other `meridian:*` attributes: `seq`, `resourceType`, `mode`, `attempt`, `durationMs` on events;
  `charterVersion`, `closed`, `ledgerBacked`, `synthetic` and the case attributes on traces. They are plain attributes.
  No extension is declared for the `meridian` prefix, so a reader that resolves extensions has nothing to fetch.
- **Escaping.** Every value goes through `xmlAttr`: `& < > " '` become entities; tab, line feed and carriage return
  become character references; characters XML forbids and unpaired surrogates become U+FFFD. A claim id or reviewer
  handle containing markup, quotes, a CDATA or comment terminator, or control characters comes out as data in the
  attribute it belongs to.
- An unparseable timestamp is not written as a `<date>`; the raw text goes to `meridian:at` instead.

## What it cannot tell you

- **The XES is not schema-validated.** It is well-formed and structurally correct by construction, and tests scan it
  with a strict tokenizer, but there is no XML parser among the dependencies and the file has not been validated
  against the official XES schema. The `xes.version` attribute follows what common tools write and has not been
  checked against the standard's current edition. Open the file in a mining tool before calling it interoperable.
- **Timestamps come from the injected clock.** In demo and cohort data many events share a timestamp, and a run that
  finishes inside one clock tick has zero duration. Use `meridian:seq` for order. Do not read throughput from the
  timestamps of a simulated run.
- **Only step-level activities are logged.** Tool calls, model calls, letters and integration calls inside a step are
  ledger rows of their own, not events here. The register cannot show what an agent did inside a step.
- **It is as complete as the ledger.** A row the ledger never received does not exist here. A claim with no step rows
  at all is flagged as degraded; a claim with *some* rows missing is not detected by the register (the ledger's own
  hash-chain verification is the control for that). "Degraded" also covers a claim that simply has not started.
- **Case attributes describe the claim file as it is now**, not as it was when each event happened.
- **Synthetic data.** When the Proving Cohort is loaded, most cases are synthetic and their reviewer behaviour is
  scripted. The register reports the synthetic share; it does not make the data real.
- **Positioning.** This is a standard process-mining capability (event-log capture and exchange) applied to agent
  runs. It is not presented as a mirror of any vendor product feature: no source reviewed for this work shows the
  vendor's announced capability exporting or conformance-checking individual agent runs.

## Tests

`tests/insights/event-log.test.ts` covers: ordering by `seq` under identical timestamps and against a contradicting
timestamp; determinism and input immutability; each ledger action's lifecycle value; a retried step as separate
start/fail and start/complete pairs with attempts 1 and 2; reopenings; information requests; rows that are left out;
prototype-name actions; malformed numbers and actors; the degraded fallback and its negative sequence numbers; band
edges; `xmlAttr`; XES structure, lifecycle mapping, hostile ids and handles, per-trace sequence order and unparseable
timestamps; and one run through the real pipeline (straight-through, an information request then a denial, and a payout
returned after close) in which every step-level ledger row appears exactly once, in ledger order.

`tests/insights/register.routes.test.ts` covers the route: content type and disposition for both formats, the default
format, `?inline=1`, a 400 for any other format before the store is read, an opaque 500, and GET-only exports.

## API

Rows for the endpoint summary:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | [`/api/insights/event-log`](#get-apiinsightsevent-log) | open | The Trace Register as JSON or XES (`?format=json\|xes`, `?inline=1`) |

### GET /api/insights/event-log

The Trace Register: one event per step-level ledger row, ordered by ledger sequence, one case per claim.
`?format=json` (the default) returns the `EventLog`; `?format=xes` returns the same log as an XES document. Both are
served as attachments (`meridian-trace-register.json` / `meridian-trace-register.xes`) unless `?inline=1`. The format is
validated before the store is read. The XES is structurally checked by tests, not validated against the official schema.

**200** (`format=json`) `EventLog`: `{ "cases": TraceCase[], "events": TraceEvent[], "degradedCaseIds": string[] }`
([types](../../src/core/types.ts)) · **200** (`format=xes`) `application/xml; charset=utf-8` ·
**400** `"format must be \"json\" or \"xes\""` (issue path `format`)

```bash
curl -s "$BASE/api/insights/event-log?inline=1" | jq '{cases: (.cases | length), events: (.events | length), degraded: .degradedCaseIds}'
curl -s -o trace-register.xes "$BASE/api/insights/event-log?format=xes"
```

## Source confidence

- Event log capture and exchange (XES, IEEE 1849): **primary_source**. The standard's wording and edition numbers
  must be re-checked before being quoted; this document quotes neither.
- Process mining applied to AI-agent execution traces: **primary_source**, the weakest of the set (the main paper is
  vendor-authored).
- Positioning as a complement to process mining and task mining: **press_or_analyst**. The Trace Register, Worked Paths
  and the Dwell and Rework Assay are process-mining capabilities over Meridian's own governed record, not
  vendor-product features.
