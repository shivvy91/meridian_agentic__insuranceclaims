/**
 * SOQL construction with injection safety.
 *
 * SOQL has no bind parameters over REST, so safety rests on two rules:
 *   1. identifiers (sObject and field API names) are never quoted — they must match ^[A-Za-z_][A-Za-z0-9_]*$
 *      (custom suffixes like `__c` included), which rules out spaces, quotes, dots, and operators;
 *   2. every value is a single-quoted string literal with SOQL's escape sequences applied.
 */

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_LENGTH = 255;
export const MAX_SOQL_LIMIT = 2_000;

export class SoqlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SoqlValidationError";
  }
}

export function isSoqlIdentifier(name: string): boolean {
  return name.length <= MAX_IDENTIFIER_LENGTH && IDENTIFIER_RE.test(name);
}

/** Returns `name` when it is a safe sObject/field API name; throws otherwise. */
export function assertSoqlIdentifier(name: string, what: "field" | "sObject" = "field"): string {
  if (!isSoqlIdentifier(name)) {
    throw new SoqlValidationError(`Invalid Salesforce ${what} name ${JSON.stringify(name.slice(0, 64))}: expected ^[A-Za-z_][A-Za-z0-9_]*$`);
  }
  return name;
}

/**
 * Quotes a value as a SOQL string literal. Backslash is escaped first so the escapes added for quotes and
 * control characters are not themselves doubled; line breaks/tabs are escaped so a literal never spans lines.
 */
export function soqlStringLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `'${escaped}'`;
}

export interface SoqlSelect {
  sobject: string;
  fields: readonly string[];
  /** Equality conditions joined with AND. */
  where?: Readonly<Record<string, string>>;
  orderBy?: readonly { field: string; direction: "ASC" | "DESC" }[];
  limit?: number;
}

export function buildSoql(q: SoqlSelect): string {
  const sobject = assertSoqlIdentifier(q.sobject, "sObject");
  const fields = [...new Set(q.fields)].map((f) => assertSoqlIdentifier(f));
  if (fields.length === 0) throw new SoqlValidationError("SOQL SELECT needs at least one field");
  let soql = `SELECT ${fields.join(", ")} FROM ${sobject}`;

  const conditions = Object.entries(q.where ?? {}).map(([field, value]) => `${assertSoqlIdentifier(field)} = ${soqlStringLiteral(value)}`);
  if (conditions.length > 0) soql += ` WHERE ${conditions.join(" AND ")}`;

  if (q.orderBy && q.orderBy.length > 0) {
    soql += ` ORDER BY ${q.orderBy.map((o) => `${assertSoqlIdentifier(o.field)} ${o.direction === "DESC" ? "DESC" : "ASC"}`).join(", ")}`;
  }
  if (q.limit !== undefined) soql += ` LIMIT ${assertLimit(q.limit)}`;
  return soql;
}

/** `SELECT … FROM sobject WHERE k1 = 'v1' AND … LIMIT 1` — at least one condition is required. */
export function buildFindOneSoql(sobject: string, fields: readonly string[], where: Readonly<Record<string, string>>): string {
  assertWhere(where);
  return buildSoql({ sobject, fields, where, limit: 1 });
}

export function assertWhere(where: Readonly<Record<string, string>>): void {
  const entries = Object.entries(where);
  if (entries.length === 0) throw new SoqlValidationError("findOne needs at least one equality condition");
  for (const [field, value] of entries) {
    assertSoqlIdentifier(field);
    if (typeof value !== "string") throw new SoqlValidationError(`findOne condition ${field} must be a string`);
  }
}

export function assertLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SOQL_LIMIT) {
    throw new SoqlValidationError(`SOQL LIMIT must be an integer between 1 and ${MAX_SOQL_LIMIT}`);
  }
  return limit;
}
