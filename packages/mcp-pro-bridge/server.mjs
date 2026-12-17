#!/usr/bin/env node
/**
 * DBX MCP Pro Bridge — Zero-dependency Node.js 22 ESM MCP stdio server.
 *
 * Wraps the native Rust `dbx-mcp.exe` binary as a child process over stdio,
 * transparently proxying all native DBX tools, resources, and prompts while
 * exposing 7 read-only Enterprise/Pro DataGrip MCP tools.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const DEFAULT_DBX_MCP_BIN =
  "C:\\Users\\asset\\AppData\\Roaming\\npm\\node_modules\\@dbx-app\\mcp-server\\node_modules\\@dbx-app\\mcp-win32-x64\\bin\\dbx-mcp.exe";

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const PRO_TOOLS = [
  {
    name: "dbx_schema_diff",
    description:
      "Compare table and column schemas between two DBX connections (case-insensitive) and generate a JSON + Markdown diff report with non-destructive ALTER TABLE ADD COLUMN preview SQL.",
    inputSchema: {
      type: "object",
      properties: {
        source_connection_name: { type: "string", description: "Source DBX connection name" },
        source_connection_id: { type: "string", description: "Source DBX connection ID" },
        target_connection_name: { type: "string", description: "Target DBX connection name" },
        target_connection_id: { type: "string", description: "Target DBX connection ID" },
        source_database: { type: "string", description: "Optional source database name" },
        target_database: { type: "string", description: "Optional target database name" },
        source_schema: { type: "string", description: "Optional source schema name" },
        target_schema: { type: "string", description: "Optional target schema name" },
        tables: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of table names to compare",
        },
        max_tables: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 25,
          description: "Maximum number of tables to inspect per side (default 25, max 100)",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_export_erd_mermaid",
    description:
      "Inspect tables and columns on a DBX connection, infer *_id foreign-key relationships, and export a sanitized Mermaid erDiagram plus structured JSON.",
    inputSchema: {
      type: "object",
      properties: {
        connection_name: { type: "string", description: "DBX connection name" },
        connection_id: { type: "string", description: "DBX connection ID" },
        database: { type: "string", description: "Optional database name" },
        schema: { type: "string", description: "Optional schema name" },
        tables: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of table names to include",
        },
        max_tables: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 20,
          description: "Maximum number of tables to include (default 20, max 50)",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_index_advisor",
    description:
      "Run an estimated read-only EXPLAIN plan via DBX, parse WHERE/JOIN/GROUP BY/ORDER BY predicates, and emit prioritized findings with CREATE INDEX recommendations.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        connection_name: { type: "string", description: "DBX connection name" },
        connection_id: { type: "string", description: "DBX connection ID" },
        sql: { type: "string", description: "Single read-only SQL query to analyze" },
        database: { type: "string", description: "Optional database name" },
        schema: { type: "string", description: "Optional schema name" },
        timeout_secs: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          description: "Optional EXPLAIN timeout in seconds (1-60)",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_db_health",
    description:
      "Detect the database engine (PostgreSQL, Oracle, MySQL) and run safe read-only health diagnostics covering active/long-running sessions, locks, and bloat.",
    inputSchema: {
      type: "object",
      properties: {
        connection_name: { type: "string", description: "DBX connection name" },
        connection_id: { type: "string", description: "DBX connection ID" },
        database: { type: "string", description: "Optional database name" },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_query_masked",
    description:
      "Execute a read-only SQL query via DBX and deterministically mask sensitive PII/secret columns (msisdn, phone, nik, ktp, email, password, token, etc.).",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        connection_name: { type: "string", description: "DBX connection name" },
        connection_id: { type: "string", description: "DBX connection ID" },
        sql: { type: "string", description: "Single read-only SQL query to execute" },
        database: { type: "string", description: "Optional database name" },
        schema: { type: "string", description: "Optional schema name" },
        extra_columns: {
          type: "array",
          items: { type: "string" },
          description: "Additional column names to mask",
        },
        timeout_secs: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          description: "Optional query timeout in seconds",
        },
        max_rows: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Optional maximum rows to return",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_data_diff",
    description:
      "Compare rows of a table across two DBX connections by composite primary key and generate reviewable INSERT ... ON CONFLICT / MERGE sync preview SQL (read-only).",
    inputSchema: {
      type: "object",
      required: ["table", "primary_key_columns"],
      properties: {
        source_connection_name: { type: "string", description: "Source DBX connection name" },
        source_connection_id: { type: "string", description: "Source DBX connection ID" },
        target_connection_name: { type: "string", description: "Target DBX connection name" },
        target_connection_id: { type: "string", description: "Target DBX connection ID" },
        table: { type: "string", description: "Table name to compare" },
        primary_key_columns: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Primary key column names forming the row key",
        },
        source_database: { type: "string", description: "Optional source database name" },
        target_database: { type: "string", description: "Optional target database name" },
        source_schema: { type: "string", description: "Optional source schema name" },
        target_schema: { type: "string", description: "Optional target schema name" },
        where_clause: {
          type: "string",
          description: "Optional SQL WHERE predicate (without the WHERE keyword)",
        },
        max_rows: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 200,
          description: "Maximum rows to fetch per connection (default 200, max 500)",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "dbx_ddl_rollback",
    description:
      "Parse proposed ALTER TABLE, CREATE TABLE, CREATE INDEX, UPDATE, or DELETE SQL, generate a Rollback SQL script, and optionally run a read-only dry-run affected-row count.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        connection_name: { type: "string", description: "DBX connection name (used for dry-run count)" },
        connection_id: { type: "string", description: "DBX connection ID (used for dry-run count)" },
        sql: { type: "string", description: "Proposed DDL or DML SQL statement(s)" },
        database: { type: "string", description: "Optional database name" },
        schema: { type: "string", description: "Optional schema name" },
        run_dry_run_count: {
          type: "boolean",
          default: true,
          description: "Run a read-only SELECT COUNT(*) for UPDATE/DELETE with WHERE clause",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

const PRO_TOOL_NAMES = new Set(PRO_TOOLS.map((t) => t.name));

// ---------------------------------------------------------------------------
// Utility & Sanitization Helpers
// ---------------------------------------------------------------------------

export function resolveUpstreamBinary() {
  const override = process.env.DBX_MCP_BIN || process.env.DBX_MCP_BINARY;
  if (override && override.trim()) {
    return override.trim();
  }
  return DEFAULT_DBX_MCP_BIN;
}

export function clampInt(value, defaultVal, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return defaultVal;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

export function isValidIdentifier(ident) {
  if (typeof ident !== "string") return false;
  const trimmed = ident.trim();
  return /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/.test(trimmed);
}

export function assertSafeIdentifier(ident, label = "identifier") {
  if (!isValidIdentifier(ident)) {
    throw new Error(`Invalid SQL ${label}: ${JSON.stringify(ident)}`);
  }
  return ident.trim();
}

export function assertSafeWhereClause(whereClause) {
  if (!whereClause || !whereClause.trim()) return "";
  const trimmed = whereClause.trim();
  // Reject stacked statements or comment-based injection attempts
  if (trimmed.includes(";") || /--/.test(trimmed) || /\/\*/.test(trimmed)) {
    throw new Error("Unsafe characters detected in where_clause (semicolons and SQL comments are disallowed).");
  }
  if (/\b(drop|delete|update|insert|alter|truncate|grant|revoke|exec|execute)\b/i.test(trimmed)) {
    throw new Error("Disallowed SQL keyword detected in where_clause.");
  }
  return trimmed;
}

export function qualifyTableName(table, schema) {
  const safeTable = assertSafeIdentifier(table, "table");
  if (safeTable.includes(".") || !schema || !schema.trim()) {
    return safeTable;
  }
  const safeSchema = assertSafeIdentifier(schema, "schema");
  return `${safeSchema}.${safeTable}`;
}

