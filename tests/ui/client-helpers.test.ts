import { afterEach, describe, expect, it, vi } from "vitest";
import { callApi, extractMessage } from "@/lib/api-client";
import { centsToDollarsInput, dollarsToCents, isoToDateInput, issuesByField, localDateTimeToIso } from "@/lib/forms";

describe("extractMessage", () => {
  it("prefers error, then message, then summary", () => {
    expect(extractMessage({ error: "Nope", message: "ignored" }, "fb")).toBe("Nope");
    expect(extractMessage({ message: "Loaded 5 demo claims" }, "fb")).toBe("Loaded 5 demo claims");
    expect(extractMessage({ summary: "7 pass" }, "fb")).toBe("7 pass");
  });
  it("looks inside nested report/result objects", () => {
    expect(extractMessage({ report: { summary: "All checks pass" }, fresh: true }, "fb")).toBe("All checks pass");
    expect(extractMessage({ result: { message: "ok" } }, "fb")).toBe("ok");
  });
  it("appends validation issues", () => {
    expect(extractMessage({ error: "Invalid request", issues: [{ path: "narrative", message: "required" }] }, "fb")).toBe("Invalid request (narrative: required)");
    expect(extractMessage({ error: "Invalid request: narrative: required", issues: [{ path: "narrative", message: "required" }] }, "fb")).toBe(
      "Invalid request: narrative: required",
    );
  });
  it("falls back for empty or non-object payloads", () => {
    expect(extractMessage(undefined, "Done.")).toBe("Done.");
    expect(extractMessage({ claims: [] }, "Done.")).toBe("Done.");
    expect(extractMessage("plain text", "Done.")).toBe("plain text");
  });
});

describe("callApi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs JSON (always a body) and reports the server's message", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: "Reset." }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await callApi("/api/demo/reset");
    expect(res).toMatchObject({ ok: true, status: 200, message: "Reset." });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/demo/reset");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  it("surfaces errors, 401s, and network failures as messages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Claim is closed" }), { status: 409 })));
    expect(await callApi("/x", { body: { a: 1 } })).toMatchObject({ ok: false, status: 409, message: "Claim is closed" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    expect((await callApi("/x")).message).toMatch(/Admin token/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>oops</html>", { status: 502 })));
    expect((await callApi("/x")).message).toBe("Request failed (HTTP 502).");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await callApi("/x")).toMatchObject({ ok: false, status: 0 });
  });
});

describe("form conversions", () => {
  it("parses dollars to integer cents without float error", () => {
    expect(dollarsToCents("3,180.00")).toBe(318_000);
    expect(dollarsToCents("$16200")).toBe(1_620_000);
    expect(dollarsToCents("1.005")).toBeNull();
    expect(dollarsToCents("0.29")).toBe(29);
    expect(dollarsToCents("12.5")).toBe(1_250);
    expect(dollarsToCents("")).toBeUndefined();
    expect(dollarsToCents("-5")).toBeNull();
    expect(dollarsToCents("abc")).toBeNull();
  });
  it("round-trips cents to an input value", () => {
    expect(centsToDollarsInput(318_000)).toBe("3180.00");
    expect(centsToDollarsInput(undefined)).toBe("");
  });
  it("converts dates for inputs", () => {
    expect(isoToDateInput("2026-11-27T10:00:00.000Z")).toBe("2026-11-27");
    expect(isoToDateInput("bad")).toBe("");
    expect(localDateTimeToIso("")).toBeUndefined();
    expect(localDateTimeToIso("2026-11-27T10:30")).toMatch(/^2026-11-2\dT\d\d:30:00\.000Z$/);
  });
  it("maps API issues to the first message per top-level field", () => {
    expect(
      issuesByField([
        { path: "narrative", message: "required" },
        { path: "attachments.0.name", message: "name required" },
        { path: "narrative", message: "second" },
        { path: "", message: "whole body" },
        "junk",
      ]),
    ).toEqual({ narrative: "required", attachments: "name required", _form: "whole body" });
    expect(issuesByField(undefined)).toEqual({});
  });
});
