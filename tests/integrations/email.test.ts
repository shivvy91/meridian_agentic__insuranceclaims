import { describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import type { EmailMessage } from "@/core/integrations";
import { EmailDeliveryError, RESEND_API_URL, buildResendPayload, createEmailSender, createOutboxSender, createResendSender, listOutbox, type FetchLike } from "@/integrations/email";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "re_test_SECRET_key_1234567890";

const message: EmailMessage = {
  to: "dana.whitfield@example.com",
  from: "Meridian Mutual Claims <claims@meridian-mutual.example>",
  replyTo: "claims@meridian-mutual.example",
  subject: "We received your claim CLM-2026-000001",
  html: "<p>Hello</p>",
  text: "Hello",
  claimId: "CLM-2026-000001",
  kind: "acknowledgment",
};

function freshDb() {
  return getDatabase(mkdtempSync(join(tmpdir(), "meridian-email-test-")));
}

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call: Call = { url, init, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string> };
    calls.push(call);
    return respond(call);
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("outbox (mock) sender", () => {
  it("persists the full message in the outbox collection and returns an outbox id", async () => {
    const db = freshDb();
    const sender = createOutboxSender(db, { now: () => new Date("2026-11-29T12:00:00.000Z") });
    expect(sender.mode).toBe("mock");
    const result = await sender.send(message);
    expect(result).toMatchObject({ provider: "outbox", mode: "mock", acceptedAt: "2026-11-29T12:00:00.000Z" });
    expect(result.messageId).toMatch(/^outbox_/);

    const [stored] = await listOutbox(db, message.claimId);
    expect(stored).toMatchObject({ id: result.messageId, to: message.to, subject: message.subject, html: message.html, text: message.text, kind: "acknowledgment", replyTo: message.replyTo });
    expect(await listOutbox(db, "CLM-OTHER")).toEqual([]);
  });

  it("survives a reload from disk (write-through persistence)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-email-persist-"));
    await createOutboxSender(getDatabase(dir)).send(message);
    const raw = (await import("node:fs")).readFileSync(join(dir, "outbox.json"), "utf8");
    expect(JSON.parse(raw)).toHaveLength(1);
  });
});

describe("createEmailSender", () => {
  const base = loadConfig();
  const withEmail = (email: Partial<AppConfig["email"]>): AppConfig => ({ ...base, email: { ...base.email, ...email } });

  it("defaults to the outbox when email is not live", () => {
    expect(createEmailSender(withEmail({ live: false, resendApiKey: KEY }), freshDb()).mode).toBe("mock");
  });

  it("uses Resend only when live and a key is present", () => {
    expect(createEmailSender(withEmail({ live: true, resendApiKey: KEY }), freshDb()).mode).toBe("live");
    expect(createEmailSender(withEmail({ live: true, resendApiKey: undefined }), freshDb()).mode).toBe("mock");
  });
});

describe("Resend (live) sender", () => {
  it("POSTs the documented JSON with a Bearer key and returns the provider id", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, { id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c" }));
    const sender = createResendSender({ apiKey: KEY, fetch, now: () => new Date("2026-11-29T12:00:00.000Z") });
    const result = await sender.send(message);

    expect(result).toEqual({ provider: "resend", messageId: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", acceptedAt: "2026-11-29T12:00:00.000Z", mode: "live" });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe(RESEND_API_URL);
    expect(call.init.method).toBe("POST");
    expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toMatchObject({ from: message.from, to: [message.to], subject: message.subject, html: message.html, text: message.text, reply_to: message.replyTo });
    expect(call.body.tags).toEqual([
      { name: "claim_id", value: "CLM-2026-000001" },
      { name: "kind", value: "acknowledgment" },
    ]);
  });

  it("honors redirectAllTo and marks the subject with the original recipient", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, { id: "msg_1" }));
    await createResendSender({ apiKey: KEY, fetch, redirectAllTo: "demo-inbox@example.org" }).send(message);
    expect(calls[0].body.to).toEqual(["demo-inbox@example.org"]);
    expect(calls[0].body.subject).toBe(`[redirected from ${message.to}] ${message.subject}`);
  });

  it("falls back to the configured sender and strips header line breaks", () => {
    const payload = buildResendPayload({ ...message, from: "", subject: "Hello\r\nBcc: victim@example.com" }, { defaultFrom: "Claims <claims@x.example>" });
    expect(payload.from).toBe("Claims <claims@x.example>");
    expect(payload.subject).not.toMatch(/[\r\n]/);
  });

  it("maps provider errors without leaking the API key", async () => {
    const { fetch } = fakeFetch(() => json(403, { statusCode: 403, name: "invalid_api_key", message: `API key ${KEY} is invalid` }));
    const sender = createResendSender({ apiKey: KEY, fetch });
    const err = await sender.send(message).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmailDeliveryError);
    const e = err as EmailDeliveryError;
    expect(e.status).toBe(403);
    expect(e.providerCode).toBe("invalid_api_key");
    expect(e.retryable).toBe(false);
    expect(e.message).toContain("authentication failed");
    expect(e.message).not.toContain(KEY);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  it("flags rate limits and server errors as retryable", async () => {
    for (const status of [429, 503]) {
      const { fetch } = fakeFetch(() => json(status, { name: "rate_limit_exceeded", message: "slow down" }));
      const e = (await createResendSender({ apiKey: KEY, fetch }).send(message).catch((x: unknown) => x)) as EmailDeliveryError;
      expect(e).toBeInstanceOf(EmailDeliveryError);
      expect(e.retryable).toBe(true);
    }
  });

  it("wraps network failures and handles non-JSON error bodies", async () => {
    const network: FetchLike = async () => {
      throw new TypeError(`fetch failed (Authorization: Bearer ${KEY})`);
    };
    const netErr = (await createResendSender({ apiKey: KEY, fetch: network }).send(message).catch((x: unknown) => x)) as EmailDeliveryError;
    expect(netErr).toBeInstanceOf(EmailDeliveryError);
    expect(netErr.retryable).toBe(true);
    expect(netErr.message).not.toContain(KEY);

    const { fetch } = fakeFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    const htmlErr = (await createResendSender({ apiKey: KEY, fetch }).send(message).catch((x: unknown) => x)) as EmailDeliveryError;
    expect(htmlErr.status).toBe(502);
    expect(htmlErr.message).toContain("HTTP 502");
  });

  it("rejects a success response without a message id", async () => {
    const { fetch } = fakeFetch(() => json(200, {}));
    await expect(createResendSender({ apiKey: KEY, fetch }).send(message)).rejects.toThrow(/no message id/);
  });

  it("refuses to construct without a key", () => {
    expect(() => createResendSender({ apiKey: "  " })).toThrow(/RESEND_API_KEY/);
  });
});
