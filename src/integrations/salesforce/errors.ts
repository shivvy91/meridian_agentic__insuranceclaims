/**
 * Salesforce error parsing. The REST API reports failures as an array of `{ message, errorCode, fields }`;
 * sObject create results use `{ success: false, errors: [{ statusCode, message, fields }] }`; the OAuth
 * endpoint answers `{ error, error_description }`. All shapes normalize to `SalesforceErrorItem[]`.
 */

export interface SalesforceErrorItem {
  errorCode: string;
  message: string;
  fields: string[];
}

const MAX_RAW_ERROR = 300;

export class SalesforceApiError extends Error {
  readonly status: number;
  readonly errors: SalesforceErrorItem[];
  /** e.g. "upsert Claim", "query InsurancePolicy", "OAuth token request" — never a URL with data or a token. */
  readonly operation: string;

  constructor(operation: string, status: number, errors: SalesforceErrorItem[]) {
    super(`Salesforce ${operation} failed (HTTP ${status}): ${formatSalesforceErrors(errors)}`);
    this.name = "SalesforceApiError";
    this.operation = operation;
    this.status = status;
    this.errors = errors;
  }

  /** First error code, e.g. "INVALID_SESSION_ID", "REQUIRED_FIELD_MISSING", "NOT_FOUND". */
  get errorCode(): string | undefined {
    return this.errors[0]?.errorCode;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function parseItem(v: unknown): SalesforceErrorItem | undefined {
  if (!isRecord(v)) return undefined;
  if (typeof v.message === "string") {
    const code = typeof v.errorCode === "string" ? v.errorCode : typeof v.statusCode === "string" ? v.statusCode : "UNKNOWN_ERROR";
    return { errorCode: code, message: v.message, fields: stringArray(v.fields) };
  }
  if (typeof v.error === "string") {
    return { errorCode: v.error, message: typeof v.error_description === "string" ? v.error_description : v.error, fields: [] };
  }
  return undefined;
}

/** Normalizes any Salesforce error payload (parsed JSON or raw text) to a list of errors; unknown → []. */
export function parseSalesforceErrors(body: unknown): SalesforceErrorItem[] {
  if (Array.isArray(body)) return body.map(parseItem).filter((e): e is SalesforceErrorItem => e !== undefined);
  if (isRecord(body)) {
    if (Array.isArray(body.errors)) return parseSalesforceErrors(body.errors);
    const one = parseItem(body);
    return one ? [one] : [];
  }
  if (typeof body === "string" && body.trim() !== "") {
    const text = body.replace(/\s+/g, " ").trim();
    return [{ errorCode: "UNKNOWN_ERROR", message: text.length > MAX_RAW_ERROR ? `${text.slice(0, MAX_RAW_ERROR)}…` : text, fields: [] }];
  }
  return [];
}

export function formatSalesforceErrors(errors: readonly SalesforceErrorItem[]): string {
  if (errors.length === 0) return "no error details returned";
  return errors.map((e) => `${e.errorCode}: ${e.message}${e.fields.length > 0 ? ` [fields: ${e.fields.join(", ")}]` : ""}`).join("; ");
}
