import { countSensitiveColumns, isSensitiveColumn, maskCellValue } from "./piiMasking";
import { generateQuickRollbackSql, type EnvTier } from "./sqlGuardrail";

export const AUDIT_ROLLBACK_STORAGE_KEY = "dbx.pro.auditRollback.v1";
export const MAX_AUDIT_ENTRIES = 100;

export type AuditStatementKind = "UPDATE" | "DELETE" | "INSERT" | "DDL" | "OTHER";

export type AuditRollbackStatus = "captured" | "executed" | "rolled_back" | "failed";

export interface AuditBeforeSnapshot {
  columns: string[];
  rows: unknown[][];
}

export interface AuditEntry {
  id: string;
  createdAt: number;
  connectionId: string;
  connectionName: string;
  database: string;
  schema?: string;
  dbType?: string;
  envTier: EnvTier;
  statementKind: AuditStatementKind;
  sql: string;
  targetTable?: string;
  affectedRows: number;
  durationMs?: number;
  beforeSnapshot?: AuditBeforeSnapshot;
  rollbackSql: string;
  status: AuditRollbackStatus;
  rollbackExecutedAt?: number;
  notes?: string;
}

export interface WriteSqlAnalysis {
  statementKind: AuditStatementKind;
  targetTable?: string;
  whereClause?: string;
  isUnboundedWrite: boolean;
  normalizedSql: string;
}

export interface AuditEvidenceOptions {
  maskPii?: boolean;
}

const IDENT_PART = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_#$][\\w#$]*)';
const QUALIFIED_IDENT = `${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART}){0,2}`;

const TRANSACTION_WRAPPER_RE = /^(?:begin(?:\s+(?:transaction|work))?|start\s+transaction|commit(?:\s+work)?|rollback(?:\s+work)?)$/i;
const RESERVED_ALIAS_FOLLOWERS = new Set(["set", "where", "using", "from", "values", "returning", "order", "limit", "fetch"]);

let auditSeq = 0;

function generateAuditId(): string {
  auditSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `aud_${globalThis.crypto.randomUUID()}`;
  }
  return `aud_${Date.now()}_${auditSeq}`;
}

