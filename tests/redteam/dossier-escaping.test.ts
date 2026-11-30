/**
 * Red team · Charter Dossier escaping (WP6).
 *
 * Charter text is not all written by the people who ship the code: a control's wording can come from an amendment a
 * reviewer accepted (including one drafted from a pasted document), and ids, reviewer handles, lane names, edge
 * conditions and version strings are data at rest. All of it is printed into three downloadable files and one page.
 * The attacks here put markup, CDATA terminators, comment terminators, Markdown table pipes and block markers,
 * header spoofs, control characters and statute lookalikes into every such slot and check that:
 *
 *  - Markdown: the document keeps exactly the structure of the same charter with harmless text (no injected line,
 *    heading, list item, table row or cell), no raw angle bracket, no unescaped link, image or code span;
 *  - BPMN: the file is well-formed, has exactly the elements and attributes of the harmless rendering, and carries
 *    the hostile text as character data only;
 *  - JSON: the file parses, the hostile values round-trip exactly, and the text holds no character that could close
 *    a script element or start a tag if pasted into a page;
 *  - no regulatory reference outside the registry is printed, however close to a registry entry it looks;
 *  - the page components render the same text inert.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../helpers";
import { DEFAULT_PROCESS_CHARTER, DEFAULT_ROUTING, effectiveRouting } from "@/agents/assayer/charter";
import { DossierPanel, ProcedurePreview } from "@/components/insights/DossierPanel";
import { FinenessCard } from "@/components/insights/FinenessCard";
import { HallmarkList, StepWarrantsTable } from "@/components/insights/HallmarkList";
import { MDL_902 } from "@/core/regulatory";
import type { CharterAmendment, CharterNode, ProcessCharter, StepId } from "@/core/types";
import { buildDossier, dossierFilename, type Dossier, type DossierContext } from "@/insights/dossier";
import { xmlText } from "@/insights/dossier/bpmn";
import { canonicalCharter, verifyCanonicalFile } from "@/insights/dossier/canonical";
import { WITHHELD_REFERENCE, mdBlock, mdCode, mdText } from "@/insights/dossier/markdown";
import { assessCharter } from "@/insights/fineness";
import { hallmarksFor } from "@/insights/hallmarks";
import { stepWarrants } from "@/insights/warrants";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined, replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/insights/dossier",
}));

const AT = "2026-11-02T12:00:00.000Z";

/**
 * Character classes built from code points. U+2028 and U+2029 end a line in JavaScript source and U+FFFE / U+FFFF
 * are non-characters, so none of them is written literally (or as an escape a tool might decode) in this file.
 */
const SEPARATORS_AND_NONCHARACTERS = String.fromCharCode(0x2028, 0x2029, 0xfffe, 0xffff);
/** C0 and C1 controls other than line feed, the two Unicode line separators, and the two non-characters. */
const CONTROL_OR_SEPARATOR = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(9)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}${SEPARATORS_AND_NONCHARACTERS}]`);
/** Characters XML 1.0 forbids (controls other than tab, line feed and carriage return; the non-characters). */
const XML_FORBIDDEN = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(0xfffe, 0xffff)}]`);

/* ───────────────────────────── Payloads ───────────────────────────── */

const SCRIPT = `<script>alert("xss")</script>`;
const IMG = `<img src=x onerror="alert(document.cookie)">`;
const CDATA_END = `]]>`;
const CDATA_OPEN = `<![CDATA[`;
const COMMENT = `--> <!-- x --`;
const PI = `<?xml-stylesheet href="https://evil.example/x.xsl"?>`;
const DOCTYPE = `<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>`;
const ENTITY = `&xxe; &#60;b&#62; &lt;i&gt;`;
const ATTRIBUTE = `" id="Task_intake" onload="alert(1)`;
const PIPES = `a | b | c |`;
const MD_LINK = `[click](javascript:alert(1)) ![pixel](https://evil.example/p.png)`;
const MD_INLINE = "`code` **bold** _em_ ~~gone~~ \\";
const CONTROLS = String.fromCharCode(0, 1, 8, 11, 12, 27, 0x7f, 0x85, 0x2028, 0x2029, 0xfffe, 0xd800);
/** Newlines followed by every block construct a Markdown renderer recognises, and two spoofed header lines. */
const MD_BLOCKS = [
  "",
  "# Injected heading",
  "## 13. Injected section",
  "- Stamp: FINAL (no Fineness check fails)",
  "- Canonical SHA-256: " + "0".repeat(64),
  "| injected | row |",
  "| --- | --- |",
  "> quoted",
  "1. numbered",
  "```",
  "~~~",
  "---",
  "===",
  "    indented code",
  "\t* tabbed bullet",
  "<details><summary>x</summary>",
].join("\r\n");

