/**
 * scripts/demo-sections/io.ts — the terminal contract every demo section prints through. Tests capture lines with
 * `write`, exactly as a package's demo-section test would.
 */
import { describe, expect, it } from "vitest";
import { createDemoIo, flagValue } from "../../scripts/demo-sections/io";

function capture(color = false) {
  const lines: string[] = [];
  return { lines, io: createDemoIo({ write: (l) => lines.push(l), color }) };
}

describe("createDemoIo", () => {
  it("prints a section heading after a blank line and indents plain lines", () => {
    const { lines, io } = capture();
    io.section("Worked Paths");
    io.line("12 cases, 3 variants");
    expect(lines).toEqual(["", "▸ Worked Paths", "  12 cases, 3 variants"]);
  });

  it("aligns table columns, right-aligning the requested ones", () => {
    const { lines, io } = capture();
    io.table(
      ["Path", "Claims", "Median"],
      [
        ["intake>verify", "4 of 12", "2d"],
        ["intake", "10 of 12", "11d"],
      ],
      new Set([1, 2]),
    );
    expect(lines).toEqual(["  Path             Claims  Median", "  ─────────────  ────────  ──────", "  intake>verify   4 of 12      2d", "  intake         10 of 12     11d"]);
  });

  it("left-aligns everything by default and tolerates ragged rows", () => {
    const { lines, io } = capture();
    io.table(["A", "B"], [["1"], ["22", "x", "extra"]]);
    expect(lines).toEqual(["  A   B", "  ──  ─  ─────", "  1", "  22  x  extra"]);
  });

  it("prints only the header and rule for an empty table", () => {
    const { lines, io } = capture();
    io.table(["Check", "Status"], []);
    expect(lines).toEqual(["  Check  Status", "  ─────  ──────"]);
  });

  it("dim() is the identity without colour and wraps in ANSI with it", () => {
    expect(capture(false).io.dim("note")).toBe("note");
    expect(capture(true).io.dim("note")).toBe("\x1b[2mnote\x1b[0m");
  });

  it("ignores ANSI codes when measuring column widths", () => {
    const { lines, io } = capture(true);
    io.table(["Step", "n"], [[io.dim("grade"), "3"], ["human_review", "12"]], new Set([1]));
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    expect(lines.map(strip)).toEqual(["  Step           n", "  ────────────  ──", "  grade          3", "  human_review  12"]);
  });

  it("writes to stdout by default without throwing", () => {
    expect(() => createDemoIo().dim("x")).not.toThrow();
  });
});

describe("flagValue", () => {
  it("reads --name=value, last one wins", () => {
    expect(flagValue(["--keep", "--export=out", "--seed=7"], "export")).toBe("out");
    expect(flagValue(["--seed=7", "--seed=11"], "seed")).toBe("11");
  });

  it("is undefined when the flag is absent, bare or empty", () => {
    expect(flagValue([], "export")).toBeUndefined();
    expect(flagValue(["--export"], "export")).toBeUndefined();
    expect(flagValue(["--export="], "export")).toBeUndefined();
    expect(flagValue(["--exporter=x"], "export")).toBeUndefined();
  });
});