export function sqlLiteral(val) {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "object") {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

export function escapeMdCell(val) {
  if (val === null || val === undefined) return "";
  const str = typeof val === "object" ? JSON.stringify(val) : String(val);
  return str.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderMarkdownTable(columns, rows) {
  if (!columns.length) return "_No columns._";
  const header = `| ${columns.map(escapeMdCell).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  if (!rows.length) {
    return `${header}\n${sep}\n`;
  }
  const body = rows.map((row) => {
    const cells = Array.isArray(row)
      ? columns.map((_, idx) => escapeMdCell(row[idx]))
      : columns.map((col) => escapeMdCell(row[col]));
    return `| ${cells.join(" | ")} |`;
  });
  return `${header}\n${sep}\n${body.join("\n")}`;
}

export function parseMarkdownTable(text) {
  if (!text || typeof text !== "string") return { columns: [], rows: [] };
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && l.endsWith("|"));
  if (lines.length < 2) return { columns: [], rows: [] };

  const splitRow = (line) =>
    line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());

  const headers = splitRow(lines[0]);
  const sepCells = splitRow(lines[1]);
  const isSep = sepCells.every((c) => /^:?-{2,}:?$/.test(c));
  if (!isSep) return { columns: [], rows: [] };

  const rows = [];
  for (let i = 2; i < lines.length; i++) {
    const cells = splitRow(lines[i]);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cells[idx] ?? "";
    });
    rows.push(obj);
  }
  return { columns: headers, rows };
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

// ---------------------------------------------------------------------------
// Upstream Response Normalization
// ---------------------------------------------------------------------------

export function getTextFromToolResult(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

export function assertUpstreamResult(result, label) {
  if (!result) {
    throw new Error(`Empty response from upstream tool ${label}`);
  }
  if (result.isError) {
    const msg = getTextFromToolResult(result) || `Upstream tool ${label} returned an error`;
    throw new Error(msg);
  }
  return result;
}

export function extractConnections(result) {
  assertUpstreamResult(result, "dbx_list_connections");
  const sc = result.structuredContent;
  if (sc && Array.isArray(sc.connections)) {
    return sc.connections.map((c) => ({
      id: c.id ?? "",
      name: c.name ?? "",
      db_type: (c.db_type ?? c.type ?? "").toLowerCase(),
      host: c.host ?? "",
      port: c.port ?? null,
      database: c.database ?? "",
    }));
  }
  const parsed = parseMarkdownTable(getTextFromToolResult(result));
  return parsed.rows.map((r) => ({
    id: r.ID ?? r.id ?? "",
    name: r.Name ?? r.name ?? "",
    db_type: (r.Type ?? r.db_type ?? r.type ?? "").toLowerCase(),
    host: r.Host ?? r.host ?? "",
    port: r.Port ? Number(r.Port) : null,
    database: r.Database ?? r.database ?? "",
  }));
}

export function extractTables(result) {
  assertUpstreamResult(result, "dbx_list_tables");
  const sc = result.structuredContent;
  if (sc && Array.isArray(sc.tables)) {
    return sc.tables
      .map((t) => (typeof t === "string" ? t : t.name ?? t.table_name ?? ""))
      .filter(Boolean);
  }
  const text = getTextFromToolResult(result);
  const md = parseMarkdownTable(text);
  if (md.rows.length > 0) {
    const nameCol = md.columns.find((c) => /table|name/i.test(c)) ?? md.columns[0];
    return md.rows.map((r) => r[nameCol]).filter(Boolean);
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*]\s*/, "").trim())
    .filter((l) => l && !l.startsWith("#") && !/no tables/i.test(l));
}

export function normalizeColumn(col) {
  const name = col.name ?? col.column_name ?? col.Column ?? col.Name ?? "";
  const dataType = col.data_type ?? col.type ?? col.Type ?? col["Data Type"] ?? "unknown";
  const rawNull = col.nullable ?? col.is_nullable ?? col.Nullable ?? col["Is Nullable"];
  let nullable = true;
  if (typeof rawNull === "boolean") nullable = rawNull;
  else if (typeof rawNull === "string") {
    nullable = !/^(false|no|0|not null)$/i.test(rawNull.trim());
  }
  const rawPk = col.is_primary_key ?? col.primary_key ?? col.pk ?? col.PK ?? col.Key;
  let primaryKey = false;
  if (typeof rawPk === "boolean") primaryKey = rawPk;
  else if (typeof rawPk === "string") {
    primaryKey = /^(true|yes|1|pk|pri|primary)$/i.test(rawPk.trim());
  }
  const defaultVal =
    col.default_value ?? col.default ?? col.column_default ?? col.Default ?? null;

  return {
    name: String(name),
    data_type: String(dataType),
    nullable,
    primary_key: primaryKey,
    default_value: defaultVal === "" ? null : defaultVal,
  };
}

export function extractColumns(result) {
  assertUpstreamResult(result, "dbx_describe_table");
  const sc = result.structuredContent;
  if (sc && Array.isArray(sc.columns)) {
    return sc.columns.map(normalizeColumn).filter((c) => c.name);
  }
  const md = parseMarkdownTable(getTextFromToolResult(result));
  if (md.rows.length > 0) {
    return md.rows.map(normalizeColumn).filter((c) => c.name);
  }
  return [];
}

export function extractQueryResult(result) {
  assertUpstreamResult(result, "dbx_query");
  const sc = result.structuredContent;
  if (sc) {
    const rawCols = Array.isArray(sc.columns)
      ? sc.columns.map((c) => (typeof c === "string" ? c : c.name ?? String(c)))
      : [];
    const rawRows = Array.isArray(sc.rows) ? sc.rows : [];
    const rows = rawRows.map((row) => {
      if (Array.isArray(row)) {
        const obj = {};
        rawCols.forEach((col, i) => {
          obj[col] = row[i] ?? null;
        });
        return obj;
      }
      if (row && typeof row === "object") return row;
      return {};
    });
    const columns =
      rawCols.length > 0 ? rawCols : rows.length > 0 ? Object.keys(rows[0]) : [];
    return { columns, rows, row_count: sc.row_count ?? rows.length };
  }
  const md = parseMarkdownTable(getTextFromToolResult(result));
  return { columns: md.columns, rows: md.rows, row_count: md.rows.length };
}

// ---------------------------------------------------------------------------
// 1. Schema Diff (Pure Logic)
// ---------------------------------------------------------------------------

export function diffSchemas(sourceTables, targetTables) {
  // sourceTables / targetTables: Map<string, Column[]> or Record<string, Column[]>
  const toLowerMap = (input) => {
    const map = new Map();
    const entries = input instanceof Map ? [...input.entries()] : Object.entries(input || {});
    for (const [tableName, cols] of entries) {
      map.set(tableName.toLowerCase(), {
        name: tableName,
        columns: (cols || []).map(normalizeColumn),
      });
    }
    return map;
  };

  const src = toLowerMap(sourceTables);
  const tgt = toLowerMap(targetTables);

  const addedTables = [];
  const removedTables = [];
  const modifiedTables = [];
  const previewSql = [];

  for (const [key, srcEntry] of src.entries()) {
    if (!tgt.has(key)) {
      removedTables.push(srcEntry.name);
    }
  }
  for (const [key, tgtEntry] of tgt.entries()) {
    if (!src.has(key)) {
      addedTables.push(tgtEntry.name);
    }
  }

  for (const [key, srcEntry] of src.entries()) {
    if (!tgt.has(key)) continue;
    const tgtEntry = tgt.get(key);

    const srcCols = new Map(srcEntry.columns.map((c) => [c.name.toLowerCase(), c]));
    const tgtCols = new Map(tgtEntry.columns.map((c) => [c.name.toLowerCase(), c]));

    const addedColumns = [];
    const removedColumns = [];
    const changedColumns = [];

    for (const [colKey, tCol] of tgtCols.entries()) {
      if (!srcCols.has(colKey)) {
        addedColumns.push(tCol);
        const nullClause = tCol.nullable ? "" : " NOT NULL";
        const defClause = tCol.default_value != null ? ` DEFAULT ${tCol.default_value}` : "";
        previewSql.push(
          `ALTER TABLE ${srcEntry.name} ADD COLUMN ${tCol.name} ${tCol.data_type}${defClause}${nullClause};`
        );
      }
    }

    for (const [colKey, sCol] of srcCols.entries()) {
      if (!tgtCols.has(colKey)) {
        removedColumns.push(sCol);
      } else {
        const tCol = tgtCols.get(colKey);
        const diffs = [];
        if (sCol.data_type.toLowerCase() !== tCol.data_type.toLowerCase()) {
          diffs.push({ field: "data_type", source: sCol.data_type, target: tCol.data_type });
        }
        if (Boolean(sCol.nullable) !== Boolean(tCol.nullable)) {
          diffs.push({ field: "nullable", source: sCol.nullable, target: tCol.nullable });
        }
        if (Boolean(sCol.primary_key) !== Boolean(tCol.primary_key)) {
          diffs.push({ field: "primary_key", source: sCol.primary_key, target: tCol.primary_key });
        }
        const sDef = sCol.default_value == null ? null : String(sCol.default_value);
        const tDef = tCol.default_value == null ? null : String(tCol.default_value);
        if (sDef !== tDef) {
          diffs.push({ field: "default_value", source: sDef, target: tDef });
        }
        if (diffs.length > 0) {
          changedColumns.push({
            column: sCol.name,
            source: sCol,
            target: tCol,
            differences: diffs,
          });
        }
      }
    }

    if (addedColumns.length || removedColumns.length || changedColumns.length) {
      modifiedTables.push({
        table: srcEntry.name,
        added_columns: addedColumns,
        removed_columns: removedColumns,
        changed_columns: changedColumns,
      });
    }
  }

  const lines = [
    `## Schema Diff Report`,
    `- **Added tables (in target only):** ${addedTables.length ? addedTables.join(", ") : "None"}`,
    `- **Removed tables (in source only):** ${removedTables.length ? removedTables.join(", ") : "None"}`,
    `- **Modified tables:** ${modifiedTables.length}`,
  ];

  for (const mod of modifiedTables) {
    lines.push(`\n### Table \`${mod.table}\``);
    if (mod.added_columns.length) {
      lines.push(
        `- **Added columns:** ${mod.added_columns.map((c) => `\`${c.name}\` (${c.data_type})`).join(", ")}`
      );
    }
    if (mod.removed_columns.length) {
      lines.push(
        `- **Removed columns:** ${mod.removed_columns.map((c) => `\`${c.name}\` (${c.data_type})`).join(", ")}`
      );
    }
    if (mod.changed_columns.length) {
      lines.push(`- **Changed columns:**`);
      for (const ch of mod.changed_columns) {
        const desc = ch.differences
          .map((d) => `${d.field}: \`${d.source}\` -> \`${d.target}\``)
          .join("; ");
        lines.push(`  - \`${ch.column}\`: ${desc}`);
      }
    }
  }

  if (previewSql.length) {
    lines.push(`\n### Non-Destructive Sync Preview SQL (Source -> Target Additions)`);
    lines.push("```sql\n" + previewSql.join("\n") + "\n```");
  }

  return {
    summary: {
      source_table_count: src.size,
      target_table_count: tgt.size,
      added_table_count: addedTables.length,
      removed_table_count: removedTables.length,
      modified_table_count: modifiedTables.length,
      identical:
        addedTables.length === 0 && removedTables.length === 0 && modifiedTables.length === 0,
    },
    added_tables: addedTables,
    removed_tables: removedTables,
    modified_tables: modifiedTables,
    preview_sql: previewSql,
    markdown: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// 2. ERD Mermaid Export (Pure Logic)
// ---------------------------------------------------------------------------

export function sanitizeMermaidIdent(name) {
  const cleaned = String(name || "unknown")
    .trim()
    .replace(/[^A-Za-z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `t_${cleaned}` : cleaned || "unknown";
}

export function sanitizeMermaidType(type) {
  return (
    String(type || "string")
      .trim()
      .replace(/\s+/g, "_")
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "") || "string"
  );
}

export function generateErdMermaid(tableSchemas) {
  const entries =
    tableSchemas instanceof Map ? [...tableSchemas.entries()] : Object.entries(tableSchemas || {});

  const tableLookup = new Map();
  for (const [tableName] of entries) {
    const lower = tableName.toLowerCase();
    tableLookup.set(lower, tableName);
    if (lower.endsWith("s") && lower.length > 2) {
      tableLookup.set(lower.slice(0, -1), tableName);
    }
    if (lower.endsWith("ies") && lower.length > 4) {
      tableLookup.set(`${lower.slice(0, -3)}y`, tableName);
    }
  }

  const relationships = [];
  const fkColsByTable = new Map();

  for (const [tableName, rawCols] of entries) {
    const cols = (rawCols || []).map(normalizeColumn);
    const fkSet = new Set();
    for (const col of cols) {
      const lowerCol = col.name.toLowerCase();
      if (!lowerCol.endsWith("_id") || lowerCol === "id") continue;
      const base = lowerCol.slice(0, -3);
      const target =
        tableLookup.get(base) ||
        tableLookup.get(`${base}s`) ||
        tableLookup.get(`${base}es`) ||
        (base.endsWith("y") ? tableLookup.get(`${base.slice(0, -1)}ies`) : null);
      if (target && target.toLowerCase() !== tableName.toLowerCase()) {
        fkSet.add(lowerCol);
        relationships.push({
          from_table: tableName,
          from_column: col.name,
          to_table: target,
          to_column: "id",
          cardinality: "}o--||",
          inferred: true,
        });
      }
    }
    fkColsByTable.set(tableName, fkSet);
  }

  const diagramLines = ["erDiagram"];
  const structuredTables = [];

  for (const [tableName, rawCols] of entries) {
    const cols = (rawCols || []).map(normalizeColumn);
    const entity = sanitizeMermaidIdent(tableName);
    const fkSet = fkColsByTable.get(tableName) || new Set();
    diagramLines.push(`    ${entity} {`);
    for (const col of cols) {
      const mType = sanitizeMermaidType(col.data_type);
      const mCol = sanitizeMermaidIdent(col.name);
      const flags = [];
      if (col.primary_key) flags.push("PK");
      if (fkSet.has(col.name.toLowerCase())) flags.push("FK");
      const flagStr = flags.length ? ` ${flags.join(",")}` : "";
      diagramLines.push(`        ${mType} ${mCol}${flagStr}`);
    }
    diagramLines.push("    }");
    structuredTables.push({ name: tableName, mermaid_entity: entity, columns: cols });
  }

  for (const rel of relationships) {
    diagramLines.push(
      `    ${sanitizeMermaidIdent(rel.to_table)} ||--o{ ${sanitizeMermaidIdent(rel.from_table)} : "${rel.from_column} (inferred)"`
    );
  }

  const mermaid = diagramLines.join("\n");
  const markdown = [
    `## ERD Mermaid Diagram (${structuredTables.length} tables, ${relationships.length} inferred relationships)`,
    "",
    "```mermaid",
    mermaid,
    "```",
  ].join("\n");

  return {
    table_count: structuredTables.length,
    tables: structuredTables,
    relationships,
    mermaid,
    markdown,
  };
}

// ---------------------------------------------------------------------------
// 3. Index Advisor (Pure Logic)
// ---------------------------------------------------------------------------

function extractAliases(sql) {
  const aliases = new Map();
  const tableRegex = /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_$.]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  const reserved = new Set([
    "WHERE",
    "ON",
    "INNER",
    "LEFT",
    "RIGHT",
    "FULL",
    "CROSS",
    "JOIN",
    "GROUP",
    "ORDER",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "UNION",
    "SET",
    "FETCH",
  ]);
  let m;
  while ((m = tableRegex.exec(sql)) !== null) {
    const table = m[1];
    const alias = m[2] && !reserved.has(m[2].toUpperCase()) ? m[2] : table.split(".").pop();
    aliases.set(alias.toLowerCase(), table);
    aliases.set(table.toLowerCase(), table);
  }
  return aliases;
}

function extractClauseColumns(clauseText, aliases, defaultTable) {
  if (!clauseText) return [];
  const results = [];
  const seen = new Set();

  // Qualified refs: alias.col
  const qualRe = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
  let m;
  while ((m = qualRe.exec(clauseText)) !== null) {
    const tbl = aliases.get(m[1].toLowerCase()) || m[1];
    const col = m[2];
    const key = `${tbl.toLowerCase()}.${col.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ table: tbl, column: col });
    }
  }

  // Unqualified refs in simple predicates: col = / > / < / IN / LIKE / IS / ASC / DESC
  if (defaultTable) {
    const unqualRe = /(?:^|[\s,(])([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|!=|<>|>=|<=|>|<|\bIN\b|\bLIKE\b|\bILIKE\b|\bBETWEEN\b|\bIS\b|\bASC\b|\bDESC\b|,|$)/gi;
    const kw = new Set([
      "AND",
      "OR",
      "NOT",
      "NULL",
      "TRUE",
      "FALSE",
      "IS",
      "IN",
      "LIKE",
      "ILIKE",
      "BETWEEN",
      "CASE",
      "WHEN",
      "THEN",
      "ELSE",
      "END",
      "ASC",
      "DESC",
      "BY",
      "ON",
      "WHERE",
      "SELECT",
      "FROM",
    ]);
    const stripped = clauseText.replace(/'[^']*'/g, "''").replace(/\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b/g, "");
    while ((m = unqualRe.exec(stripped)) !== null) {
      const col = m[1];
      if (kw.has(col.toUpperCase())) continue;
      const key = `${defaultTable.toLowerCase()}.${col.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ table: defaultTable, column: col });
      }
    }
  }
  return results;
}