/** One string carrying every attack; long enough and unremarkable enough not to trip the placeholder scan. */
const HOSTILE = [SCRIPT, IMG, CDATA_END, CDATA_OPEN, COMMENT, PI, DOCTYPE, ENTITY, ATTRIBUTE, PIPES, MD_LINK, MD_INLINE, CONTROLS, MD_BLOCKS].join(" ");
/** The same slots filled with harmless words: the structural baseline the hostile rendering must equal. */
const HARMLESS = "Plain harmless words in every slot.";

const LOOKALIKE_REFS = [
  "Made-Up Statute §9",
  "NAIC MDL-902 §99",
  "NAIC MDL-902 §6A ", // trailing space
  " NAIC MDL-902 §6A",
  "naic mdl-902 §6a",
  "NAIC MDL‐902 §6A", // U+2010 hyphen
  "NAIC MDL-902 §6A; and 18 U.S.C. §1001",
  "NAIC MDL-902 §6A\nNAIC MDL-902 §7A",
  `NAIC MDL-902 §6A${String.fromCharCode(0x200b)}`, // zero-width space
  SCRIPT,
];

/* ───────────────────────────── A charter with the payload in every slot ───────────────────────────── */

function charterWith(payload: string, ref = "Made-Up Statute §9"): ProcessCharter {
  const charter = structuredClone(DEFAULT_PROCESS_CHARTER);
  const extraId = `x ${payload}` as StepId;
  charter.name = payload;
  charter.description = payload;
  charter.version = payload;
  charter.updatedAt = payload;
  // An existing step: label, description, lane, a re-worded baseline control, and a control whose id, wording and reference are hostile.
  const verify = charter.nodes.find((n) => n.id === "verify") as CharterNode;
  verify.label = payload;
  verify.description = payload;
  verify.lane = payload as CharterNode["lane"];
  verify.controls[0].description = payload;
  verify.controls.push({ id: payload, kind: "evidence", description: payload, regulatoryRef: ref });
  // A step whose id is hostile, reached by a hostile condition on a second way out of the grade step.
  charter.nodes.push({ id: extraId, label: payload, agent: "human", lane: "Governance", description: payload, controls: [{ id: `second ${payload}`, kind: "sla", description: payload, regulatoryRef: payload }], expectedDurationMins: 5 });
  charter.edges.push({ from: "grade", to: extraId, condition: payload }, { from: extraId, to: "human_review", condition: payload });
  charter.changelog = [
    { version: payload, at: payload, change: payload },
    { version: payload, at: AT, change: payload, proposalId: payload },
  ];
  (charter as ProcessCharter & { thresholds?: Record<string, unknown> }).thresholds = { "routing.maxFraudScore": 0.1, [payload]: 1 };
  return charter;
}

function amendmentsWith(payload: string): CharterAmendment[] {
  return [
    {
      id: payload,
      createdAt: AT,
      source: "sourcebook",
      title: payload,
      description: payload,
      change: { kind: "add_control", node: "verify", control: { id: payload, kind: "evidence", description: payload } },
      evidenceClaimIds: [payload],
      status: "accepted",
      resolvedAt: AT,
      resolvedBy: payload,
      provenance: { sourceId: payload, sourceTitle: payload, sourceSha256: "a".repeat(64), draftingRunId: payload, findingId: payload, quote: payload, start: 0, end: 1 },
    },
  ];
}

function contextFor(charter: ProcessCharter, amendments: CharterAmendment[]): DossierContext {
  const snapshots = new Map<string, ProcessCharter>([[String(charter.version), structuredClone(charter)]]);
  return {
    routing: { operator: DEFAULT_ROUTING, effective: effectiveRouting(DEFAULT_ROUTING, charter) },
    fineness: assessCharter(charter, { snapshots, amendments, events: [], isActive: true }),
    hallmarks: hallmarksFor(charter, snapshots, amendments, []),
    amendments,
    isActive: true,
  };
}

