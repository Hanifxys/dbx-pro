export type VirtualFkConfidence = "exact" | "plural" | "prefixed" | "fuzzy";

export interface VirtualFkTarget {
  columnName: string;
  baseEntity: string;
  tableName: string;
  targetColumn: string;
  confidence: VirtualFkConfidence;
  score: number;
  candidates: string[];
  previewSql?: string;
}

const ENTERPRISE_TABLE_PREFIXES = [
  "t_",
  "m_",
  "tr_",
  "tb_",
  "tbl_",
  "ref_",
  "mst_",
  "dim_",
  "fct_",
  "ms_",
  "tx_",
  "dt_",
  "cfg_",
] as const;

function stripSchemaPrefix(tableName: string): string {
  const parts = tableName.split(".");
  return parts[parts.length - 1] ?? tableName;
}

function unquoteIdentifier(ident: string): string {
  return ident.replace(/^[`"\x5b]|[`"\]]$/g, "").trim();
}

export function extractFkBaseEntity(columnName: string): string | null {
  const trimmed = columnName.trim();
  if (!trimmed) return null;

  if (/^id$/i.test(trimmed)) return null;

  const snakeMatch = trimmed.match(/^(.+?)_id$/i);
  if (snakeMatch && snakeMatch[1]) {
    return snakeMatch[1].toLowerCase();
  }

  const camelMatch = trimmed.match(/^([a-z][a-zA-Z0-9]*?)Id$/);
  if (camelMatch && camelMatch[1]) {
    return camelMatch[1]
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase();
  }

  return null;
}

function pluralizeEntity(base: string): string[] {
  const variants = new Set<string>();
  variants.add(`${base}s`);
  if (base.endsWith("y") && !/[aeiou]y$/i.test(base)) {
    variants.add(`${base.slice(0, -1)}ies`);
  } else if (/(?:s|x|z|ch|sh)$/i.test(base)) {
    variants.add(`${base}es`);
  }
  return [...variants];
}

function scoreTableCandidate(
  baseEntity: string,
  rawTableName: string,
): { score: number; confidence: VirtualFkConfidence } | null {
  const unqualified = unquoteIdentifier(stripSchemaPrefix(rawTableName)).toLowerCase();
  if (!unqualified) return null;

  const plurals = pluralizeEntity(baseEntity);

  if (plurals.includes(unqualified)) {
    return { score: 100, confidence: "exact" };
  }

  if (unqualified === baseEntity) {
    return { score: 95, confidence: "exact" };
  }

  for (const prefix of ENTERPRISE_TABLE_PREFIXES) {
    if (plurals.some((p) => unqualified === `${prefix}${p}`)) {
      return { score: 88, confidence: "prefixed" };
    }
    if (unqualified === `${prefix}${baseEntity}`) {
      return { score: 84, confidence: "prefixed" };
    }
  }

  if (plurals.some((p) => unqualified.endsWith(`_${p}`))) {
    return { score: 75, confidence: "plural" };
  }
  if (unqualified.endsWith(`_${baseEntity}`)) {
    return { score: 72, confidence: "fuzzy" };
  }

  const segments = unqualified.split("_");
  if (segments.includes(baseEntity) || plurals.some((p) => segments.includes(p))) {
    return { score: 55, confidence: "fuzzy" };
  }

  // Handle flattened names without underscores (e.g. customerorders -> customer_id?)
  // Only match when baseEntity is long enough to avoid short-token collisions.
  if (baseEntity.length >= 4 && (unqualified.startsWith(baseEntity) || plurals.some((p) => unqualified.startsWith(p)))) {
    return { score: 45, confidence: "fuzzy" };
  }

  return null;
}

export function formatSqlLiteralForFk(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(str) && str.length <= 18) {
    return str;
  }
  return `'${str.replace(/'/g, "''")}'`;
}

function sanitizeQualifiedTableName(tableName: string): string {
  // Keep valid identifier segments (schema.table or quoted identifiers), strip semicolons/comments
  return tableName
    .split(".")
    .map((part) => part.trim().replace(/[;\r\n]/g, ""))
    .filter(Boolean)
    .join(".");
}

export function buildVirtualFkPreviewQuery(
  tableName: string,
  targetColumn: string,
  value: unknown,
  dbType?: string,
): string {
  const safeTable = sanitizeQualifiedTableName(tableName);
  const safeColumn = unquoteIdentifier(targetColumn).replace(/[;\r\n]/g, "") || "id";
  const dialect = (dbType ?? "").trim().toLowerCase();

  const whereClause =
    value === null || value === undefined
      ? `${safeColumn} IS NULL`
      : `${safeColumn} = ${formatSqlLiteralForFk(value)}`;

  if (dialect.includes("oracle") || dialect === "dameng") {
    return `SELECT * FROM ${safeTable} WHERE ${whereClause} AND ROWNUM <= 5`;
  }
  if (dialect === "sqlserver" || dialect === "mssql") {
    return `SELECT TOP 5 * FROM ${safeTable} WHERE ${whereClause}`;
  }
  return `SELECT * FROM ${safeTable} WHERE ${whereClause} LIMIT 5`;
}

export function inferVirtualFkTarget(
  columnName: string,
  availableTables: readonly string[],
  value?: unknown,
  dbType?: string,
): VirtualFkTarget | null {
  const baseEntity = extractFkBaseEntity(columnName);
  if (!baseEntity) return null;

  const uniqueTables = [...new Set(availableTables.map((t) => t.trim()).filter(Boolean))];
  const scored = uniqueTables
    .map((tableName) => {
      const match = scoreTableCandidate(baseEntity, tableName);
      if (!match) return null;
      return {
        tableName,
        score: match.score,
        confidence: match.confidence,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.score - a.score || a.tableName.length - b.tableName.length || a.tableName.localeCompare(b.tableName));

  if (scored.length === 0) return null;

  const top = scored[0];
  const targetColumn = "id";
  const previewSql =
    value !== undefined ? buildVirtualFkPreviewQuery(top.tableName, targetColumn, value, dbType) : undefined;

  return {
    columnName,
    baseEntity,
    tableName: top.tableName,
    targetColumn,
    confidence: top.confidence,
    score: top.score,
    candidates: scored.map((s) => s.tableName),
    ...(previewSql !== undefined ? { previewSql } : {}),
  };
}

export interface VirtualFkColumnMatch {
  colIndex: number;
  columnName: string;
  value: unknown;
  target: VirtualFkTarget | null;
  baseEntity: string;
}

export function detectVirtualFkColumns(
  columns: readonly string[],
  row: readonly unknown[],
  availableTables: readonly string[],
  dbType?: string,
): VirtualFkColumnMatch[] {
  const matches: VirtualFkColumnMatch[] = [];
  for (let i = 0; i < columns.length; i += 1) {
    const columnName = columns[i];
    const baseEntity = extractFkBaseEntity(columnName);
    if (!baseEntity) continue;
    const value = row[i];
    const target = inferVirtualFkTarget(columnName, availableTables, value, dbType);
    matches.push({
      colIndex: i,
      columnName,
      value,
      target,
      baseEntity,
    });
  }
  return matches;
}
