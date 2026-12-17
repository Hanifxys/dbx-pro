const SENSITIVE_COLUMN_TOKENS = new Set([
  "msisdn",
  "phone",
  "hp",
  "nik",
  "ktp",
  "email",
  "password",
  "passwd",
  "secret",
  "token",
  "ssn",
  "npwp",
  "address",
]);

const SENSITIVE_COMPOSITE_PATTERNS = [
  "msisdn",
  "phone",
  "no_hp",
  "nohp",
  "email",
  "password",
  "passwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "card_number",
  "cardnumber",
  "npwp",
  "address",
];

const SECRET_TOKENS = new Set(["password", "passwd", "secret", "token"]);
const SECRET_COMPOSITE_PATTERNS = ["password", "passwd", "secret", "token", "api_key", "apikey"];

const NUMERIC_ID_TOKENS = new Set(["msisdn", "phone", "hp", "nik", "ktp", "ssn", "npwp"]);
const NUMERIC_ID_COMPOSITE_PATTERNS = ["msisdn", "phone", "no_hp", "nohp", "card_number", "cardnumber", "npwp"];

function tokenizeColumnName(colName: string): string[] {
  return colName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchesColumnCategory(colName: string, tokens: Set<string>, composites: string[]): boolean {
  const normalized = colName.trim().toLowerCase();
  if (!normalized) return false;
  if (composites.some((pattern) => normalized.includes(pattern))) return true;
  const parts = tokenizeColumnName(colName);
  if (parts.some((part) => tokens.has(part))) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const pair = `${parts[i]}_${parts[i + 1]}`;
    if (composites.includes(pair)) return true;
  }
  return false;
}

export function isSensitiveColumn(colName: string): boolean {
  return matchesColumnCategory(colName, SENSITIVE_COLUMN_TOKENS, SENSITIVE_COMPOSITE_PATTERNS);
}

function maskEmail(value: string): string {
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex === value.length - 1) {
    return maskGeneric(value);
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  return `${local.charAt(0)}***@${domain}`;
}

function maskNumericIdentifier(value: string): string {
  if (value.length >= 9) {
    return `${value.slice(0, 4)}****${value.slice(-4)}`;
  }
  if (value.length >= 5) {
    return `${value.slice(0, 2)}****${value.slice(-2)}`;
  }
  return "****";
}

function maskGeneric(value: string): string {
  if (value.length >= 6) {
    return `${value.slice(0, 2)}***${value.slice(-2)}`;
  }
  if (value.length >= 3) {
    return `${value.charAt(0)}***${value.slice(-1)}`;
  }
  return "***";
}

export function maskCellValue(colName: string, value: unknown): string {
  if (value === null) return "NULL";
  if (value === undefined) return "";

  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (!isSensitiveColumn(colName)) return str;
  if (str.length === 0) return "";

  if (matchesColumnCategory(colName, SECRET_TOKENS, SECRET_COMPOSITE_PATTERNS)) {
    return "[REDACTED]";
  }

  const normalized = colName.toLowerCase();
  if (normalized.includes("email")) {
    return maskEmail(str);
  }

  if (matchesColumnCategory(colName, NUMERIC_ID_TOKENS, NUMERIC_ID_COMPOSITE_PATTERNS)) {
    return maskNumericIdentifier(str);
  }

  return maskGeneric(str);
}

export function countSensitiveColumns(columns: string[]): string[] {
  return columns.filter((col) => isSensitiveColumn(col));
}
