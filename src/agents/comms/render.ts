/**
 * Letter document model → plain text and self-contained HTML.
 *
 * Templates build a LetterDoc (headings, paragraphs, lists, fact tables, quotes); both renderings come from
 * the same model so the text and HTML versions of a letter always say the same thing. Every interpolated
 * value is escaped in HTML (claimant-supplied text is untrusted). The HTML uses inline styles only, no
 * external assets, table layout for email clients, semantic headings, `lang`, and AA-contrast colors.
 */
import type { InsurerProfile } from "@/core/config";

export interface FactRow {
  label: string;
  value: string;
  /** Emphasize the row (e.g. the approved amount). */
  strong?: boolean;
}

export interface ListItem {
  text: string;
  /** Secondary line under the item (instructions, or why it is needed). */
  detail?: string;
}

export type Block =
  | { type: "paragraph"; text: string }
  | { type: "list"; items: ListItem[]; ordered?: boolean }
  | { type: "facts"; label: string; rows: FactRow[] }
  | { type: "quote"; text: string; caption?: string }
  | { type: "notice"; text: string };

export interface LetterSection {
  heading: string;
  blocks: Block[];
}

export interface LetterDoc {
  subject: string;
  /** Visible headline (h1). */
  title: string;
  /** Inbox preview text (hidden in the body). */
  preheader: string;
  /** Formatted letter date. */
  date: string;
  reference: FactRow[];
  greeting: string;
  opening: string;
  sections: LetterSection[];
  /** Final sentence before the sign-off. */
  closingNote: string;
  regulatoryRefs: string[];
  /** The reader is a third-party claimant, not our insured: the footer does not refer them to "your policy". */
  thirdPartyClaimant?: boolean;
}

/* ───────────────────────────── Escaping ───────────────────────────── */

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c] ?? c);
}

/** Only http(s) URLs become links; anything else (javascript:, data:, …) renders as plain text. */
export function safeHttpUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function telHref(phone: string): string {
  return `tel:${phone.replace(/[^\d+]/g, "")}`;
}

function shortRefs(refs: string[]): string {
  const sections = refs.map((r) => r.replace(/^NAIC MDL-902\s*/, "")).filter(Boolean);
  return sections.length ? `NAIC MDL-902 ${sections.join(", ")}` : "";
}

/* ───────────────────────────── Shared copy ───────────────────────────── */

function signatureLines(insurer: InsurerProfile): string[] {
  return [
    "Claims Desk",
    insurer.name,
    `Phone: ${insurer.claimsPhone} · Email: ${insurer.claimsEmail}`,
    `Hours: ${insurer.claimsHours}`,
    insurer.mailingAddress,
    insurer.website,
  ];
}

function footerLines(doc: LetterDoc, insurer: InsurerProfile): string[] {
  const refs = shortRefs(doc.regulatoryRefs);
  return [
    "Please keep this letter for your records. A copy is kept in your claim file.",
    doc.thirdPartyClaimant ? "This letter is not legal advice." : "This letter is not legal advice. Your policy documents describe your coverage in full.",
    `${insurer.name} · NAIC Company Code ${insurer.naicCompanyCode}${refs ? ` · Regulatory reference: ${refs}` : ""}`,
  ];
}

/* ───────────────────────────── Plain text ───────────────────────────── */

function textBlock(block: Block): string {
  switch (block.type) {
    case "paragraph":
      return block.text;
    case "notice":
      return block.text;
    case "quote":
      return [`  "${block.text}"`, ...(block.caption ? [`  — ${block.caption}`] : [])].join("\n");
    case "list":
      return block.items.map((item, i) => `  ${block.ordered ? `${i + 1}.` : "•"} ${item.text}${item.detail ? `\n     ${item.detail}` : ""}`).join("\n");
    case "facts":
      return block.rows.map((r) => `  ${r.label}: ${r.value}`).join("\n");
  }
}

export function renderText(doc: LetterDoc, insurer: InsurerProfile): string {
  const parts: string[] = [
    [insurer.name, `NAIC Company Code ${insurer.naicCompanyCode}`, insurer.mailingAddress].join("\n"),
    doc.date,
    doc.title.toUpperCase(),
    doc.reference.map((r) => `${r.label}: ${r.value}`).join("\n"),
    doc.greeting,
    doc.opening,
  ];
  for (const section of doc.sections) {
    parts.push([section.heading.toUpperCase(), ...section.blocks.map(textBlock)].join("\n\n"));
  }
  parts.push(doc.closingNote);
  parts.push(["Sincerely,", "", ...signatureLines(insurer)].join("\n"));
  parts.push(["—", ...footerLines(doc, insurer)].join("\n"));
  return `${parts.filter((p) => p.trim() !== "").join("\n\n")}\n`;
}

/* ───────────────────────────── HTML ───────────────────────────── */

/* Umber palette and type (see src/app/globals.css). Mail clients rarely load web fonts, so both stacks fall back to system faces. */
const FONT = "Roboto,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const HEAD = "Montserrat,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const C = {
  page: "#f1f5f9",
  card: "#ffffff",
  ink: "#4f453c",
  muted: "#785f48",
  brand: "#593b18",
  brandText: "#ffffff",
  brandMuted: "#d3d2d7",
  rule: "#d3d2d7",
  panel: "#f1f5f9",
  notice: "#f8f0e2",
  noticeRule: "#9a6a1c",
};
const P = `margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:1.55;color:${C.ink};`;