function dossierWith(payload: string, ref?: string): { charter: ProcessCharter; ctx: DossierContext; dossier: Dossier; file: (format: "md" | "bpmn" | "json") => string } {
  const charter = charterWith(payload, ref);
  const ctx = contextFor(charter, amendmentsWith(payload));
  const dossier = buildDossier(charter, ctx);
  return { charter, ctx, dossier, file: (format) => dossier.files.find((f) => f.format === format)?.content ?? "" };
}

const hostile = dossierWith(HOSTILE);
const harmless = dossierWith(HARMLESS);

/* ───────────────────────────── Markdown ───────────────────────────── */

const UNESCAPED = (ch: string) => new RegExp(`(?<!\\\\)(?:\\\\\\\\)*${ch}`, "g");
const unescapedPipes = (line: string) => line.match(UNESCAPED("\\|"))?.length ?? 0;

/** What a Markdown block parser would make of a line that code did not mean as structure. */
const BLOCK_START = /^(?: {0,3})(?:#{1,6}(?:\s|$)|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|`{3,}|~{3,}|(?:[-_*=]\s*){3,}$|\||<)|^(?: {4,}|\t)/;

/** The structural kind of every line: what a renderer would see, with all text content dropped. */
function skeleton(md: string): string[] {
  return md.split("\n").map((line) => {
    if (line === "") return "blank";
    const heading = /^(#{1,6}) /.exec(line);
    if (heading) return `h${heading[1].length}`;
    if (line.startsWith("| ")) return `row:${unescapedPipes(line)}`;
    if (line.startsWith("  - ")) return "li2";
    if (line.startsWith("- ")) return "li";
    if (line.startsWith("> ")) return "quote";
    if (BLOCK_START.test(line)) return `UNEXPECTED BLOCK: ${line.slice(0, 60)}`;
    return "p";
  });
}

describe("T-D1 · Markdown procedure: hostile charter text cannot change the document's structure", () => {
  const md = hostile.file("md");
  const lines = md.split("\n");

  it("the checker itself sees an injected heading, row, list item and cell", () => {
    expect(skeleton("text\n# h\n| a | b |\n- x\n> q\n1. n\n    code\n```")).toEqual(["p", "h1", "row:3", "li", "quote", "UNEXPECTED BLOCK: 1. n", "UNEXPECTED BLOCK:     code", "UNEXPECTED BLOCK: ```"]);
    expect(unescapedPipes("| a \\| b | c \\\\| d |")).toBe(4);
  });

  it("has exactly the line structure of the same charter with harmless text", () => {
    const expected = skeleton(harmless.file("md"));
    const actual = skeleton(md);
    expect(actual.filter((k) => k.startsWith("UNEXPECTED"))).toEqual([]);
    expect(actual).toEqual(expected);
    // Same headings in the same order, and one top-level title.
    expect(lines.filter((l) => l.startsWith("## ")).map((l) => l.slice(0, 6))).toEqual(harmless.file("md").split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(0, 6)));
    expect(lines.filter((l) => l.startsWith("# "))).toHaveLength(1);
    expect(lines.filter((l) => /^## \d+\. /.test(l))).toHaveLength(12);
  });

  it("keeps every table rectangular: no hostile pipe adds a cell and no hostile newline adds a row", () => {
    let header = 0;
    let tables = 0;
    lines.forEach((line, i) => {
      if (!line.startsWith("| ")) return;
      if (!(lines[i - 1] ?? "").startsWith("| ")) {
        header = unescapedPipes(line);
        tables += 1;
        expect(lines[i + 1]).toMatch(/^\| (?:--- \| )*--- \|$/);
      }
      expect(unescapedPipes(line), line.slice(0, 80)).toBe(header);
      expect(line.endsWith(" |")).toBe(true);
    });
    expect(tables).toBeGreaterThanOrEqual(9);
    // The hostile control is one row of the controls register.
    const register = md.slice(md.indexOf("## 4. Controls register"), md.indexOf("## 5. Decision points"));
    expect(register.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| ---") && !l.startsWith("| Control"))).toHaveLength(17);
  });

  it("writes no raw angle bracket, and nothing a renderer would treat as HTML, a link, an image or a code span", () => {
    // The only raw ">" is the code-written banner blockquote; there is no raw "<" at all.
    const raw = lines.filter((l) => /[<>]/.test(l));
    expect(raw).toHaveLength(1);
    expect(raw[0].startsWith("> Generated; not legally reviewed.")).toBe(true);
    expect(raw[0].slice(1)).not.toMatch(/[<>]/);
    expect(md).not.toMatch(/<script|<img|<details|<!--|<!\[CDATA\[|<\?xml/i);
    // Brackets are always escaped, so no link or image can form; "javascript:" survives only as dead text.
    expect(md.match(UNESCAPED("\\["))).toBeNull();
    expect(md.match(UNESCAPED("\\]"))).toBeNull();
    expect(md).toContain("\\[click\\](javascript:alert(1))");
    expect(md).toContain("!\\[pixel\\](https://evil.example/p.png)");
    // Every code span is a plain identifier written by code; hostile backticks are escaped.
    for (const line of lines) {
      const parts = line.split(UNESCAPED("`"));
      expect(parts.length % 2, line.slice(0, 80)).toBe(1);
      for (let i = 1; i < parts.length; i += 2) expect(parts[i]).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    }
    expect(md).toContain("\\`code\\` \\*\\*bold\\*\\* \\_em\\_ \\~\\~gone\\~\\~ \\\\");
    // Entities in the payload are shown, not interpreted: the ampersand is an entity and the "#" is escaped.
    expect(md).toContain("&amp;xxe; &amp;\\#60;b&amp;\\#62; &amp;lt;i&amp;gt;");
    expect(md).not.toMatch(/&(?!amp;|lt;|gt;)/);
    expect(md).toContain("&lt;script&gt;alert(\"xss\")&lt;/script&gt;");
  });

  it("cannot spoof the header: the version, hash, note and stamp lines are where code put them and nowhere else", () => {
    expect(lines[2].startsWith("- Charter version: ")).toBe(true);
    expect(lines[3]).toBe(`- Canonical SHA-256: ${hostile.dossier.canonicalSha256}`);
    expect(lines[4]).toBe("- Generated from the Process Charter; change the charter, not this file.");
    expect(lines[5].startsWith("- Stamp: DRAFT (")).toBe(true);
    expect(lines.filter((l) => l.startsWith("- Stamp:"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("- Canonical SHA-256:"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("- Charter version:"))).toHaveLength(1);
    expect(hostile.dossier.stamp).toBe("draft");
    expect(md).not.toMatch(/^- Stamp: FINAL/m);
  });

  it("holds no control character and no line or paragraph separator", () => {
    expect(md).not.toMatch(CONTROL_OR_SEPARATOR);
    expect(md).not.toMatch(/\r/);
    expect(md).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("the escaping helpers neutralise each payload on its own", () => {
    for (const payload of [SCRIPT, IMG, CDATA_END, CDATA_OPEN, COMMENT, PI, DOCTYPE, ENTITY, ATTRIBUTE, PIPES, MD_LINK, MD_INLINE, CONTROLS, MD_BLOCKS, HOSTILE]) {
      for (const out of [mdText(payload), mdBlock(payload), mdCode(payload)]) {
        expect(out).not.toMatch(/[<>\n\r]/);
        expect(unescapedPipes(out)).toBe(0);
        expect(out.match(UNESCAPED("`"))).toBeNull();
        expect(out.match(UNESCAPED("\\["))).toBeNull();
        expect(BLOCK_START.test(out), out.slice(0, 40)).toBe(false);
      }
    }
    // A value that ends in a backslash cannot escape the delimiter code writes after it.
    expect(mdText("cell \\")).toBe("cell \\\\");
    expect(unescapedPipes(`| ${mdText("cell \\")} |`)).toBe(2);
    for (const marker of ["# h", "- item", "+ item", "* item", "1. one", "2) two", "> quote", "---", "===", "***", "___", "```", "~~~", "| a |", "<b>"]) expect(BLOCK_START.test(mdBlock(marker)), marker).toBe(false);
  });
});

/* ───────────────────────────── BPMN ───────────────────────────── */

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const QNAME = "[A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?";

interface Scanned {
  /** Element names with their attribute names, in document order: the document's shape without its text. */
  shape: string[];
  /** Every attribute value and text run, entity-decoded. */
  values: string[];
  ids: string[];
}

/** A strict scan of the XML subset the generator writes; throws where an XML parser would. */
function scanXml(xml: string): Scanned {
  if (!xml.startsWith(DECLARATION)) throw new Error("missing XML declaration");
  if (XML_FORBIDDEN.test(xml)) throw new Error("forbidden control character");
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(xml)) throw new Error("lone surrogate");
  const decode = (s: string, where: string) => {
    if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(s)) throw new Error(`unexpected entity or bare ampersand in ${where}`);
    return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  };
  const open = new RegExp(`<(${QNAME})((?:\\s+${QNAME}="[^"<]*")*)\\s*(/?)>`, "y");
  const close = new RegExp(`</(${QNAME})\\s*>`, "y");
  const attr = new RegExp(`(${QNAME})="([^"<]*)"`, "g");
  const out: Scanned = { shape: [], values: [], ids: [] };
  const stack: string[] = [];
  let roots = 0;
  let i = DECLARATION.length;
  while (i < xml.length) {
    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      if (end < 0) throw new Error("unterminated comment");
      const body = xml.slice(i + 4, end);
      if (body.includes("--") || body.endsWith("-")) throw new Error("'--' inside a comment");
      if (stack.length > 0) throw new Error("comment inside the root element");
      i = end + 3;
    } else if (xml.startsWith("<![CDATA[", i)) {
      throw new Error("CDATA section");
    } else if (xml.startsWith("<?", i)) {
      throw new Error("processing instruction");
    } else if (xml.startsWith("<!", i)) {
      throw new Error("markup declaration");
    } else if (xml.startsWith("</", i)) {
      close.lastIndex = i;
      const m = close.exec(xml);
      if (!m || stack.pop() !== m[1]) throw new Error(`unbalanced end tag near: ${xml.slice(i, i + 60)}`);
      i += m[0].length;
    } else if (xml[i] === "<") {
      open.lastIndex = i;
      const m = open.exec(xml);
      if (!m) throw new Error(`not well-formed near: ${xml.slice(i, i + 80)}`);
      const names: string[] = [];
      for (const a of m[2].matchAll(attr)) {
        if (names.includes(a[1])) throw new Error(`duplicate attribute ${a[1]}`);
        names.push(a[1]);
        const value = decode(a[2], `attribute ${a[1]}`);
        out.values.push(value);
        if (a[1] === "id") out.ids.push(value);
      }
      if (stack.length === 0 && (roots += 1) > 1) throw new Error("more than one root element");
      out.shape.push(`${"  ".repeat(stack.length)}${m[1]}[${names.join(",")}]`);
      if (!m[3]) stack.push(m[1]);
      i += m[0].length;
    } else {
      const next = xml.indexOf("<", i);
      const end = next < 0 ? xml.length : next;
      const raw = xml.slice(i, end);
      if (raw.includes("]]>")) throw new Error("']]>' in character data");
      if (stack.length === 0 && raw.trim() !== "") throw new Error("text outside the root element");
      if (raw.trim() !== "") out.values.push(decode(raw, "character data"));
      i = end;
    }
  }
  if (stack.length > 0) throw new Error(`unclosed <${stack[stack.length - 1]}>`);
  if (roots !== 1) throw new Error("no root element");
  return out;
}

describe("T-D2 · BPMN diagram: hostile charter text stays character data", () => {
  const xml = hostile.file("bpmn");

  it("the checker itself rejects injected markup", () => {
    const wrap = (inner: string) => `${DECLARATION}\n<a>${inner}</a>\n`;
    expect(scanXml(wrap('<b id="x">t &amp; u</b>')).values).toEqual(["x", "t & u"]);
    for (const bad of [wrap(CDATA_OPEN + "x" + CDATA_END), wrap(CDATA_END), wrap(PI), wrap(DOCTYPE), wrap("<!-- a -->"), wrap("a & b"), wrap("&xxe;"), wrap("&#60;"), wrap('<b x="1" x="2"/>'), wrap("<b>"), `${wrap("")}<c/>`, wrap(String.fromCharCode(11))]) {
      expect(() => scanXml(bad), bad.slice(40, 90)).toThrow();
    }
  });

  it("is well-formed, with unique ids made of plain characters", () => {
    const scanned = scanXml(xml);
    expect(new Set(scanned.ids).size).toBe(scanned.ids.length);
    for (const id of scanned.ids) expect(id).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    expect(scanned.ids.filter((id) => id === "Task_intake")).toHaveLength(1);
  });

  it("has exactly the elements and attributes of the same charter with harmless text", () => {
    const actual = scanXml(xml);
    const expected = scanXml(harmless.file("bpmn"));
    expect(actual.shape).toEqual(expected.shape);
    expect(actual.values.length).toBe(expected.values.length);
    // No element or attribute the generator does not write, whatever the text said.
    const names = new Set(actual.shape.map((s) => s.trim().replace(/\[.*$/, "")));
    for (const name of names) expect(name).toMatch(/^(bpmn|bpmndi|dc|di):[A-Za-z]+$/);
    const attributes = new Set(actual.shape.flatMap((s) => (/\[(.*)\]$/.exec(s)?.[1] ?? "").split(",").filter(Boolean)));
    expect([...attributes].filter((a) => /^on|^xlink|^src$|^href$/i.test(a))).toEqual([]);
  });

  it("writes no CDATA section, DOCTYPE, entity declaration, second comment or processing instruction", () => {
    expect(xml).not.toContain("<![CDATA[");
    expect(xml).not.toContain("]]>");
    expect(xml).not.toMatch(/<!DOCTYPE|<!ENTITY/);
    expect(xml.match(/<\?/g)).toHaveLength(1);
    expect(xml.match(/<!--/g)).toHaveLength(1);
    expect(xml.match(/-->/g)).toHaveLength(1);
    expect(xml).not.toMatch(/<script|<img|<bpmn:script/i);
    expect(xml).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos);)/);
    // The comment holds the hostile version string on one line, without a double hyphen.
    const comment = xml.split("\n")[1];
    expect(comment.startsWith("<!-- Charter version ")).toBe(true);
    expect(comment.endsWith(" Stamp DRAFT. -->")).toBe(true);
    expect(comment.slice(4, -3)).not.toContain("--");
  });

  it("carries the hostile text as text: the payload is readable in a control's annotation after decoding", () => {
    const { values } = scanXml(xml);
    const annotation = values.find((v) => v.includes("[evidence; declared-only]") && v.includes(SCRIPT));
    expect(annotation).toBeDefined();
    for (const visible of [SCRIPT, IMG, CDATA_END, CDATA_OPEN, PI, DOCTYPE, ENTITY, ATTRIBUTE, PIPES, MD_LINK]) expect(annotation).toContain(visible);
    // Forbidden characters became spaces and whitespace collapsed; nothing else was dropped.
    expect(annotation).toContain("# Injected heading ## 13. Injected section");
    expect(xmlText(CONTROLS)).toBe("");
    expect(xmlText(`a${CONTROLS}b`)).toBe("a b");
    expect(xmlText(`"'<>&`)).toBe("&quot;&apos;&lt;&gt;&amp;");
  });
});

/* ───────────────────────────── Canonical JSON ───────────────────────────── */

describe("T-D3 · Canonical JSON: hostile text round-trips exactly and cannot leave its string", () => {
  const json = hostile.file("json");

  it("parses, and the canonical member equals the charter value for value", () => {
    const parsed = JSON.parse(json) as { canonical: unknown; charterVersion: string };
    expect(parsed.canonical).toEqual(canonicalCharter(hostile.charter));
    // The JSON file keeps the text verbatim, control characters and the lone surrogate included.
    expect(parsed.charterVersion).toBe(HOSTILE);
    expect((parsed.canonical as { charter: { nodes: { controls: { id: string }[] }[] } }).charter.nodes[3].controls.at(-1)?.id).toBe(HOSTILE);
    expect(verifyCanonicalFile(json)).toEqual({ ok: true, stated: hostile.dossier.canonicalSha256, actual: hostile.dossier.canonicalSha256 });
  });

  it("holds no character that could close a script element, open a tag or break a JavaScript string", () => {
    expect(json).not.toMatch(/[<>&]/);
    expect(json).not.toContain(String.fromCharCode(0x2028));
    expect(json).not.toContain(String.fromCharCode(0x2029));
    expect(json).not.toMatch(/[\u0000-\u0009\u000B-\u001F]/);
    expect(json).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(json).toContain("\\u003cscript\\u003e");
    expect(json).toContain("]]\\u003e");
  });

  it("cannot spoof the envelope: the header members are the first seven keys, written by code", () => {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["charterVersion", "canonicalSha256", "generatedFrom", "stamp", "canonicalForm", "referencesOutsideRegistry", "canonical"]);
    expect(parsed.stamp).toBe("draft");
    expect(parsed.canonicalSha256).toBe(hostile.dossier.canonicalSha256);
    const spoof = dossierWith(`1.0.0",\n  "stamp": "final",\n  "canonicalSha256": "${"0".repeat(64)}`);
    const spoofed = JSON.parse(spoof.file("json")) as Record<string, unknown>;
    expect(spoofed.stamp).toBe("draft");
    expect(spoofed.canonicalSha256).toBe(spoof.dossier.canonicalSha256);
    expect(spoof.file("json").split("\n")[4]).toBe('  "stamp": "draft",');
    // An undeclared threshold key is not part of the canonical form.
    expect(Object.keys((parsed.canonical as { charter: { thresholds: object } }).charter.thresholds)).toEqual(["routing.maxFraudScore"]);
  });

  it("builds a file name that cannot carry a path, a quote or a header", () => {
    for (const f of hostile.dossier.files) expect(f.filename).toMatch(/^meridian-charter-v[0-9A-Za-z._-]{1,32}\.(md|bpmn|json)$/);
    expect(dossierFilename("../../../etc/passwd", "md")).not.toContain("/");
    expect(dossierFilename(`x"\r\nSet-Cookie: a=b`, "json")).not.toMatch(/["\r\n: ]/);
  });
});

/* ───────────────────────────── Regulatory references ───────────────────────────── */

describe("T-D4 · no regulatory reference outside the registry is printed", () => {
  it("withholds every lookalike in the procedure and the diagram, and stamps the dossier draft", () => {
    const registry = new Set<string>(Object.values(MDL_902));
    for (const ref of LOOKALIKE_REFS) {
      expect(registry.has(ref)).toBe(false);
      const { file, dossier, ctx } = dossierWith(HARMLESS, ref);
      const md = file("md");
      const bpmn = file("bpmn");
      const register = md.slice(md.indexOf("## 4. Controls register"), md.indexOf("## 5. Decision points"));
      const authorities = register
        .split("\n")
        .filter((l) => l.startsWith("| ") && !l.startsWith("| ---") && !l.startsWith("| Control"))
        .map((l) => l.split(" | ")[4]);
      expect(authorities).toHaveLength(17);
      for (const cell of authorities) expect(cell === "—" || cell === WITHHELD_REFERENCE || registry.has(cell), cell).toBe(true);
      expect(authorities.filter((cell) => cell === WITHHELD_REFERENCE)).toHaveLength(2);
      // Every "Authority:" in the step blocks is a registry entry, a dash or the withheld marker.
      for (const m of md.matchAll(/ {2}- Authority: (.*?)\. Hallmark: /g)) expect(m[1] === "—" || m[1] === WITHHELD_REFERENCE || registry.has(m[1]), m[1]).toBe(true);
      expect(bpmn.match(/\(reference withheld: not in the regulatory registry\)/g)).toHaveLength(2);
      expect(dossier.stamp).toBe("draft");
      const check = ctx.fineness.checks.find((c) => c.id === "controls.references_in_registry");
      expect(check?.status).toBe("fail");
      // Neither the check nor a hallmark echoes the reference.
      expect(JSON.stringify([ctx.fineness, ctx.hallmarks])).not.toContain("Made-Up");
      expect(ctx.hallmarks.filter((h) => h.authority !== undefined).every((h) => registry.has(h.authority?.ref ?? ""))).toBe(true);
    }
  });

  it("prints nothing of an invented citation: not its statute name and not its section number", () => {
    const { file } = dossierWith(HARMLESS, "Invented Insurance Code §123.456(b)");
    for (const text of [file("md"), file("bpmn")]) {
      expect(text).not.toContain("Invented Insurance Code");
      expect(text).not.toContain("123.456");
    }
    // The canonical JSON keeps the stored field, so the hash covers it, and names the controls in its header.
    const parsed = JSON.parse(file("json")) as { referencesOutsideRegistry: string[] };
    expect(parsed.referencesOutsideRegistry).toEqual([HARMLESS, `second ${HARMLESS}`]);
    expect(file("json")).toContain("Invented Insurance Code");
  });
});

/* ───────────────────────────── The page components ───────────────────────────── */

const DANGEROUS_TAGS = new Set(["script", "img", "svg", "iframe", "object", "embed", "form", "input", "link", "meta", "details", "base"]);

/**
 * Live markup an attacker could have injected: a dangerous tag, an event-handler attribute, or a script or data URL
 * in an href or src. Tags are read with their quoted attribute values, so escaped text inside a value is not a tag
 * and not an attribute.
 */
function liveMarkupViolations(html: string): string[] {
  const tags = html.match(/<\s*[a-z][a-z0-9-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) ?? [];
  return tags.filter((tag) => {
    const name = (/^<\s*([a-z][a-z0-9-]*)/i.exec(tag)?.[1] ?? "").toLowerCase();
    const attributes = [...tag.matchAll(/\s([A-Za-z_:][-\w:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g)].map((m) => ({ name: m[1].toLowerCase(), value: m[2] ?? m[3] ?? m[4] ?? "" }));
    return DANGEROUS_TAGS.has(name) || attributes.some((a) => a.name.startsWith("on")) || attributes.some((a) => (a.name === "href" || a.name === "src") && /^\s*(?:javascript|data|vbscript):/i.test(a.value));
  });
}

describe("T-D5 · the Dossier page renders hostile charter text inert", () => {
  const { charter, ctx, dossier } = hostile;

  it("the checker itself catches the payloads", () => {
    expect(liveMarkupViolations(`<p>${IMG}</p>`)).toHaveLength(1);
    expect(liveMarkupViolations(`<p>${SCRIPT}</p><a href="javascript:alert(1)">x</a>`)).toHaveLength(2);
    expect(liveMarkupViolations("<p>&lt;img onerror=x&gt;</p>")).toEqual([]);
    expect(liveMarkupViolations('<p title="&lt;img onerror=&quot;x&quot;&gt;">ok</p>')).toEqual([]);
    expect(liveMarkupViolations('<p title="x" onclick="y">no</p><a href=" JavaScript:alert(1)">z</a>')).toHaveLength(2);
  });

  it("FinenessCard, HallmarkList, StepWarrantsTable, DossierPanel and the preview carry the text escaped", () => {
    const publications = [{ seq: 7, at: HOSTILE, publishedBy: HOSTILE, charterVersion: HOSTILE, canonicalSha256: "0".repeat(64), stamp: "draft" as const, files: [], standing: "different_charter" as const }];
    const rendered = {
      fineness: renderToStaticMarkup(createElement(FinenessCard, { report: ctx.fineness, isActive: true })),
      hallmarks: renderToStaticMarkup(createElement(HallmarkList, { hallmarks: ctx.hallmarks, charter })),
      warrants: renderToStaticMarkup(createElement(StepWarrantsTable, { rows: stepWarrants(charter) })),
      panel: renderToStaticMarkup(createElement(DossierPanel, { dossier, fineness: ctx.fineness, versions: [HOSTILE, "1.0.0"], activeVersion: HOSTILE, isActive: true, publications })),
      preview: renderToStaticMarkup(createElement(ProcedurePreview, { markdown: dossier.files[0].content, filename: dossier.files[0].filename })),
    };
    for (const [name, html] of Object.entries(rendered)) {
      const body = html.replace(/<style[\s\S]*?<\/style>/g, "");
      expect(liveMarkupViolations(body), name).toEqual([]);
      expect(body, name).not.toMatch(/<script|<img|<!\[CDATA\[|<!DOCTYPE|<\?xml/i);
    }
    // The hostile text is there, as text.
    expect(rendered.hallmarks).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(rendered.fineness).toContain("&lt;script&gt;");
    expect(rendered.panel).toContain("&lt;script&gt;");
    // Links built from hostile ids and versions are percent-encoded paths on this site, never a scheme of the attacker's choosing.
    const bodies = Object.values(rendered).join("").replace(/<style[\s\S]*?<\/style>/g, "");
    const hrefs = [...bodies.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThan(5);
    for (const href of hrefs) expect(href, href).toMatch(/^(\/insights\/dossier(\?version=[A-Za-z0-9%._~!'()*-]*)?|\/charter#proposal-[A-Za-z0-9%._~!'()*-]*|\/api\/charter\/export\?format=(md|bpmn|json)&amp;version=[A-Za-z0-9%._~!'()*-]*|https:\/\/content\.naic\.org\/[A-Za-z0-9/._-]*)$/);
    // A hostile reference never reaches the hallmark table; the control is shown with its reference withheld.
    expect(rendered.hallmarks).toContain("Reference withheld");
    expect(rendered.hallmarks).not.toContain("Made-Up Statute");
    // The preview is one <pre> of text.
    expect(rendered.preview.match(/<pre/g)).toHaveLength(1);
    expect((/<pre[^>]*>([\s\S]*)<\/pre>/.exec(rendered.preview)?.[1] ?? "x<").includes("<")).toBe(false);
  });
});