function stripSqlComments(sql: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        out += " ";
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }

    if (ch === "'" && !inDouble && !inBacktick) {
      out += ch;
      if (inSingle && next === "'") {
        out += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle && !inBacktick) {
      out += ch;
      if (inDouble && next === '"') {
        out += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }

    if (ch === "`" && !inSingle && !inDouble) {
      out += ch;
      if (inBacktick && next === "`") {
        out += next;
        i += 1;
      } else {
        inBacktick = !inBacktick;
      }
      continue;
    }

    out += ch;
  }

  return out;
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" && !inDouble && !inBacktick) {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle && !inBacktick) {
      current += ch;
      if (inDouble && next === '"') {
        current += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }

    if (ch === "`" && !inSingle && !inDouble) {
      current += ch;
      if (inBacktick && next === "`") {
        current += next;
        i += 1;
      } else {
        inBacktick = !inBacktick;
      }
      continue;
    }

    if (ch === ";" && !inSingle && !inDouble && !inBacktick) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function classifyStatementKind(stmt: string): AuditStatementKind {
  if (/^update\b/i.test(stmt)) return "UPDATE";
  if (/^delete\b/i.test(stmt)) return "DELETE";
  if (/^insert\b/i.test(stmt)) return "INSERT";
  if (/^(?:create|alter|drop|truncate)\b/i.test(stmt)) return "DDL";
  return "OTHER";
}

function normalizeQualifiedIdent(raw: string): string {
  return raw.trim().replace(/\s*\.\s*/g, ".");
}

function findTopLevelKeywordIndex(sql: string, keyword: string, startIndex = 0): number {
  const upperKw = keyword.toUpperCase();
  const kwLen = upperKw.length;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;

  for (let i = startIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" && !inDouble && !inBacktick) {
      if (inSingle && next === "'") {
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle && !inBacktick) {
      if (inDouble && next === '"') {
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }

    if (ch === "`" && !inSingle && !inDouble) {
      if (inBacktick && next === "`") {
        i += 1;
      } else {
        inBacktick = !inBacktick;
      }
      continue;
    }

    if (inSingle || inDouble || inBacktick) continue;

    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }

    if (parenDepth !== 0) continue;

    const prev = sql[i - 1] ?? " ";
    if (/[A-Za-z0-9_$]/.test(prev)) continue;

    const slice = sql.slice(i, i + kwLen);
    if (slice.toUpperCase() === upperKw) {
      const after = sql[i + kwLen] ?? " ";
      if (!/[A-Za-z0-9_$]/.test(after)) {
        return i;
      }
    }
  }

  return -1;
}

function extractTopLevelWhereClause(stmt: string): string | undefined {
  const whereIdx = findTopLevelKeywordIndex(stmt, "WHERE");
  if (whereIdx < 0) return undefined;

  const afterWhereStart = whereIdx + 5;
  let cutIdx = stmt.length;

  for (const terminator of ["RETURNING", "ORDER", "LIMIT", "FETCH"]) {
    const idx = findTopLevelKeywordIndex(stmt, terminator, afterWhereStart);
    if (idx >= 0 && idx < cutIdx) {
      if (terminator === "ORDER") {
        const rest = stmt.slice(idx + 5);
        if (!/^\s+by\b/i.test(rest)) continue;
      }
      cutIdx = idx;
    }
  }

  const clause = stmt
    .slice(afterWhereStart, cutIdx)
    .replace(/;+\s*$/, "")
    .trim();
  return clause.length > 0 ? clause : undefined;
}

function extractTargetTableAndAlias(stmt: string, kind: AuditStatementKind): { targetTable?: string; alias?: string } {
  if (kind === "UPDATE") {
    const re = new RegExp(`^update\\s+(?:only\\s+|low_priority\\s+|ignore\\s+)*(${QUALIFIED_IDENT})(?:\\s+(?:as\\s+)?([A-Za-z_][\\w$]*))?`, "i");
    const m = stmt.match(re);
    if (!m) return {};
    const targetTable = normalizeQualifiedIdent(m[1]!);
    const rawAlias = m[2]?.trim();
    const alias = rawAlias && !RESERVED_ALIAS_FOLLOWERS.has(rawAlias.toLowerCase()) ? rawAlias : undefined;
    return { targetTable, alias };
  }

  if (kind === "DELETE") {
    const re = new RegExp(`^delete\\s+(?:low_priority\\s+|quick\\s+|ignore\\s+)*(?:from\\s+)?(${QUALIFIED_IDENT})(?:\\s+(?:as\\s+)?([A-Za-z_][\\w$]*))?`, "i");
    const m = stmt.match(re);
    if (!m) return {};
    const targetTable = normalizeQualifiedIdent(m[1]!);
    const rawAlias = m[2]?.trim();
    const alias = rawAlias && !RESERVED_ALIAS_FOLLOWERS.has(rawAlias.toLowerCase()) ? rawAlias : undefined;
    return { targetTable, alias };
  }

  if (kind === "INSERT") {
    const re = new RegExp(`^insert\\s+(?:ignore\\s+|low_priority\\s+|delayed\\s+|high_priority\\s+)*(?:into\\s+)?(${QUALIFIED_IDENT})`, "i");
    const m = stmt.match(re);
    return m ? { targetTable: normalizeQualifiedIdent(m[1]!) } : {};
  }

  if (kind === "DDL") {
    const truncateMatch = stmt.match(new RegExp(`^truncate\\s+(?:table\\s+)?(${QUALIFIED_IDENT})`, "i"));
    if (truncateMatch) return { targetTable: normalizeQualifiedIdent(truncateMatch[1]!) };

    const alterMatch = stmt.match(new RegExp(`^alter\\s+table\\s+(?:only\\s+)?(${QUALIFIED_IDENT})`, "i"));
    if (alterMatch) return { targetTable: normalizeQualifiedIdent(alterMatch[1]!) };

    const createIndexMatch = stmt.match(new RegExp(`^create\\s+(?:unique\\s+)?index\\s+(?:concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?${QUALIFIED_IDENT}\\s+on\\s+(${QUALIFIED_IDENT})`, "i"));
    if (createIndexMatch) return { targetTable: normalizeQualifiedIdent(createIndexMatch[1]!) };

    const createObjMatch = stmt.match(new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:temp(?:orary)?\\s+|global\\s+temporary\\s+|materialized\\s+)?(?:table|view)\\s+(?:if\\s+not\\s+exists\\s+)?(${QUALIFIED_IDENT})`, "i"));
    if (createObjMatch) return { targetTable: normalizeQualifiedIdent(createObjMatch[1]!) };

    const dropMatch = stmt.match(new RegExp(`^drop\\s+(?:temporary\\s+)?(?:table|view|materialized\\s+view|index|sequence|trigger|procedure|function)\\s+(?:if\\s+exists\\s+)?(${QUALIFIED_IDENT})`, "i"));
    if (dropMatch) return { targetTable: normalizeQualifiedIdent(dropMatch[1]!) };
  }

  return {};
}

function selectPrimaryStatement(sql: string): string {
  const stripped = stripSqlComments(sql).trim();
  if (!stripped) return "";
  const stmts = splitSqlStatements(stripped).filter((s) => !TRANSACTION_WRAPPER_RE.test(s.trim()));
  if (stmts.length === 0) return "";
  const writeStmt = stmts.find((s) => classifyStatementKind(s) !== "OTHER");
  return (writeStmt ?? stmts[stmts.length - 1] ?? "").trim();
}

export function analyzeWriteSql(sql: string): WriteSqlAnalysis {
  const normalizedSql = selectPrimaryStatement(sql);
  if (!normalizedSql) {
    return {
      statementKind: "OTHER",
      isUnboundedWrite: false,
      normalizedSql: "",
    };
  }

  const statementKind = classifyStatementKind(normalizedSql);
  const { targetTable } = extractTargetTableAndAlias(normalizedSql, statementKind);
  const whereClause = statementKind === "UPDATE" || statementKind === "DELETE" ? extractTopLevelWhereClause(normalizedSql) : undefined;

  const isUnboundedWrite = ((statementKind === "UPDATE" || statementKind === "DELETE") && !whereClause) || (statementKind === "DDL" && /^truncate\b/i.test(normalizedSql));

  return {
    statementKind,
    targetTable,
    whereClause,
    isUnboundedWrite,
    normalizedSql,
  };
}

export function buildBeforeSnapshotSql(sql: string, limitOrOptions: number | { limit?: number; dbType?: string } = 500, dbType?: string): string | null {
  const rawLimit = typeof limitOrOptions === "number" ? limitOrOptions : (limitOrOptions.limit ?? 500);
  const resolvedDbType = typeof limitOrOptions === "number" ? dbType : limitOrOptions.dbType;
  const safeLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(10000, Math.floor(rawLimit))) : 500;

  const normalizedSql = selectPrimaryStatement(sql);
  if (!normalizedSql) return null;

  const kind = classifyStatementKind(normalizedSql);
  if (kind !== "UPDATE" && kind !== "DELETE") {
    return null;
  }

  const { targetTable, alias } = extractTargetTableAndAlias(normalizedSql, kind);
  if (!targetTable) return null;

  const whereClause = extractTopLevelWhereClause(normalizedSql);
  const fromClause = alias ? `${targetTable} ${alias}` : targetTable;
  const wherePart = whereClause ? ` WHERE ${whereClause}` : "";
  const isOracle = (resolvedDbType ?? "").toLowerCase().includes("oracle");

  return isOracle ? `SELECT * FROM ${fromClause}${wherePart} FETCH FIRST ${safeLimit} ROWS ONLY` : `SELECT * FROM ${fromClause}${wherePart} LIMIT ${safeLimit}`;
}

export function formatSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  if (value instanceof Date) {
    return `'${value.toISOString().replace(/'/g, "''")}'`;
  }
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${str.replace(/'/g, "''")}'`;
}

function formatSqlIdentifier(colName: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(colName)) {
    return colName;
  }
  return `"${colName.replace(/"/g, '""')}"`;
}

