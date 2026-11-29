/**
 * Typed service errors. API routes map them to HTTP statuses (see src/app/api/_lib/http.ts):
 *   ValidationError → 400, NotFoundError → 404, ConflictError → 409, anything else → 500.
 * Messages are safe to show to API callers: never put secrets, stacks, or PII in them.
 */

export interface ValidationIssue {
  /** Dotted path of the offending field ("" for the whole input). */
  path: string;
  message: string;
}

export abstract class MeridianError extends Error {
  abstract readonly code: string;
  abstract readonly httpStatus: number;
}

export class ValidationError extends MeridianError {
  readonly code = "validation_error";
  readonly httpStatus = 400;
  readonly issues: ValidationIssue[];

  constructor(message: string, issues: ValidationIssue[] = []) {
    super(message);
    this.name = "ValidationError";
    this.issues = issues;
  }
}

export class NotFoundError extends MeridianError {
  readonly code = "not_found";
  readonly httpStatus = 404;

  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends MeridianError {
  readonly code = "conflict";
  readonly httpStatus = 409;

  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export function isMeridianError(err: unknown): err is MeridianError {
  return err instanceof MeridianError;
}

const MAX_ERROR_MESSAGE = 500;

/** A single-line, length-bounded message for persisting on step state. Never includes a stack trace. */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : typeof err === "string" ? err : "Unknown error";
  const oneLine = raw.replace(/\s+/g, " ").trim() || "Unknown error";
  return oneLine.length > MAX_ERROR_MESSAGE ? `${oneLine.slice(0, MAX_ERROR_MESSAGE)}…` : oneLine;
}

/** Converts Zod-style issues ({ path: PropertyKey[], message }) to our flat representation. */
export function toValidationIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): ValidationIssue[] {
  return issues.map((i) => ({ path: i.path.map((p) => String(p)).join("."), message: i.message }));
}
