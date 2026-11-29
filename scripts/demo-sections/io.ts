/**
 * Terminal output contract for the demo's process-insight sections.
 *
 * Each work package exports `export const demoSection: DemoSection` from scripts/demo-sections/<name>.ts and
 * prints only through the DemoIo it is given, so scripts/demo.ts, scripts/cohort.ts and tests all drive the same
 * code: the scripts pass `createDemoIo()` (stdout, colour on a TTY), tests pass a `write` that captures lines.
 *
 * The look matches scripts/demo.ts: "▸ Title" section headings, two-space indented lines, tables with a bold header
 * and a dim rule. Column widths ignore ANSI colour codes.
 */
import type { MeridianService } from "@/core/service";

export interface DemoIo {
  /** A section heading (preceded by a blank line). */
  section(title: string): void;
  /** One indented line of text. */
  line(text: string): void;
  /** An aligned table; `rightAligned` holds the zero-based column indexes to right-align (numbers). */
  table(headers: string[], rows: string[][], rightAligned?: ReadonlySet<number>): void;
  /** Dim styling for secondary text (returns the string unchanged when colour is off). */
  dim(s: string): string;
}

/** `args` are the script's command-line arguments (e.g. ["--export=out", "--seed=7"]); a section reads only its own flags. */
export type DemoSection = (meridian: MeridianService, io: DemoIo, args: readonly string[]) => Promise<void>;

export interface DemoIoOptions {
  /** Receives each output line without a trailing newline (default: console.log). */
  write?: (line: string) => void;
  /** ANSI colour; defaults to on only for an interactive stdout without NO_COLOR. */
  color?: boolean;
}

const ANSI = /\x1b\[[0-9;]*m/g;
const visibleLength = (s: string) => s.replace(ANSI, "").length;

function pad(s: string, width: number, align: "left" | "right"): string {
  const gap = " ".repeat(Math.max(0, width - visibleLength(s)));
  return align === "left" ? s + gap : gap + s;
}

export function createDemoIo(opts: DemoIoOptions = {}): DemoIo {
  const write = opts.write ?? ((line: string) => console.log(line));
  const color = opts.color ?? (process.stdout.isTTY === true && !process.env.NO_COLOR);
  const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = paint("1");
  const dim = paint("2");
  const cyan = paint("36");

  return {
    section(title) {
      write("");
      write(`${bold(cyan("▸"))} ${bold(title)}`);
    },
    line(text) {
      write(`  ${text}`);
    },
    table(headers, rows, rightAligned = new Set<number>()) {
      const columns = Math.max(headers.length, ...rows.map((r) => r.length));
      const cell = (cells: readonly string[], i: number) => cells[i] ?? "";
      const widths = Array.from({ length: columns }, (_, i) => Math.max(visibleLength(cell(headers, i)), ...rows.map((r) => visibleLength(cell(r, i)))));
      const render = (cells: readonly string[]) =>
        `  ${widths.map((w, i) => pad(cell(cells, i), w, rightAligned.has(i) ? "right" : "left")).join("  ")}`.trimEnd();
      write(bold(render(headers)));
      write(dim(`  ${widths.map((w) => "─".repeat(w)).join("  ")}`));
      for (const r of rows) write(render(r));
    },
    dim,
  };
}

/** Value of a `--name=value` flag in `args` (the last one wins); undefined when absent or empty. */
export function flagValue(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = [...args].reverse().find((a) => a.startsWith(prefix));
  const value = hit?.slice(prefix.length).trim();
  return value ? value : undefined;
}