function resolveKeyColumnIndex(columns: readonly string[], pkColumn?: string): number {
  const requested = pkColumn?.trim();
  if (requested) {
    const exactIdx = columns.indexOf(requested);
    if (exactIdx >= 0) return exactIdx;
    const ciIdx = columns.findIndex((c) => c.toLowerCase() === requested.toLowerCase());
    if (ciIdx >= 0) return ciIdx;
  }

  const idIdx = columns.findIndex((c) => c.toLowerCase() === "id");
  if (idIdx >= 0) return idIdx;
  return 0;
}

function generateDdlRollbackExtras(stmt: string): string | null {
  const renameColMatch = stmt.match(new RegExp(`^alter\\s+table\\s+(?:only\\s+)?(${QUALIFIED_IDENT})\\s+rename\\s+column\\s+(${IDENT_PART})\\s+to\\s+(${IDENT_PART})`, "i"));
  if (renameColMatch) {
    const [, tableName, oldCol, newCol] = renameColMatch;
    return ["-- Rollback", `ALTER TABLE ${normalizeQualifiedIdent(tableName!)} RENAME COLUMN ${newCol} TO ${oldCol};`].join("\n");
  }

  const renameTableMatch = stmt.match(new RegExp(`^alter\\s+table\\s+(?:only\\s+)?(${QUALIFIED_IDENT})\\s+rename\\s+to\\s+(${QUALIFIED_IDENT})`, "i"));
  if (renameTableMatch) {
    const [, oldTbl, newTbl] = renameTableMatch;
    return ["-- Rollback", `ALTER TABLE ${normalizeQualifiedIdent(newTbl!)} RENAME TO ${normalizeQualifiedIdent(oldTbl!)};`].join("\n");
  }

  const createViewMatch = stmt.match(new RegExp(`^create\\s+(?:or\\s+replace\\s+)?(?:(materialized)\\s+)?view\\s+(?:if\\s+not\\s+exists\\s+)?(${QUALIFIED_IDENT})`, "i"));
  if (createViewMatch) {
    const [, isMat, viewName] = createViewMatch;
    const kind = isMat ? "MATERIALIZED VIEW" : "VIEW";
    return ["-- Rollback", `DROP ${kind} IF EXISTS ${normalizeQualifiedIdent(viewName!)};`].join("\n");
  }

  return null;
}

