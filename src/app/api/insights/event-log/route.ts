import { handleError, json } from "@/app/api/_lib/http";
import { ValidationError } from "@/core/errors";
import { getMeridian } from "@/core/runtime";
import { buildEventLog } from "@/insights/event-log";
import { toXes } from "@/insights/xes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RegisterFormat = "json" | "xes";

/** `?format=` — absent or empty means json; anything other than json or xes is a 400, decided before the store is read. */
function parseFormat(raw: string | null): RegisterFormat {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "json") return "json";
  if (value === "xes") return "xes";
  throw new ValidationError('format must be "json" or "xes"', [{ path: "format", message: "unsupported format" }]);
}

/**
 * GET /api/insights/event-log[?format=json|xes][&inline=1] — the Trace Register: one event per step-level ledger row,
 * ordered by ledger sequence. `json` returns the EventLog; `xes` returns it as an XES document. Served as a download
 * unless `?inline=1`. The XES is structurally checked by tests, not validated against the official schema.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    const format = parseFormat(url.searchParams.get("format"));
    const inline = url.searchParams.get("inline") === "1";
    const meridian = getMeridian();
    const [claims, events, charter] = await Promise.all([meridian.listClaims(), meridian.listAudit(), meridian.getCharter()]);
    const log = buildEventLog(claims, events, charter);
    const disposition = (filename: string): Record<string, string> => (inline ? {} : { "Content-Disposition": `attachment; filename="${filename}"` });
    if (format === "json") return json(log, { headers: disposition("meridian-trace-register.json") });
    return new Response(toXes(log), {
      status: 200,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...disposition("meridian-trace-register.xes"),
      },
    });
  } catch (err) {
    return handleError(err);
  }
}