export function analyzeIndexOpportunities(sql, explainSummary = {}) {
  const normalizedSql = String(sql || "").trim();
  const aliases = extractAliases(normalizedSql);
  const planTables = Array.isArray(explainSummary.tables) ? explainSummary.tables : [];
  const planIndexes = Array.isArray(explainSummary.indexes) ? explainSummary.indexes : [];
  const planNodes = Array.isArray(explainSummary.nodes) ? explainSummary.nodes : [];
  const defaultTable = planTables[0] || [...aliases.values()][0] || null;

  const whereMatch = normalizedSql.match(
    /\bWHERE\b([\s\S]*?)(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bLIMIT\b|\bFETCH\b|$)/i
  );
  const groupMatch = normalizedSql.match(
    /\bGROUP\s+BY\b([\s\S]*?)(?=\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|\bFETCH\b|$)/i
  );
  const orderMatch = normalizedSql.match(
    /\bORDER\s+BY\b([\s\S]*?)(?=\bLIMIT\b|\bOFFSET\b|\bFETCH\b|$)/i
  );
  const joinOnMatches = [...normalizedSql.matchAll(/\bJOIN\s+[A-Za-z_][A-Za-z0-9_$.]*(?:\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*)?\s+ON\s+([\s\S]*?)(?=\b(?:INNER|LEFT|RIGHT|FULL|CROSS)?\s*JOIN\b|\bWHERE\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/gi)];

  const whereCols = extractClauseColumns(whereMatch?.[1] || "", aliases, defaultTable);
  const joinCols = joinOnMatches.flatMap((m) => extractClauseColumns(m[1], aliases, defaultTable));
  const groupCols = extractClauseColumns(groupMatch?.[1] || "", aliases, defaultTable);
  const orderCols = extractClauseColumns(orderMatch?.[1] || "", aliases, defaultTable);

  const findings = [];
  const recommendations = [];
  const recKeys = new Set();

  const addRec = (table, cols, rationale, priority = "high") => {
    const cleanTable = table.split(".").pop();
    const uniqueCols = [...new Set(cols.map((c) => c.toLowerCase()))];
    if (!cleanTable || uniqueCols.length === 0) return;
    const key = `${cleanTable.toLowerCase()}:${uniqueCols.join(",")}`;
    if (recKeys.has(key)) return;
    recKeys.add(key);
    const idxName = `idx_${cleanTable.toLowerCase()}_${uniqueCols.join("_")}`.slice(0, 63);
    recommendations.push({
      priority,
      table,
      columns: uniqueCols,
      index_name: idxName,
      sql: `CREATE INDEX ${idxName} ON ${table} (${uniqueCols.join(", ")});`,
      rationale,
    });
  };

  if (explainSummary.has_full_scan) {
    const scanNodes = planNodes.filter((n) =>
      /seq|full|table\s*scan/i.test(`${n.operation || ""} ${n.access_type || ""}`)
    );
    const scannedTables =
      scanNodes.map((n) => n.relation).filter(Boolean).length > 0
        ? [...new Set(scanNodes.map((n) => n.relation).filter(Boolean))]
        : planTables;
    findings.push({
      severity: "high",
      code: "FULL_TABLE_SCAN",
      message: `Estimated plan includes a full/sequential scan on: ${scannedTables.join(", ") || "query table(s)"}.`,
    });
  }

  // Group candidate columns per table (WHERE equality/filter -> JOIN -> GROUP/ORDER)
  const colsByTable = new Map();
  const pushCol = (table, col) => {
    if (!table || !col) return;
    if (!colsByTable.has(table)) colsByTable.set(table, []);
    const list = colsByTable.get(table);
    if (!list.includes(col)) list.push(col);
  };

  for (const c of whereCols) pushCol(c.table, c.column);
  for (const c of joinCols) pushCol(c.table, c.column);
  for (const c of groupCols) pushCol(c.table, c.column);
  for (const c of orderCols) pushCol(c.table, c.column);

  for (const [table, cols] of colsByTable.entries()) {
    const priority = explainSummary.has_full_scan ? "high" : "medium";
    addRec(
      table,
      cols.slice(0, 4),
      `Covers filter/join/sort columns (${cols.slice(0, 4).join(", ")}) referenced by the query.`,
      priority
    );
  }

  if (/LIKE\s+'%/i.test(normalizedSql) || /ILIKE\s+'%/i.test(normalizedSql)) {
    findings.push({
      severity: "medium",
      code: "LEADING_WILDCARD_LIKE",
      message:
        "Leading wildcard LIKE/ILIKE ('%...') prevents standard B-Tree index usage; consider trigram (pg_trgm) or full-text search index.",
    });
  }

  if (/\bSELECT\s+\*/i.test(normalizedSql)) {
    findings.push({
      severity: "info",
      code: "SELECT_STAR",
      message:
        "SELECT * prevents index-only scans and increases I/O; project only required columns.",
    });
  }

  if (planIndexes.length > 0) {
    findings.push({
      severity: "info",
      code: "EXISTING_INDEXES_USED",
      message: `Plan already utilizes index(es): ${planIndexes.join(", ")}.`,
    });
  }

  if (findings.length === 0) {
    findings.push({
      severity: "info",
      code: "NO_MAJOR_ISSUES",
      message: "No full-table scans or high-severity anti-patterns detected in the estimated plan.",
    });
  }

  const md = [
    `## Index Advisor Report`,
    `- **Has Full Scan:** ${explainSummary.has_full_scan ? "Yes" : "No"}`,
    `- **Tables:** ${planTables.join(", ") || [...colsByTable.keys()].join(", ") || "N/A"}`,
    `- **Indexes Used:** ${planIndexes.join(", ") || "None"}`,
    "",
    `### Findings`,
    ...findings.map((f) => `- **[${f.severity.toUpperCase()}]** \`${f.code}\`: ${f.message}`),
  ];

  if (recommendations.length > 0) {
    md.push("", `### Recommended Indexes`, "```sql");
    for (const r of recommendations) {
      md.push(`-- [${r.priority.toUpperCase()}] ${r.rationale}`);
      md.push(r.sql);
    }
    md.push("```");
  }

  return {
    summary: explainSummary,
    parsed_predicates: {
      where: whereCols,
      join: joinCols,
      group_by: groupCols,
      order_by: orderCols,
    },
    findings,
    recommendations,
    markdown: md.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// 4. DB Health Diagnostics (Engine Query Builders)
// ---------------------------------------------------------------------------

export function buildHealthQueries(engine) {
  const e = String(engine || "").toLowerCase();
  if (e.includes("postgres") || e === "pg") {
    return {
      engine: "postgres",
      checks: [
        {
          id: "sessions",
          title: "Active / Long-Running / Idle-in-Transaction Sessions",
          sql: `SELECT pid, usename, state, wait_event_type, wait_event,
       EXTRACT(EPOCH FROM (now() - query_start))::bigint AS duration_secs,
       LEFT(query, 200) AS query_preview
FROM pg_stat_activity
WHERE pid <> pg_backend_pid()
  AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')
ORDER BY duration_secs DESC NULLS LAST
LIMIT 25`,
        },
        {
          id: "locks",
          title: "Blocking Locks",
          sql: `SELECT blocked.pid AS blocked_pid,
       blocked.usename AS blocked_user,
       blocker.pid AS blocking_pid,
       blocker.usename AS blocking_user,
       LEFT(blocked.query, 150) AS blocked_query,
       LEFT(blocker.query, 150) AS blocking_query
FROM pg_locks blocked_locks
JOIN pg_stat_activity blocked ON blocked.pid = blocked_locks.pid
JOIN pg_locks blocker_locks ON blocker_locks.locktype = blocked_locks.locktype
  AND blocker_locks.database IS NOT DISTINCT FROM blocked_locks.database
  AND blocker_locks.relation IS NOT DISTINCT FROM blocked_locks.relation
  AND blocker_locks.page IS NOT DISTINCT FROM blocked_locks.page
  AND blocker_locks.tuple IS NOT DISTINCT FROM blocked_locks.tuple
  AND blocker_locks.virtualxid IS NOT DISTINCT FROM blocked_locks.virtualxid
  AND blocker_locks.transactionid IS NOT DISTINCT FROM blocked_locks.transactionid
  AND blocker_locks.pid <> blocked_locks.pid
JOIN pg_stat_activity blocker ON blocker.pid = blocker_locks.pid
WHERE NOT blocked_locks.granted
LIMIT 25`,
        },
        {
          id: "bloat",
          title: "Top Dead-Tuple / Bloat Tables",
          sql: `SELECT schemaname, relname, n_live_tup, n_dead_tup,
       ROUND(100.0 * n_dead_tup / NULLIF(n_live_tup + n_dead_tup, 0), 2) AS dead_pct,
       last_autovacuum
FROM pg_stat_user_tables
WHERE n_dead_tup > 0
ORDER BY n_dead_tup DESC
LIMIT 20`,
        },
      ],
    };
  }

  if (e.includes("oracle")) {
    return {
      engine: "oracle",
      checks: [
        {
          id: "sessions",
          title: "Active Sessions (v$session)",
          sql: `SELECT sid, serial#, username, status, event, last_call_et AS duration_secs, sql_id
FROM v$session
WHERE type = 'USER' AND status = 'ACTIVE'
ORDER BY last_call_et DESC
FETCH FIRST 25 ROWS ONLY`,
          restrictedHint:
            "DBA view v$session requires SELECT_CATALOG_ROLE or SELECT ON v_$session privilege.",
        },
        {
          id: "locks",
          title: "Locked Objects (v$locked_object)",
          sql: `SELECT lo.session_id, lo.oracle_username, lo.os_user_name, lo.locked_mode, ao.owner, ao.object_name
FROM v$locked_object lo
JOIN all_objects ao ON ao.object_id = lo.object_id
FETCH FIRST 25 ROWS ONLY`,
          restrictedHint:
            "DBA view v$locked_object requires SELECT_CATALOG_ROLE or SELECT ON v_$locked_object privilege.",
        },
      ],
    };
  }

  if (e.includes("mysql") || e.includes("maria")) {
    return {
      engine: "mysql",
      checks: [
        {
          id: "sessions",
          title: "Process List (information_schema.processlist)",
          sql: `SELECT ID, USER, HOST, DB, COMMAND, TIME AS duration_secs, STATE, LEFT(INFO, 200) AS query_preview
FROM information_schema.processlist
WHERE COMMAND <> 'Sleep'
ORDER BY TIME DESC
LIMIT 25`,
        },
      ],
    };
  }

  return { engine: e || "unknown", checks: [] };
}

export function formatHealthReport(connectionInfo, engine, checkResults) {
  const md = [
    `## Database Health Report`,
    `- **Connection:** \`${connectionInfo.name || connectionInfo.id || "unknown"}\``,
    `- **Engine:** \`${engine}\``,
  ];
  for (const chk of checkResults) {
    md.push(`\n### ${chk.title}`);
    if (chk.error) {
      md.push(`> **Warning / Restricted:** ${chk.error}`);
    } else if (!chk.rows.length) {
      md.push(`_No issues / 0 rows returned._`);
    } else {
      md.push(renderMarkdownTable(chk.columns, chk.rows));
    }
  }
  return md.join("\n");
}

// ---------------------------------------------------------------------------
// 5. Deterministic PII / Secret Masking (Pure Logic)
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "private_key",
  "access_key",
];
const EMAIL_PATTERNS = ["email", "e_mail"];
const NUMERIC_ID_PATTERNS = [
  "msisdn",
  "phone",
  "no_hp",
  "hp",
  "nik",
  "ktp",
  "ssn",
  "card_number",
  "card_no",
  "npwp",
];
const ADDRESS_PATTERNS = ["address", "alamat"];

export function classifySensitiveColumn(colName, extraColumns = []) {
  const lower = String(colName || "").toLowerCase().trim();
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  const extraSet = new Set((extraColumns || []).map((c) => String(c).toLowerCase().trim()));

  const matchesList = (patterns) =>
    patterns.some((p) => lower === p || lower.includes(p) || tokens.includes(p));

  if (matchesList(SECRET_PATTERNS)) return "secret";
  if (matchesList(EMAIL_PATTERNS)) return "email";
  if (matchesList(NUMERIC_ID_PATTERNS)) return "numeric_id";
  if (matchesList(ADDRESS_PATTERNS)) return "address";
  if (extraSet.has(lower)) return "extra";
  return null;
}

export function isSensitiveColumn(colName, extraColumns = []) {
  return classifySensitiveColumn(colName, extraColumns) !== null;
}

export function maskValue(value, category) {
  if (value === null || value === undefined || value === "") return value;
  const str = String(value);

  if (category === "secret") {
    return "[REDACTED]";
  }

  if (category === "email") {
    const atIdx = str.indexOf("@");
    if (atIdx > 0) {
      const domain = str.slice(atIdx);
      return `${str[0]}***${domain}`;
    }
    return `${str[0]}***`;
  }

  if (category === "numeric_id") {
    if (str.length <= 6) {
      return `${str.slice(0, 2)}****`;
    }
    const prefixLen = Math.min(4, Math.floor(str.length / 3));
    const suffixLen = str.length >= 10 ? 4 : 3;
    return `${str.slice(0, prefixLen)}****${str.slice(-suffixLen)}`;
  }

  // address or extra custom sensitive column
  if (str.length <= 6) return "[REDACTED]";
  return `${str.slice(0, 3)}****${str.slice(-2)}`;
}

export function maskRows(columns, rows, extraColumns = []) {
  const colCategories = new Map();
  const maskedColumns = [];

  for (const col of columns) {
    const cat = classifySensitiveColumn(col, extraColumns);
    if (cat) {
      colCategories.set(col, cat);
      maskedColumns.push(col);
    }
  }

  const maskedRows = rows.map((row) => {
    const out = {};
    for (const col of columns) {
      const cat = colCategories.get(col);
      out[col] = cat ? maskValue(row[col], cat) : row[col];
    }
    return out;
  });

  const markdown = [
    `## Masked Query Result (${maskedRows.length} rows)`,
    `- **Masked columns (${maskedColumns.length}):** ${maskedColumns.length ? maskedColumns.join(", ") : "None"}`,
    "",
    renderMarkdownTable(columns, maskedRows),
  ].join("\n");

  return {
    columns,
    rows: maskedRows,
    row_count: maskedRows.length,
    masked_columns: maskedColumns,
    markdown,
  };
}

// ---------------------------------------------------------------------------
// 6. Data Diff (Pure Logic)
// ---------------------------------------------------------------------------

function makeRowKey(row, pkColumns) {
  return pkColumns.map((pk) => JSON.stringify(row[pk] ?? null)).join("|");
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (typeof a === "object" || typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return String(a) === String(b);
}

export function diffDataRows({ table, primaryKeyColumns, sourceRows, targetRows, dialect = "postgres" }) {
  const srcMap = new Map();
  const tgtMap = new Map();

  for (const row of sourceRows || []) {
    srcMap.set(makeRowKey(row, primaryKeyColumns), row);
  }
  for (const row of targetRows || []) {
    tgtMap.set(makeRowKey(row, primaryKeyColumns), row);
  }

  const addedRows = [];
  const removedRows = [];
  const changedRows = [];
  const syncSql = [];

  // Rows present in source but missing in target -> would be INSERTed into target
  for (const [key, sRow] of srcMap.entries()) {
    if (!tgtMap.has(key)) {
      addedRows.push(sRow);
    }
  }

  // Rows present in target but missing in source -> removed from source
  for (const [key, tRow] of tgtMap.entries()) {
    if (!srcMap.has(key)) {
      removedRows.push(tRow);
    }
  }

  // Rows present in both -> compare non-PK columns
  for (const [key, sRow] of srcMap.entries()) {
    if (!tgtMap.has(key)) continue;
    const tRow = tgtMap.get(key);
    const allCols = [...new Set([...Object.keys(sRow), ...Object.keys(tRow)])];
    const diffs = {};
    for (const col of allCols) {
      if (!valuesEqual(sRow[col], tRow[col])) {
        diffs[col] = { before: tRow[col] ?? null, after: sRow[col] ?? null };
      }
    }
    if (Object.keys(diffs).length > 0) {
      const pkObj = {};
      for (const pk of primaryKeyColumns) pkObj[pk] = sRow[pk];
      changedRows.push({ primary_key: pkObj, changes: diffs, source_row: sRow, target_row: tRow });
    }
  }

  const upsertRows = [...addedRows, ...changedRows.map((c) => c.source_row)];
  const pkSet = new Set(primaryKeyColumns.map((c) => c.toLowerCase()));

  for (const row of upsertRows.slice(0, 50)) {
    const cols = Object.keys(row);
    const vals = cols.map((c) => sqlLiteral(row[c]));
    const nonPkCols = cols.filter((c) => !pkSet.has(c.toLowerCase()));

    if (dialect === "oracle") {
      const onExpr = primaryKeyColumns.map((pk) => `t.${pk} = s.${pk}`).join(" AND ");
      const selectDual = cols.map((c, i) => `${vals[i]} AS ${c}`).join(", ");
      const updateSet = nonPkCols.map((c) => `t.${c} = s.${c}`).join(", ");
      syncSql.push(
        `MERGE INTO ${table} t USING (SELECT ${selectDual} FROM dual) s ON (${onExpr})` +
          (updateSet ? ` WHEN MATCHED THEN UPDATE SET ${updateSet}` : "") +
          ` WHEN NOT MATCHED THEN INSERT (${cols.join(", ")}) VALUES (${cols.map((c) => `s.${c}`).join(", ")});`
      );
    } else {
      const updateClause = nonPkCols.length
        ? `DO UPDATE SET ${nonPkCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`
        : "DO NOTHING";
      syncSql.push(
        `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${vals.join(", ")}) ON CONFLICT (${primaryKeyColumns.join(", ")}) ${updateClause};`
      );
    }
  }

  const md = [
    `## Data Diff Report for \`${table}\``,
    `- **Primary Key:** \`${primaryKeyColumns.join(", ")}\``,
    `- **Source Rows Scanned:** ${(sourceRows || []).length}`,
    `- **Target Rows Scanned:** ${(targetRows || []).length}`,
    `- **Added (source only):** ${addedRows.length}`,
    `- **Removed (target only):** ${removedRows.length}`,
    `- **Changed:** ${changedRows.length}`,
  ];

  if (changedRows.length > 0) {
    md.push("", `### Sample Changed Rows (up to 10)`);
    for (const ch of changedRows.slice(0, 10)) {
      const pkLabel = JSON.stringify(ch.primary_key);
      const colDiffs = Object.entries(ch.changes)
        .map(([col, d]) => `\`${col}\`: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`)
        .join("; ");
      md.push(`- PK ${pkLabel}: ${colDiffs}`);
    }
  }

  if (syncSql.length > 0) {
    md.push("", `### Sync Preview SQL (Read-Only — Not Executed)`, "```sql", ...syncSql, "```");
  }

  return {
    table,
    primary_key_columns: primaryKeyColumns,
    summary: {
      source_count: (sourceRows || []).length,
      target_count: (targetRows || []).length,
      added_count: addedRows.length,
      removed_count: removedRows.length,
      changed_count: changedRows.length,
    },
    added_rows: addedRows,
    removed_rows: removedRows,
    changed_rows: changedRows,
    sync_preview_sql: syncSql,
    markdown: md.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// 7. DDL / DML Rollback Generator (Pure Logic)
// ---------------------------------------------------------------------------

export function generateDdlRollback(sql, { timestamp = null } = {}) {
  const ts =
    timestamp ||
    new Date()
      .toISOString()
      .replace(/[-:T.Z]/g, "")
      .slice(0, 14);

  const statements = String(sql || "")
    .split(/;(?=(?:[^']*'[^']*')*[^']*$)/)
    .map((s) => s.trim())
    .filter(Boolean);

  const rollbackStatements = [];
  const warnings = [];
  const dryRunTargets = [];

  for (const stmt of statements) {
    // 1. CREATE [UNIQUE] INDEX
    let m = stmt.match(
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)\s+ON\s+/i
    );
    if (m) {
      rollbackStatements.push(`DROP INDEX IF EXISTS ${m[1]};`);
      continue;
    }

    // 2. CREATE TABLE
    m = stmt.match(
      /^CREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)/i
    );
    if (m) {
      rollbackStatements.push(`DROP TABLE IF EXISTS ${m[1]};`);
      continue;
    }

    // 3. ALTER TABLE ... ADD [COLUMN]
    m = stmt.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)\s+ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$]*)/i
    );
    if (m && !/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK)$/i.test(m[2])) {
      rollbackStatements.push(`ALTER TABLE ${m[1]} DROP COLUMN IF EXISTS ${m[2]};`);
      continue;
    }

    // 4. ALTER TABLE ... RENAME COLUMN a TO b
    m = stmt.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)\s+RENAME\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_$]*)\s+TO\s+([A-Za-z_][A-Za-z0-9_$]*)/i
    );
    if (m) {
      rollbackStatements.push(`ALTER TABLE ${m[1]} RENAME COLUMN ${m[3]} TO ${m[2]};`);
      continue;
    }

    // 5. ALTER TABLE t1 RENAME TO t2
    m = stmt.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)\s+RENAME\s+TO\s+([A-Za-z_][A-Za-z0-9_$.]*)/i
    );
    if (m) {
      rollbackStatements.push(`ALTER TABLE ${m[2]} RENAME TO ${m[1]};`);
      continue;
    }

    // 6. ALTER TABLE ... ALTER COLUMN c SET/DROP NOT NULL
    m = stmt.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_$.]*)\s+ALTER\s+(?:COLUMN\s+)?([A-Za-z_][A-Za-z0-9_$]*)\s+(SET|DROP)\s+NOT\s+NULL/i
    );
    if (m) {
      const inverse = m[3].toUpperCase() === "SET" ? "DROP" : "SET";
      rollbackStatements.push(`ALTER TABLE ${m[1]} ALTER COLUMN ${m[2]} ${inverse} NOT NULL;`);
      continue;
    }

    // 7. UPDATE <table> SET ... [WHERE <cond>]
    m = stmt.match(/^UPDATE\s+([A-Za-z_][A-Za-z0-9_$.]*)\s+SET\s+([\s\S]+)$/i);
    if (m) {
      const table = m[1];
      const whereMatch = m[2].match(/\bWHERE\b([\s\S]+)$/i);
      const whereClause = whereMatch ? whereMatch[1].trim() : null;
      const bakTable = `${table.split(".").pop()}_bak_${ts}`;
      if (!whereClause) {
        warnings.push(`CRITICAL: Full-table mutation without WHERE clause! (${stmt.slice(0, 80)})`);
      } else {
        dryRunTargets.push({ operation: "UPDATE", table, where_clause: whereClause });
      }
      rollbackStatements.push(
        `-- Step 1 (Run BEFORE UPDATE): Snapshot affected rows`,
        `CREATE TABLE ${bakTable} AS SELECT * FROM ${table}${whereClause ? ` WHERE ${whereClause}` : ""};`,
        `-- Step 2 (Rollback template if needed): Restore from ${bakTable}`,
        `-- UPDATE ${table} t SET <col> = b.<col> FROM ${bakTable} b WHERE t.<pk> = b.<pk>;`
      );
      continue;
    }

    // 8. DELETE FROM <table> [WHERE <cond>]
    m = stmt.match(/^DELETE\s+FROM\s+([A-Za-z_][A-Za-z0-9_$.]*)(?:\s+WHERE\s+([\s\S]+))?$/i);
    if (m) {
      const table = m[1];
      const whereClause = m[2] ? m[2].trim() : null;
      const bakTable = `${table.split(".").pop()}_bak_${ts}`;
      if (!whereClause) {
        warnings.push(`CRITICAL: Full-table mutation without WHERE clause! (${stmt.slice(0, 80)})`);
      } else {
        dryRunTargets.push({ operation: "DELETE", table, where_clause: whereClause });
      }
      rollbackStatements.push(
        `-- Step 1 (Run BEFORE DELETE): Snapshot rows to be deleted`,
        `CREATE TABLE ${bakTable} AS SELECT * FROM ${table}${whereClause ? ` WHERE ${whereClause}` : ""};`,
        `-- Step 2 (Rollback): Re-insert deleted rows from ${bakTable}`,
        `INSERT INTO ${table} SELECT * FROM ${bakTable};`
      );
      continue;
    }

    warnings.push(`Could not auto-generate exact inverse for statement: ${stmt.slice(0, 100)}`);
    rollbackStatements.push(`-- Manual rollback required for: ${stmt}`);
  }

  return {
    statement_count: statements.length,
    rollback_sql: rollbackStatements.join("\n"),
    rollback_statements: rollbackStatements,
    warnings,
    dry_run_targets: dryRunTargets,
  };
}