export function generateAuditRollbackSql(sql: string, beforeSnapshot?: AuditBeforeSnapshot, pkColumn?: string): string {
  const analysis = analyzeWriteSql(sql);

  if (analysis.statementKind === "DELETE" && analysis.targetTable && beforeSnapshot && beforeSnapshot.columns.length > 0 && beforeSnapshot.rows.length > 0) {
    const colList = beforeSnapshot.columns.map(formatSqlIdentifier).join(", ");
    const inserts = beforeSnapshot.rows.map((row) => {
      const values = beforeSnapshot.columns.map((_, idx) => formatSqlLiteral(row[idx])).join(", ");
      return `INSERT INTO ${analysis.targetTable} (${colList}) VALUES (${values});`;
    });
    return ["BEGIN;", ...inserts, "COMMIT;"].join("\n");
  }

  if (analysis.statementKind === "UPDATE" && analysis.targetTable && beforeSnapshot && beforeSnapshot.columns.length > 0 && beforeSnapshot.rows.length > 0) {
    const cols = beforeSnapshot.columns;
    const keyIdx = resolveKeyColumnIndex(cols, pkColumn);
    const keyIdent = formatSqlIdentifier(cols[keyIdx]!);
    const setIndexes = cols.map((_, idx) => idx).filter((idx) => idx !== keyIdx);
    const effectiveSetIndexes = setIndexes.length > 0 ? setIndexes : [keyIdx];

    const updates = beforeSnapshot.rows.map((row) => {
      const setExpr = effectiveSetIndexes.map((idx) => `${formatSqlIdentifier(cols[idx]!)} = ${formatSqlLiteral(row[idx])}`).join(", ");
      const keyVal = row[keyIdx];
      const whereExpr = keyVal === null || keyVal === undefined ? `${keyIdent} IS NULL` : `${keyIdent} = ${formatSqlLiteral(keyVal)}`;
      return `UPDATE ${analysis.targetTable} SET ${setExpr} WHERE ${whereExpr};`;
    });

    return ["BEGIN;", ...updates, "COMMIT;"].join("\n");
  }

  if (analysis.statementKind === "DDL" && analysis.normalizedSql) {
    const extra = generateDdlRollbackExtras(analysis.normalizedSql);
    if (extra) return extra;
  }

  const quick = generateQuickRollbackSql(sql);
  if (quick) return quick;

  const targetHint = analysis.targetTable ? ` on ${analysis.targetTable}` : "";
  return [`-- No automatic inverse rollback SQL could be generated for ${analysis.statementKind}${targetHint}.`, "-- Capture a before-snapshot or database backup before committing changes."].join("\n");
}

