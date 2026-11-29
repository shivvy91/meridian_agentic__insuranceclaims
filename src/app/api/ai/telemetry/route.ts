import { handleError, json } from "@/app/api/_lib/http";
import { getMeridian } from "@/core/runtime";
import { readLlmPrices, summarizeAiQuality, summarizeLlmTelemetry } from "@/core/telemetry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/ai/telemetry — LLM call telemetry (from the `llm.generate` audit events) and AI-quality signals
 * (claim files + Calibration Log). A cost estimate is included only when MERIDIAN_LLM_INPUT_USD_PER_MTOK and
 * MERIDIAN_LLM_OUTPUT_USD_PER_MTOK are set.
 */
export async function GET(): Promise<Response> {
  try {
    const svc = getMeridian();
    const [events, claims, decisions] = await Promise.all([svc.listAudit(), svc.listClaims(), svc.listCalibrations()]);
    const pricing = readLlmPrices(process.env);
    return json({
      generatedAt: new Date().toISOString(),
      telemetry: summarizeLlmTelemetry(events, { prices: pricing.prices }),
      quality: summarizeAiQuality(claims, decisions),
      pricing: { configured: pricing.prices !== null, missing: pricing.missing, invalid: pricing.invalid },
    });
  } catch (err) {
    return handleError(err);
  }
}
