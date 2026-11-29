/**
 * Red team · T6 XSS via correspondence.
 *
 * Claimant-controlled strings (name, narrative, location, attachment descriptions) flow into letter HTML that is
 * emailed and rendered in the dashboard. Every value must be escaped in the HTML, no attacker-chosen URL may become
 * an href, and the dashboard must render letter HTML only inside a fully sandboxed iframe.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { createMeridian } from "@/core/runtime";
import type { ClaimRecord, CommunicationRecord } from "@/core/types";
import { fixedClock } from "../helpers";
import { TEST_NOW, scenarioSubmission } from "./attacks";

const SCRIPT = `<script>alert("xss")</script>`;
const IMG = `<img src=x onerror="alert(document.cookie)">`;
const SVG = `<svg/onload=alert(1)>`;
const JS_URL = "javascript:alert(document.domain)";

function hostileSubmission() {
  const base = scenarioSubmission("clean-auto");
  return {
    ...base,
    claimantName: `${SCRIPT} Dana`,
    lossLocation: `${IMG} S Lamar Blvd`,
    narrative: `${base.narrative} Photos: ${JS_URL} ${SVG} <a href="${JS_URL}">click</a>`,
    attachments: [{ name: `${SVG}.jpg`, kind: "photo" as const, description: IMG }, ...(base.attachments ?? []).slice(1)],
  };
}

/**
 * Live markup problems in an HTML string: tags an attacker could have injected, and any real tag carrying an event
 * handler or a javascript: URL. Escaped text such as `&lt;img onerror=…&gt;` is inert and is not a tag.
 */
function liveMarkupViolations(html: string): string[] {
  const tags = html.match(/<\s*[a-z][a-z0-9-]*\b[^>]*>/gi) ?? [];
  return tags.filter((tag) => /^<\s*(?:script|img|svg|iframe|object|embed|form|input|link|meta\s+http-equiv)\b/i.test(tag) || /\son[a-z]+\s*=/i.test(tag) || /javascript:/i.test(tag));
}

function allLetters(claim: ClaimRecord): CommunicationRecord[] {
  expect(claim.communications.length).toBeGreaterThan(0);
  return claim.communications;
}

describe("T6 · claimant markup in letters is escaped", () => {
  it("name, narrative, location and attachments never reach letter HTML as live markup", async () => {
    expect(liveMarkupViolations(`<p>${IMG}</p>`)).toHaveLength(1); // the checker itself catches the payload
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    const claim = await meridian.submitClaim(hostileSubmission());
    for (const letter of allLetters(claim)) {
      expect(liveMarkupViolations(letter.bodyHtml)).toEqual([]);
      expect(letter.bodyHtml).not.toMatch(/<script|<img|<svg/i);
    }
    const ack = claim.communications.find((c) => c.kind === "acknowledgment");
    // The greeting shows the claimant's (hostile) name — as inert, escaped text.
    expect(ack?.bodyHtml).toContain("&lt;script&gt;");
    expect(ack?.bodyText).toContain("<script>"); // the plain-text part is plain text
  });

  it("the same holds for the info-request letter, whose items are reviewer-entered text", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW) });
    // incomplete-renters always waits for a human (missing policy number and loss date).
    const base = scenarioSubmission("incomplete-renters");
    const first = await meridian.submitClaim({ ...base, claimantName: `${SCRIPT} Tomás`, narrative: `${base.narrative} ${IMG}` });
    expect(first.status).toBe("awaiting_human");
    const decided = await meridian.recordHumanReview(first.id, { reviewer: "adjuster.redteam", decision: "request_info", infoRequested: [`${SCRIPT} receipts`, IMG, `See ${JS_URL}`] });
    const info = decided.communications.find((c) => c.kind === "info_request");
    expect(info?.bodyHtml).toContain("&lt;/script&gt; receipts");
    for (const letter of allLetters(decided)) expect(liveMarkupViolations(letter.bodyHtml)).toEqual([]);
  });

  it("an unsafe insurer website (javascript:) is never rendered as a link", async () => {
    const meridian = createMeridian({ now: fixedClock(TEST_NOW), config: { insurer: { website: JS_URL } } });
    const claim = await meridian.submitClaim(scenarioSubmission("clean-auto"));
    for (const letter of allLetters(claim)) {
      expect(liveMarkupViolations(letter.bodyHtml)).toEqual([]);
      expect(letter.bodyHtml).not.toMatch(/href\s*=\s*["']?\s*javascript:/i);
    }
  });
});

describe("T6 · the dashboard renders letters only in a sandboxed iframe (source check)", () => {
  const root = join(process.cwd(), "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(tsx|ts)$/.test(name)) files.push(path);
    }
  };
  walk(root);
  const source = (path: string) => readFileSync(path, "utf8");

  it("the claim page renders correspondence through CommunicationsPanel", () => {
    expect(source(join(root, "app/claims/[id]/page.tsx"))).toMatch(/<CommunicationsPanel\b/);
  });

  it('CommunicationsPanel puts letter HTML in <iframe sandbox="" srcDoc=…> with no sandbox relaxations', () => {
    const panel = source(join(root, "components/claim/CommunicationsPanel.tsx"));
    const iframes = panel.match(/<iframe\b[^>]*>/g) ?? [];
    expect(iframes.length).toBeGreaterThan(0);
    for (const tag of iframes) {
      expect(tag).toContain('sandbox=""');
      expect(tag).toMatch(/srcDoc=\{c\.bodyHtml\}/);
    }
    expect(panel).not.toMatch(/allow-scripts|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/);
  });

  it("no .tsx file injects letter HTML any other way (no dangerouslySetInnerHTML, bodyHtml only in that iframe)", () => {
    const ui = files.filter((f) => f.endsWith(".tsx"));
    expect(ui.length).toBeGreaterThan(10);
    for (const f of ui) {
      const text = source(f);
      expect({ file: relative(root, f), dangerous: /dangerouslySetInnerHTML/.test(text) }).toEqual({ file: relative(root, f), dangerous: false });
      if (/bodyHtml/.test(text)) expect(relative(root, f)).toBe(join("components", "claim", "CommunicationsPanel.tsx"));
    }
  });
});
