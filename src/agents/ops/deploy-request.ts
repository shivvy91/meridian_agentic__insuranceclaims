/**
 * Request body for POST /api/ops/deploy (read with `readJson(req, DeployRequestSchema)`). Lives here, not in
 * the route file, because Next.js route modules may only export HTTP handlers and segment config.
 */
import { z } from "zod";
import { ValidationError, toValidationIssues } from "@/core/errors";

export const MAX_DEPLOY_REASON = 500;

export const DeployRequestSchema = z.object({
  target: z.enum(["preview", "production"], { message: 'target must be "preview" or "production"' }),
  reason: z.string({ message: "reason is required" }).trim().min(1, "reason is required").max(MAX_DEPLOY_REASON, `reason must be at most ${MAX_DEPLOY_REASON} characters`),
});

export type DeployRequestBody = z.infer<typeof DeployRequestSchema>;

/** Validates an already-parsed JSON body; throws ValidationError (→ HTTP 400) with field issues. */
export function parseDeployRequest(body: unknown): DeployRequestBody {
  const parsed = DeployRequestSchema.safeParse(body);
  if (!parsed.success) throw new ValidationError("Invalid deploy request", toValidationIssues(parsed.error.issues));
  return parsed.data;
}