// ---------------------------------------------------------------------------
// Upstream Child Process Client (JSON-RPC 2.0 over stdio)
// ---------------------------------------------------------------------------

export class UpstreamClient {
  constructor(binaryPath = resolveUpstreamBinary(), extraArgs = []) {
    this.binaryPath = binaryPath;
    this.extraArgs = extraArgs;
    this.child = null;
    this.nextId = 1_000_000;
    this.pending = new Map();
    this.notificationHandler = null;
    this.closed = false;
  }

  start(onNotification = null) {
    if (this.child) return;
    if (!existsSync(this.binaryPath)) {
      throw new Error(`Upstream DBX MCP binary not found at: ${this.binaryPath}`);
    }
    this.notificationHandler = onNotification;
    this.child = spawn(this.binaryPath, this.extraArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    });

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        process.stderr.write(`[mcp-pro-bridge] Failed to parse upstream stdout: ${err.message}\n`);
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(Object.assign(new Error(msg.error.message || "Upstream RPC error"), { rpcError: msg.error }));
        } else {
          entry.resolve(msg.result);
        }
      } else if (this.notificationHandler && msg.method) {
        this.notificationHandler(msg);
      }
    });

    this.child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });

    this.child.on("error", (err) => {
      this._rejectAll(new Error(`Upstream process error: ${err.message}`));
    });

    this.child.on("exit", (code, signal) => {
      this.closed = true;
      this._rejectAll(
        new Error(`Upstream dbx-mcp exited (code=${code ?? "null"}, signal=${signal ?? "null"})`)
      );
    });
  }

  _rejectAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  request(method, params = {}, timeoutMs = 60_000) {
    if (!this.child || this.closed) {
      return Promise.reject(new Error("Upstream dbx-mcp process is not running"));
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Upstream request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    if (!this.child || this.closed) return;
    const payload = params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  callTool(name, args = {}, timeoutMs = 60_000) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  stop() {
    if (this.child && !this.closed) {
      this.closed = true;
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      this.child.kill();
    }
  }
}

// ---------------------------------------------------------------------------
// Pro Tool Handlers (Orchestrating Upstream DBX Tools)
// ---------------------------------------------------------------------------

function buildConnArgs(args, prefix = "") {
  const out = {};
  const idKey = prefix ? `${prefix}_connection_id` : "connection_id";
  const nameKey = prefix ? `${prefix}_connection_name` : "connection_name";
  const dbKey = prefix ? `${prefix}_database` : "database";
  const schemaKey = prefix ? `${prefix}_schema` : "schema";

  if (args[idKey]) out.connection_id = args[idKey];
  if (args[nameKey]) out.connection_name = args[nameKey];
  if (args[dbKey]) out.database = args[dbKey];
  if (args[schemaKey]) out.schema = args[schemaKey];
  return out;
}

function makeToolResponse(structuredContent, markdownText) {
  return {
    content: [{ type: "text", text: markdownText }],
    structuredContent,
  };
}

async function handleSchemaDiff(upstream, args) {
  const maxTables = clampInt(args.max_tables, 25, 1, 100);
  const srcBase = buildConnArgs(args, "source");
  const tgtBase = buildConnArgs(args, "target");

  const [srcTablesRes, tgtTablesRes] = await Promise.all([
    upstream.callTool("dbx_list_tables", srcBase),
    upstream.callTool("dbx_list_tables", tgtBase),
  ]);

  let srcList = extractTables(srcTablesRes);
  let tgtList = extractTables(tgtTablesRes);

  if (Array.isArray(args.tables) && args.tables.length > 0) {
    const wanted = new Set(args.tables.map((t) => String(t).toLowerCase()));
    srcList = srcList.filter((t) => wanted.has(t.toLowerCase()));
    tgtList = tgtList.filter((t) => wanted.has(t.toLowerCase()));
  }

  srcList = srcList.slice(0, maxTables);
  tgtList = tgtList.slice(0, maxTables);

  const fetchSchemas = async (base, tableNames) => {
    const map = new Map();
    await runWithConcurrency(tableNames, 5, async (table) => {
      const desc = await upstream.callTool("dbx_describe_table", { ...base, table });
      map.set(table, extractColumns(desc));
    });
    return map;
  };

  const [srcSchemas, tgtSchemas] = await Promise.all([
    fetchSchemas(srcBase, srcList),
    fetchSchemas(tgtBase, tgtList),
  ]);

  const diff = diffSchemas(srcSchemas, tgtSchemas);
  const { markdown, ...structured } = diff;
  return makeToolResponse(structured, markdown);
}

async function handleExportErdMermaid(upstream, args) {
  const maxTables = clampInt(args.max_tables, 20, 1, 50);
  const base = buildConnArgs(args);

  const tablesRes = await upstream.callTool("dbx_list_tables", base);
  let tableList = extractTables(tablesRes);

  if (Array.isArray(args.tables) && args.tables.length > 0) {
    const wanted = new Set(args.tables.map((t) => String(t).toLowerCase()));
    tableList = tableList.filter((t) => wanted.has(t.toLowerCase()));
  }
  tableList = tableList.slice(0, maxTables);

  const tableSchemas = new Map();
  await runWithConcurrency(tableList, 5, async (table) => {
    const desc = await upstream.callTool("dbx_describe_table", { ...base, table });
    tableSchemas.set(table, extractColumns(desc));
  });

  const erd = generateErdMermaid(tableSchemas);
  const { markdown, ...structured } = erd;
  return makeToolResponse(structured, markdown);
}

async function handleIndexAdvisor(upstream, args) {
  if (!args.sql || !String(args.sql).trim()) {
    throw new Error("Parameter 'sql' is required for dbx_index_advisor.");
  }
  const explainArgs = {
    ...buildConnArgs(args),
    sql: args.sql,
  };
  if (args.timeout_secs != null) explainArgs.timeout_secs = args.timeout_secs;

  const explainRes = await upstream.callTool("dbx_explain_query", explainArgs);
  assertUpstreamResult(explainRes, "dbx_explain_query");
  const summary = explainRes.structuredContent?.summary ?? {};

  const analysis = analyzeIndexOpportunities(args.sql, summary);
  const { markdown, ...structured } = analysis;
  return makeToolResponse(structured, markdown);
}

async function handleDbHealth(upstream, args) {
  const connRes = await upstream.callTool("dbx_list_connections", {});
  const connections = extractConnections(connRes);

  const matched = connections.find(
    (c) =>
      (args.connection_id && c.id === args.connection_id) ||
      (args.connection_name && c.name.toLowerCase() === String(args.connection_name).toLowerCase())
  );
  const engine = matched?.db_type || "unknown";
  const plan = buildHealthQueries(engine);

  if (plan.checks.length === 0) {
    const msg = `Unsupported or undetected database engine '${engine}' for dbx_db_health.`;
    return makeToolResponse({ engine, connection: matched || null, checks: [], note: msg }, msg);
  }

  const base = buildConnArgs(args);
  delete base.schema;

  const checkResults = [];
  for (const chk of plan.checks) {
    try {
      const qRes = await upstream.callTool("dbx_query", {
        ...base,
        sql: chk.sql,
        max_rows: 50,
      });
      const parsed = extractQueryResult(qRes);
      checkResults.push({
        id: chk.id,
        title: chk.title,
        columns: parsed.columns,
        rows: parsed.rows,
        row_count: parsed.row_count,
        error: null,
      });
    } catch (err) {
      const hint = chk.restrictedHint ? ` (${chk.restrictedHint})` : "";
      checkResults.push({
        id: chk.id,
        title: chk.title,
        columns: [],
        rows: [],
        row_count: 0,
        error: `${err.message}${hint}`,
      });
    }
  }

  const connInfo = matched || { id: args.connection_id, name: args.connection_name };
  const markdown = formatHealthReport(connInfo, plan.engine, checkResults);
  return makeToolResponse({ engine: plan.engine, connection: connInfo, checks: checkResults }, markdown);
}

async function handleQueryMasked(upstream, args) {
  if (!args.sql || !String(args.sql).trim()) {
    throw new Error("Parameter 'sql' is required for dbx_query_masked.");
  }
  const queryArgs = {
    ...buildConnArgs(args),
    sql: args.sql,
  };
  delete queryArgs.schema;
  if (args.timeout_secs != null) queryArgs.timeout_secs = args.timeout_secs;
  if (args.max_rows != null) queryArgs.max_rows = args.max_rows;

  const res = await upstream.callTool("dbx_query", queryArgs);
  const parsed = extractQueryResult(res);
  const masked = maskRows(parsed.columns, parsed.rows, args.extra_columns || []);
  const { markdown, ...structured } = masked;
  return makeToolResponse(structured, markdown);
}

async function handleDataDiff(upstream, args) {
  const maxRows = clampInt(args.max_rows, 200, 1, 500);
  if (!args.table) throw new Error("Parameter 'table' is required for dbx_data_diff.");
  if (!Array.isArray(args.primary_key_columns) || args.primary_key_columns.length === 0) {
    throw new Error("Parameter 'primary_key_columns' must be a non-empty array.");
  }
  const pkCols = args.primary_key_columns.map((c) => assertSafeIdentifier(c, "primary_key_column"));
  const safeWhere = assertSafeWhereClause(args.where_clause);

  const srcTable = qualifyTableName(args.table, args.source_schema);
  const tgtTable = qualifyTableName(args.table, args.target_schema);

  // Detect target engine for SQL dialect (Oracle MERGE vs Postgres/MySQL ON CONFLICT)
  let dialect = "postgres";
  try {
    const conns = extractConnections(await upstream.callTool("dbx_list_connections", {}));
    const tgtConn = conns.find(
      (c) =>
        (args.target_connection_id && c.id === args.target_connection_id) ||
        (args.target_connection_name &&
          c.name.toLowerCase() === String(args.target_connection_name).toLowerCase())
    );
    if (tgtConn?.db_type?.includes("oracle")) dialect = "oracle";
  } catch {
    // default to postgres dialect
  }

  const buildSelect = (tbl) => {
    const whereSql = safeWhere ? ` WHERE ${safeWhere}` : "";
    const orderSql = ` ORDER BY ${pkCols.join(", ")}`;
    return dialect === "oracle"
      ? `SELECT * FROM ${tbl}${whereSql}${orderSql} FETCH FIRST ${maxRows} ROWS ONLY`
      : `SELECT * FROM ${tbl}${whereSql}${orderSql} LIMIT ${maxRows}`;
  };

  const srcBase = buildConnArgs(args, "source");
  const tgtBase = buildConnArgs(args, "target");
  delete srcBase.schema;
  delete tgtBase.schema;

  const [srcRes, tgtRes] = await Promise.all([
    upstream.callTool("dbx_query", { ...srcBase, sql: buildSelect(srcTable), max_rows: maxRows }),
    upstream.callTool("dbx_query", { ...tgtBase, sql: buildSelect(tgtTable), max_rows: maxRows }),
  ]);

  const srcParsed = extractQueryResult(srcRes);
  const tgtParsed = extractQueryResult(tgtRes);

  const diff = diffDataRows({
    table: tgtTable,
    primaryKeyColumns: pkCols,
    sourceRows: srcParsed.rows,
    targetRows: tgtParsed.rows,
    dialect,
  });
  const { markdown, ...structured } = diff;
  return makeToolResponse(structured, markdown);
}

async function handleDdlRollback(upstream, args) {
  if (!args.sql || !String(args.sql).trim()) {
    throw new Error("Parameter 'sql' is required for dbx_ddl_rollback.");
  }
  const runDryRun = args.run_dry_run_count !== false;
  const plan = generateDdlRollback(args.sql);

  const dryRunResults = [];
  const hasConnection = Boolean(args.connection_id || args.connection_name);

  if (runDryRun && hasConnection && plan.dry_run_targets.length > 0) {
    const base = buildConnArgs(args);
    delete base.schema;

    for (const target of plan.dry_run_targets) {
      try {
        const safeTbl = qualifyTableName(target.table, args.schema);
        const safeWhere = assertSafeWhereClause(target.where_clause);
        const countSql = `SELECT COUNT(*) AS affected_rows FROM ${safeTbl} WHERE ${safeWhere}`;
        const res = await upstream.callTool("dbx_query", { ...base, sql: countSql, max_rows: 1 });
        const parsed = extractQueryResult(res);
        const row = parsed.rows[0] || {};
        const countVal = row.affected_rows ?? row.AFFECTED_ROWS ?? Object.values(row)[0] ?? null;
        dryRunResults.push({
          operation: target.operation,
          table: safeTbl,
          where_clause: safeWhere,
          affected_rows: countVal !== null ? Number(countVal) : null,
          error: null,
        });
      } catch (err) {
        dryRunResults.push({
          operation: target.operation,
          table: target.table,
          where_clause: target.where_clause,
          affected_rows: null,
          error: err.message,
        });
      }
    }
  }

  const md = [
    `## DDL / DML Rollback Plan (${plan.statement_count} statement(s))`,
  ];
  if (plan.warnings.length > 0) {
    md.push("", `### Warnings`);
    for (const w of plan.warnings) md.push(`- **${w}**`);
  }
  if (dryRunResults.length > 0) {
    md.push("", `### Dry-Run Affected Row Counts (Read-Only)`);
    for (const r of dryRunResults) {
      if (r.error) {
        md.push(`- \`${r.operation} ${r.table}\`: Error running dry-run count — ${r.error}`);
      } else {
        md.push(`- \`${r.operation} ${r.table}\`: **${r.affected_rows}** affected row(s)`);
      }
    }
  }
  md.push("", `### Rollback SQL`, "```sql", plan.rollback_sql, "```");

  return makeToolResponse(
    {
      statement_count: plan.statement_count,
      warnings: plan.warnings,
      dry_run_results: dryRunResults,
      rollback_sql: plan.rollback_sql,
    },
    md.join("\n")
  );
}

async function dispatchProTool(upstream, name, args = {}) {
  switch (name) {
    case "dbx_schema_diff":
      return handleSchemaDiff(upstream, args);
    case "dbx_export_erd_mermaid":
      return handleExportErdMermaid(upstream, args);
    case "dbx_index_advisor":
      return handleIndexAdvisor(upstream, args);
    case "dbx_db_health":
      return handleDbHealth(upstream, args);
    case "dbx_query_masked":
      return handleQueryMasked(upstream, args);
    case "dbx_data_diff":
      return handleDataDiff(upstream, args);
    case "dbx_ddl_rollback":
      return handleDdlRollback(upstream, args);
    default:
      throw new Error(`Unknown Pro tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Stdio MCP Bridge Server
// ---------------------------------------------------------------------------

function writeJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function startBridgeServer(binaryPath = resolveUpstreamBinary(), extraArgs = []) {
  const upstream = new UpstreamClient(binaryPath, extraArgs);
  upstream.start((notification) => {
    writeJsonRpc(notification);
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      writeJsonRpc({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      });
      return;
    }

    const isNotification = req.id === undefined || req.id === null;
    if (isNotification) {
      upstream.notify(req.method, req.params);
      return;
    }

    try {
      let result;
      if (req.method === "ping") {
        result = {};
      } else if (req.method === "tools/list") {
        const upstreamRes = await upstream.request("tools/list", req.params || {});
        const nativeTools = Array.isArray(upstreamRes?.tools) ? upstreamRes.tools : [];
        const nativeNames = new Set(nativeTools.map((t) => t.name));
        const merged = [
          ...nativeTools,
          ...PRO_TOOLS.filter((t) => !nativeNames.has(t.name)),
        ];
        result = { ...upstreamRes, tools: merged };
      } else if (req.method === "tools/call") {
        const toolName = req.params?.name;
        const toolArgs = req.params?.arguments || {};
        if (PRO_TOOL_NAMES.has(toolName)) {
          try {
            result = await dispatchProTool(upstream, toolName, toolArgs);
          } catch (toolErr) {
            result = {
              content: [{ type: "text", text: `Error [${toolName}]: ${toolErr.message}` }],
              isError: true,
            };
          }
        } else {
          result = await upstream.request("tools/call", req.params || {});
        }
      } else {
        // Transparently proxy initialize, resources/*, prompts/*, etc.
        result = await upstream.request(req.method, req.params || {});
      }

      writeJsonRpc({ jsonrpc: "2.0", id: req.id, result });
    } catch (err) {
      const rpcError = err.rpcError || {
        code: -32603,
        message: err.message || "Internal bridge error",
      };
      writeJsonRpc({ jsonrpc: "2.0", id: req.id, error: rpcError });
    }
  });

  const shutdown = () => {
    upstream.stop();
    process.exit(0);
  };

  rl.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return upstream;
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isMain) {
  startBridgeServer(resolveUpstreamBinary(), process.argv.slice(2));
}