export function buildTransactionSandboxSql(sql: string, mode: "preview" | "commit"): string {
  const trimmed = sql.trim();
  if (!trimmed) return "";

  const body = trimmed.replace(/;+\s*$/, "");
  const trailer = mode === "preview" ? "ROLLBACK;" : "COMMIT;";
  return ["BEGIN;", `${body};`, trailer].join("\n");
}

function getStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isValidAuditEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AuditEntry>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.createdAt === "number" &&
    Number.isFinite(candidate.createdAt) &&
    typeof candidate.sql === "string" &&
    typeof candidate.rollbackSql === "string" &&
    typeof candidate.statementKind === "string" &&
    typeof candidate.status === "string"
  );
}

function persistAuditEntries(entries: AuditEntry[]): void {
  const storage = getStorage();
  if (!storage) return;

  const bounded = entries.slice(0, MAX_AUDIT_ENTRIES);
  try {
    storage.setItem(AUDIT_ROLLBACK_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // QuotaExceededError fallback: shrink stored snapshot previews and keep newest entries.
    const compacted = bounded.slice(0, 25).map((entry) =>
      entry.beforeSnapshot && entry.beforeSnapshot.rows.length > 20
        ? {
            ...entry,
            beforeSnapshot: {
              columns: entry.beforeSnapshot.columns,
              rows: entry.beforeSnapshot.rows.slice(0, 20),
            },
          }
        : entry,
    );
    try {
      storage.setItem(AUDIT_ROLLBACK_STORAGE_KEY, JSON.stringify(compacted));
    } catch {
      // Ignore unrecoverable storage quota errors.
    }
  }
}

export function loadAuditEntries(): AuditEntry[] {
  const storage = getStorage();
  if (!storage) return [];

  try {
    const raw = storage.getItem(AUDIT_ROLLBACK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isValidAuditEntry)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_AUDIT_ENTRIES);
  } catch {
    return [];
  }
}

export function recordAuditEntry(input: Omit<AuditEntry, "id" | "createdAt"> & { id?: string; createdAt?: number }): AuditEntry {
  const entry: AuditEntry = {
    ...input,
    id: input.id?.trim() || generateAuditId(),
    createdAt: typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
  };

  const existing = loadAuditEntries().filter((e) => e.id !== entry.id);
  const next = [entry, ...existing].slice(0, MAX_AUDIT_ENTRIES);
  persistAuditEntries(next);
  return entry;
}

export function markAuditEntryRolledBack(id: string, status: "rolled_back" | "failed" = "rolled_back", notes?: string): AuditEntry | null {
  const entries = loadAuditEntries();
  const idx = entries.findIndex((e) => e.id === id);
  if (idx < 0) return null;

  const current = entries[idx]!;
  const updated: AuditEntry = {
    ...current,
    status,
    rollbackExecutedAt: status === "rolled_back" ? Date.now() : current.rollbackExecutedAt,
    notes: notes !== undefined ? notes : current.notes,
  };

  entries[idx] = updated;
  persistAuditEntries(entries);
  return updated;
}

export function deleteAuditEntry(id: string): AuditEntry[] {
  const next = loadAuditEntries().filter((e) => e.id !== id);
  persistAuditEntries(next);
  return next;
}

