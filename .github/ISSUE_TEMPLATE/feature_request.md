---
name: Feature request
about: Propose a new capability, agent, control, integration or regulatory profile
title: "feat: <short description>"
labels: enhancement
assignees: ""
---

<!-- Use synthetic examples only. Never include real claimant data or credentials. -->

## Problem

What claim-handling, governance or developer problem does this solve? Who is affected (adjuster, SIU, governance
lead, examiner, developer)?

## Proposal

What should Meridian do? Where would it live (agent, step, Process Charter control, integration, dashboard page, API)?

## Governance and safety impact

- Does this change what the model can decide, or the straight-through routing policy? If yes, how does code stay
  in control of the numbers?
- Does it add or change a Process Charter control, an MDL-902 clock, or a regulatory profile? Cite the source (and note if
  it needs legal review).
- Does it add a new external system, data flow, or personal data in the ledger?
- Does it need an ADR (`docs/adr/`)?

## How we would know it works

Tests, eval cases (`evals/`), or demo evidence (audit events, findings, letters) that would show the feature behaves
correctly — including the failure or fallback path.

## Alternatives considered

Other approaches and why this one is preferable.