function htmlFacts(label: string, rows: FactRow[]): string {
  const body = rows
    .map(
      (r) =>
        `<tr><th scope="row" style="text-align:left;vertical-align:top;width:42%;padding:6px 12px 6px 0;font-family:${FONT};font-size:14px;font-weight:600;color:${C.muted};">${escapeHtml(r.label)}</th>` +
        `<td style="vertical-align:top;padding:6px 0;font-family:${FONT};font-size:15px;color:${C.ink};${r.strong ? "font-weight:700;" : ""}">${escapeHtml(r.value)}</td></tr>`,
    )
    .join("");
  // The wrapper is presentational; the inner table is the data table (row headers keep their semantics).
  return (
    `<div style="margin:0 0 16px;padding:12px 16px;background:${C.panel};border-radius:4px;">` +
    `<table aria-label="${escapeHtml(label)}" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;"><tbody>${body}</tbody></table>` +
    `</div>`
  );
}

function htmlBlock(block: Block): string {
  switch (block.type) {
    case "paragraph":
      return `<p style="${P}">${escapeHtml(block.text)}</p>`;
    case "notice":
      return `<p style="${P}padding:12px 16px;background:${C.notice};border-left:4px solid ${C.noticeRule};border-radius:4px;">${escapeHtml(block.text)}</p>`;
    case "quote":
      return (
        `<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:4px solid ${C.brand};background:${C.panel};font-family:${FONT};font-size:16px;line-height:1.5;color:${C.ink};">` +
        `<p style="margin:0;font-weight:600;">&ldquo;${escapeHtml(block.text)}&rdquo;</p>` +
        (block.caption ? `<p style="margin:8px 0 0;font-size:14px;color:${C.muted};">${escapeHtml(block.caption)}</p>` : "") +
        `</blockquote>`
      );
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      const items = block.items
        .map((i) => `<li style="margin:0 0 10px;">${escapeHtml(i.text)}${i.detail ? `<br><span style="font-size:15px;color:${C.muted};">${escapeHtml(i.detail)}</span>` : ""}</li>`)
        .join("");
      return `<${tag} style="margin:0 0 16px;padding-left:24px;font-family:${FONT};font-size:16px;line-height:1.5;color:${C.ink};">${items}</${tag}>`;
    }
    case "facts":
      return htmlFacts(block.label, block.rows);
  }
}

function htmlSignature(insurer: InsurerProfile): string {
  const site = safeHttpUrl(insurer.website);
  const link = (href: string, text: string) => `<a href="${escapeHtml(href)}" style="color:${C.brand};text-decoration:underline;">${escapeHtml(text)}</a>`;
  return (
    `<p style="${P}margin-bottom:4px;font-weight:700;">Claims Desk</p>` +
    `<p style="${P}margin-bottom:12px;">${escapeHtml(insurer.name)}</p>` +
    `<p style="${P}margin-bottom:4px;font-size:15px;">Phone: ${link(telHref(insurer.claimsPhone), insurer.claimsPhone)} · Email: ${link(`mailto:${insurer.claimsEmail}`, insurer.claimsEmail)}</p>` +
    `<p style="${P}margin-bottom:4px;font-size:15px;">Hours: ${escapeHtml(insurer.claimsHours)}</p>` +
    `<p style="${P}margin-bottom:4px;font-size:15px;">${escapeHtml(insurer.mailingAddress)}</p>` +
    `<p style="${P}font-size:15px;">${site ? link(site, insurer.website) : escapeHtml(insurer.website)}</p>`
  );
}

export function renderHtml(doc: LetterDoc, insurer: InsurerProfile): string {
  const sections = doc.sections
    .map(
      (s) =>
        `<h2 style="margin:28px 0 12px;font-family:${HEAD};font-weight:600;font-size:18px;line-height:1.3;color:${C.brand};">${escapeHtml(s.heading)}</h2>` +
        s.blocks.map(htmlBlock).join(""),
    )
    .join("");
  const footer = footerLines(doc, insurer)
    .map((line) => `<p style="margin:0 0 6px;font-family:${FONT};font-size:13px;line-height:1.5;color:${C.muted};">${escapeHtml(line)}</p>`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(doc.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;" aria-hidden="true">${escapeHtml(doc.preheader)}</div>
<div role="article" aria-roledescription="email" aria-label="${escapeHtml(doc.subject)}" lang="en">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};border-collapse:collapse;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:${C.card};border:1px solid ${C.rule};border-radius:4px;border-collapse:separate;">
<tr><td style="background:${C.brand};padding:20px 28px;border-radius:4px 4px 0 0;">
<p style="margin:0;font-family:${HEAD};font-size:18px;font-weight:700;line-height:1.3;color:${C.brandText};">${escapeHtml(insurer.name)}</p>
<p style="margin:4px 0 0;font-family:${FONT};font-size:13px;line-height:1.4;color:${C.brandMuted};">NAIC Company Code ${escapeHtml(insurer.naicCompanyCode)} · ${escapeHtml(insurer.mailingAddress)}</p>
</td></tr>
<tr><td style="padding:28px;">
<p style="margin:0 0 8px;font-family:${FONT};font-size:14px;color:${C.muted};">${escapeHtml(doc.date)}</p>
<h1 style="margin:0 0 20px;font-family:${FONT};font-size:24px;line-height:1.25;color:${C.ink};">${escapeHtml(doc.title)}</h1>
${htmlFacts("Claim reference", doc.reference)}
<p style="${P}">${escapeHtml(doc.greeting)}</p>
<p style="${P}">${escapeHtml(doc.opening)}</p>
${sections}
<p style="${P}margin-top:28px;">${escapeHtml(doc.closingNote)}</p>
<p style="${P}">Sincerely,</p>
${htmlSignature(insurer)}
</td></tr>
<tr><td style="padding:16px 28px 24px;border-top:1px solid ${C.rule};">
${footer}
</td></tr>
</table>
</td></tr>
</table>
</div>
</body>
</html>
`;
}
