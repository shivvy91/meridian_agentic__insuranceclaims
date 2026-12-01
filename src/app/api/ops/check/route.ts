/**
 * Ops health check.
 *   GET            → the latest stored report. With none stored it runs a first one, except on a production deployment,
 *                    where it answers { report: null, fresh: false }: an anonymous read never writes there (a check
 *                    stores a report and appends an `ops.check` ledger event).
 *   GET ?fresh=1   → runs a new check (admin-guarded, like POST)
 *   POST           → runs a new check (admin-guarded) — a fresh passing check gates production deploys
 */
import { latestOpsReport } from "@/agents/ops";
import { isProductionDeployment, json, requireAdmin } from "@/app/api/_lib/http";
import { loadConfig } from "@/core/config";
import { getDatabase } from "@/core/db";
import { getMeridian } from "@/core/runtime";
import { opsErrorResponse } from "../_lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function wantsFresh(req: Request): boolean {
  const value = new URL(req.url).searchParams.get("fresh");
  return value !== null && value !== "0" && value.toLowerCase() !== "false";
}

async function runFresh(status: number): Promise<Response> {
  const report = await getMeridian().runOpsCheck();
  return json({ report, fresh: true }, { status });
}

export async function GET(req: Request): Promise<Response> {
  try {
    if (wantsFresh(req)) {
      const denied = requireAdmin(req);
      if (denied) return denied;
      return await runFresh(200);
    }
    // getMeridian() serves the store at loadConfig().dataDir; getDatabase caches per dir, so this is the same db.
    const stored = await latestOpsReport(getDatabase(loadConfig().dataDir));
    if (stored) return json({ report: stored, fresh: false });
    if (isProductionDeployment()) return json({ report: null, fresh: false });
    return await runFresh(200);
  } catch (err) {
    return opsErrorResponse(err);
  }
}

export async function POST(req: Request): Promise<Response> {
  const denied = requireAdmin(req);
  if (denied) return denied;
  try {
    return await runFresh(201);
  } catch (err) {
    return opsErrorResponse(err);
  }
}