export function clearAuditEntries(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(AUDIT_ROLLBACK_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

function formatRawCell(value: unknown): string {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function maskSnapshotForExport(snapshot: AuditBeforeSnapshot | undefined, maskPii: boolean): AuditBeforeSnapshot | undefined {
  if (!snapshot) return undefined;
  if (!maskPii) {
    return {
      columns: [...snapshot.columns],
      rows: snapshot.rows.map((r) => [...r]),
    };
  }
  return {
    columns: [...snapshot.columns],
    rows: snapshot.rows.map((row) => snapshot.columns.map((col, idx) => (isSensitiveColumn(col) ? maskCellValue(col, row[idx]) : row[idx]))),
  };
}

export function formatAuditEvidenceMarkdown(entry: AuditEntry, options: AuditEvidenceOptions = {}): string {
  const maskPii = options.maskPii ?? true;
  const targetLabel = entry.targetTable ?? entry.statementKind;
  const dbPath = [entry.database, entry.schema].filter(Boolean).join(" / ") || "N/A";
  const connLabel = entry.dbType ? `${entry.connectionName} (${entry.dbType})` : entry.connectionName;

  const lines: string[] = [
    `### DBX Audit & Rollback Evidence — ${targetLabel}`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Audit ID | \`${entry.id}\` |`,
    `| Timestamp | ${new Date(entry.createdAt).toISOString()} |`,
    `| Connection | ${escapeMarkdownCell(connLabel || "Unknown")} |`,
    `| Database / Schema | ${escapeMarkdownCell(dbPath)} |`,
    `| Environment | ${entry.envTier.toUpperCase()} |`,
    `| Statement Kind | ${entry.statementKind} |`,
    `| Target Table | \`${escapeMarkdownCell(entry.targetTable ?? "N/A")}\` |`,
    `| Affected Rows | ${entry.affectedRows} |`,
    `| Status | ${entry.status} |`,
    `| PII Protection | ${maskPii ? "Masked" : "Unmasked"} |`,
  ];

  if (entry.durationMs !== undefined) {
    lines.push(`| Duration | ${entry.durationMs} ms |`);
  }
  if (entry.rollbackExecutedAt !== undefined) {
    lines.push(`| Rollback Executed | ${new Date(entry.rollbackExecutedAt).toISOString()} |`);
  }
  if (entry.notes) {
    lines.push(`| Notes | ${escapeMarkdownCell(entry.notes)} |`);
  }

  lines.push("", "#### Original SQL", "```sql", entry.sql.trim(), "```");
  lines.push("", "#### Rollback SQL", "```sql", entry.rollbackSql.trim(), "```");

  if (entry.beforeSnapshot && entry.beforeSnapshot.columns.length > 0) {
    const cols = entry.beforeSnapshot.columns;
    const previewRows = entry.beforeSnapshot.rows.slice(0, 50);
    lines.push("", `#### Before-Snapshot Preview (${entry.beforeSnapshot.rows.length} row(s))`);

    if (previewRows.length === 0) {
      lines.push("_No matching rows captured in before-snapshot._");
    } else {
      const header = `| # | ${cols.map((c) => escapeMarkdownCell(c)).join(" | ")} |`;
      const sep = `| ---: | ${cols.map(() => "---").join(" | ")} |`;
      lines.push(header, sep);
      for (let rIdx = 0; rIdx < previewRows.length; rIdx += 1) {
        const row = previewRows[rIdx] ?? [];
        const cells = cols.map((col, cIdx) => {
          const val = row[cIdx];
          const text = maskPii ? maskCellValue(col, val) : formatRawCell(val);
          return escapeMarkdownCell(text);
        });
        lines.push(`| ${rIdx + 1} | ${cells.join(" | ")} |`);
      }
      if (entry.beforeSnapshot.rows.length > previewRows.length) {
        lines.push("", `_Showing first ${previewRows.length} of ${entry.beforeSnapshot.rows.length} captured rows._`);
      }
    }
  }

  return lines.join("\n");
}

export function formatAuditEvidenceJson(entry: AuditEntry, options: AuditEvidenceOptions = {}): string {
  const maskPii = options.maskPii ?? true;
  const sensitiveColumns = entry.beforeSnapshot ? countSensitiveColumns(entry.beforeSnapshot.columns) : [];

  const payload = {
    id: entry.id,
    createdAt: new Date(entry.createdAt).toISOString(),
    connectionId: entry.connectionId,
    connectionName: entry.connectionName,
    database: entry.database,
    schema: entry.schema ?? null,
    dbType: entry.dbType ?? null,
    envTier: entry.envTier,
    statementKind: entry.statementKind,
    targetTable: entry.targetTable ?? null,
    affectedRows: entry.affectedRows,
    durationMs: entry.durationMs ?? null,
    status: entry.status,
    rollbackExecutedAt: entry.rollbackExecutedAt ? new Date(entry.rollbackExecutedAt).toISOString() : null,
    notes: entry.notes ?? null,
    piiMasked: maskPii,
    sensitiveColumns,
    sql: entry.sql,
    rollbackSql: entry.rollbackSql,
    beforeSnapshot: maskSnapshotForExport(entry.beforeSnapshot, maskPii) ?? null,
  };

  return JSON.stringify(payload, null, 2);
}
