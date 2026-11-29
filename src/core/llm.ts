/**
 * Claude client for all AI agents.
 *
 * - Structured outputs: `client.beta.messages.parse` + `betaZodOutputFormat(schema)` → validated `parsed_output`.
 * - Refusal handling: server-side fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`)
 *   is on by default (disable with ANTHROPIC_SERVER_FALLBACK=false). A final `stop_reason: "refusal"`
 *   still falls back to the agent's deterministic simulation, and the fallback reason is recorded.
 * - Model: ANTHROPIC_MODEL if set; otherwise the newest Opus-family model returned by the Models API
 *   (falls back to the newest model overall). Nothing model-specific is hard-coded.
 * - Effort: set explicitly per request (the newest models default to "medium").
 * - Simulated mode (no API key, or MERIDIAN_LLM_MODE=simulated): every call runs `simulate()`.
 *   The POC is fully runnable offline; with a key, the same agents reason with Claude.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { LlmClient, LlmRequest, LlmResult } from "./agent";
import type { AppConfig } from "./config";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

class SimulatedLlm implements LlmClient {
  readonly mode = "simulated" as const;
  constructor(private readonly reason: string) {}

  async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    const t0 = performance.now();
    const data = await req.simulate();
    return { data, mode: "simulated", fallbackReason: this.reason, latencyMs: Math.round(performance.now() - t0) };
  }

  async modelId(): Promise<string | undefined> {
    return undefined;
  }
}

class ClaudeLlm implements LlmClient {
  readonly mode = "llm" as const;
  private readonly client: Anthropic;
  private modelPromise: Promise<string> | null = null;
  private fallbackSupported: boolean;

  constructor(private readonly config: AppConfig) {
    this.client = new Anthropic({ timeout: 120_000, maxRetries: 2 });
    this.fallbackSupported = config.llm.serverFallback;
  }

  modelId(): Promise<string | undefined> {
    return this.resolveModel().catch(() => undefined);
  }

  private resolveModel(): Promise<string> {
    if (this.config.llm.model) return Promise.resolve(this.config.llm.model);
    this.modelPromise ??= (async () => {
      const models: { id: string; created_at: string }[] = [];
      for await (const m of this.client.models.list()) models.push({ id: m.id, created_at: m.created_at });
      if (models.length === 0) throw new Error("Models API returned no models");
      const newest = (xs: typeof models) => [...xs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      return (newest(models.filter((m) => /opus/i.test(m.id))) ?? newest(models)).id;
    })().catch((err) => {
      this.modelPromise = null; // allow retry on next call
      throw err;
    });
    return this.modelPromise;
  }

  async generate<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    const t0 = performance.now();
    const simulateWith = async (reason: string, model?: string): Promise<LlmResult<T>> => ({
      data: await req.simulate(),
      mode: "simulated",
      model,
      fallbackReason: reason,
      latencyMs: Math.round(performance.now() - t0),
    });

    let model: string;
    try {
      model = await this.resolveModel();
    } catch (err) {
      return simulateWith(`model_discovery_failed:${errorTag(err)}`);
    }

    const call = (withFallback: boolean) =>
      this.client.beta.messages.parse({
        model,
        max_tokens: req.maxTokens ?? 16000,
        ...(withFallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: req.prompt }],
        output_config: { effort: req.effort ?? "medium", format: betaZodOutputFormat(req.schema) },
      });

    try {
      let response;
      try {
        response = await call(this.fallbackSupported);
      } catch (err) {
        // If this model/platform rejects the fallback parameter, retry once without it and remember.
        if (this.fallbackSupported && err instanceof Anthropic.BadRequestError && /fallback/i.test(err.message)) {
          this.fallbackSupported = false;
          response = await call(false);
        } else {
          throw err;
        }
      }

      const usage = {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? undefined,
      };
      const servedByFallbackModel = (response.usage.iterations ?? []).some((it) => it.type === "fallback_message");

      if (response.stop_reason === "refusal") {
        const category = response.stop_details?.category ?? "unspecified";
        return { ...(await simulateWith(`refusal:${category}`, response.model)), usage };
      }
      if (response.stop_reason === "max_tokens") {
        return { ...(await simulateWith("max_tokens", response.model)), usage };
      }
      const parsed = response.parsed_output;
      if (parsed === null || parsed === undefined) {
        return { ...(await simulateWith("unparseable_output", response.model)), usage };
      }
      const checked = req.schema.safeParse(parsed);
      if (!checked.success) {
        return { ...(await simulateWith("schema_validation_failed", response.model)), usage };
      }
      return {
        data: checked.data,
        mode: "llm",
        model: response.model,
        usage,
        servedByFallbackModel,
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      return simulateWith(`api_error:${errorTag(err)}`, model);
    }
  }
}

function errorTag(err: unknown): string {
  if (err instanceof Anthropic.APIError) return String(err.status ?? "network");
  if (err instanceof Error) return err.name;
  return "unknown";
}

export function createLlmClient(config: AppConfig): LlmClient {
  if (config.llm.mode === "simulated") return new SimulatedLlm("simulated_mode");
  return new ClaudeLlm(config);
}
