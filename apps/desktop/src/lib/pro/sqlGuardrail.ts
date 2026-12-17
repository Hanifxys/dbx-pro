export type EnvTier = "prod" | "preprod" | "dev";

export interface EnvTierInfo {
  tier: EnvTier;
  label: string;
}

export type SqlGuardrailSeverity = "critical" | "warning" | "info";

export interface SqlGuardrailFinding {
  severity: SqlGuardrailSeverity;
  code: string;
  message: string;
}

export function detectEnvTier(connectionName: string, dbType?: string): EnvTierInfo {
  const name = connectionName.trim().toLowerCase();
  const type = (dbType ?? "").trim().toLowerCase();
  const isOracle = type.includes("oracle");

  if (/(?:pre[\s_-]?prod|non[\s_-]?prod|staging|(?:^|[\s_-])stg(?:$|[\s_-])|(?:^|[\s_-])pre(?:$|[\s_-]))/i.test(name)) {
    return { tier: "preprod", label: "PREPROD" };
  }

  if (isOracle) {
    return { tier: "prod", label: "PROD / ORACLE" };
  }

  if (/prod/i.test(name) && !/(?:pre|non)[\s_-]?prod/i.test(name)) {
    return { tier: "prod", label: "PROD" };
  }

  return { tier: "dev", label: "DEV" };
}

function stripSqlComments(sql: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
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

    if (!inSingle && !inDouble) {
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

    if (ch === "'" && !inDouble) {
      out += ch;
      if (inSingle && next === "'") {
        out += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }

    out += ch;
  }

  return out;
}

function maskSqlStringLiterals(sql: string): string {
  let out = "";
  let inSingle = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'") {
      if (!inSingle) {
        inSingle = true;
        out += "'";
      } else if (next === "'") {
        i += 1;
      } else {
        inSingle = false;
        out += "'";
      }
      continue;
    }

    if (!inSingle) {
      out += ch;
    }
  }

  return out;
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (ch === ";" && !inSingle && !inDouble) {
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

export function analyzeSqlRealtime(sql: string, envTier: EnvTier): SqlGuardrailFinding[] {
  if (!sql.trim()) return [];

  const commentStripped = stripSqlComments(sql);
  const rawStatements = splitSqlStatements(commentStripped);
  const findings: SqlGuardrailFinding[] = [];
  const seen = new Set<string>();

  const pushFinding = (finding: SqlGuardrailFinding) => {
    const key = `${finding.code}:${finding.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  for (const rawStmt of rawStatements) {
    const stmt = maskSqlStringLiterals(rawStmt).trim();
    if (!stmt) continue;

    if (/^update\b/i.test(stmt) && !/\bwhere\b/i.test(stmt)) {
      pushFinding({
        severity: "critical",
        code: "UPDATE_NO_WHERE",
        message: "UPDATE without WHERE clause will modify every row in the table.",
      });
    }

    if (/^delete\b/i.test(stmt) && !/\bwhere\b/i.test(stmt)) {
      pushFinding({
        severity: "critical",
        code: "DELETE_NO_WHERE",
        message: "DELETE without WHERE clause will remove every row from the table.",
      });
    }

    if (/^(?:drop|truncate)\b/i.test(stmt) || /\b(?:drop\s+(?:table|database|schema|index|view|sequence|procedure|function|trigger)|truncate\s+table)\b/i.test(stmt)) {
      pushFinding({
        severity: "critical",
        code: "DESTRUCTIVE_DDL",
        message: "Destructive DROP / TRUNCATE statement detected.",
      });
    }

    if (/\bselect\s+(?:all\s+|distinct\s+|top\s+\d+\s+)?(?:\w+\.)?\*(?:\s|,|\bfrom\b|$)/i.test(stmt)) {
      pushFinding({
        severity: "warning",
        code: "SELECT_STAR",
        message: "SELECT * fetches unnecessary columns and breaks schema stability.",
      });
    }

    if (/\b(?:i?like)\s+'%/i.test(rawStmt)) {
      pushFinding({
        severity: "warning",
        code: "LEADING_WILDCARD_LIKE",
        message: "Leading wildcard LIKE '%...' prevents B-Tree index usage (full scan).",
      });
    }

    if (
      (envTier === "prod" || envTier === "preprod") &&
      /^(?:select|with)\b/i.test(stmt) &&
      /\bfrom\b/i.test(stmt) &&
      !/\b(?:limit|fetch\s+(?:first|next)|top\s+\d+|rownum)\b/i.test(stmt)
    ) {
      pushFinding({
        severity: "info",
        code: "UNBOUNDED_SELECT",
        message: `Unbounded SELECT on ${envTier.toUpperCase()} without LIMIT / FETCH / TOP / ROWNUM.`,
      });
    }
  }

  return findings;
}

export function generateQuickRollbackSql(sql: string): string | null {
  const commentStripped = stripSqlComments(sql).trim();
  if (!commentStripped) return null;

  const statements = splitSqlStatements(commentStripped);
  const stmt = statements[statements.length - 1]?.trim();
  if (!stmt) return null;

  const alterAddMatch = stmt.match(
    /^alter\s+table\s+([`"[\]\w.]+)\s+add\s+(?:column\s+)?([`"[\]\w]+)/i,
  );
  if (alterAddMatch) {
    const [, tableName, columnName] = alterAddMatch;
    return [
      `-- Dry-run check`,
      `SELECT COUNT(*) AS affected_rows FROM ${tableName};`,
      `-- Rollback`,
      `ALTER TABLE ${tableName} DROP COLUMN ${columnName};`,
    ].join("\n");
  }

  const createIndexMatch = stmt.match(
    /^create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?([`"[\]\w.]+)\s+on\s+([`"[\]\w.]+)/i,
  );
  if (createIndexMatch) {
    const [, indexName, tableName] = createIndexMatch;
    return [
      `-- Rollback`,
      `DROP INDEX ${indexName};`,
      `-- MySQL syntax: DROP INDEX ${indexName} ON ${tableName};`,
    ].join("\n");
  }

  const createTableMatch = stmt.match(
    /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?table\s+(?:if\s+not\s+exists\s+)?([`"[\]\w.]+)/i,
  );
  if (createTableMatch) {
    const [, tableName] = createTableMatch;
    return [
      `-- Dry-run check`,
      `SELECT COUNT(*) AS row_count FROM ${tableName};`,
      `-- Rollback`,
      `DROP TABLE IF EXISTS ${tableName};`,
    ].join("\n");
  }

  const updateMatch = stmt.match(
    /^update\s+([`"[\]\w.]+)\s+set\s+[\s\S]*?(?:\bwhere\s+([\s\S]+))?$/i,
  );
  if (updateMatch) {
    const [, tableName, rawWhere] = updateMatch;
    const whereClause = rawWhere?.trim() ? ` WHERE ${rawWhere.trim()}` : "";
    return [
      `-- Dry-run check`,
      `SELECT COUNT(*) AS rows_to_update FROM ${tableName}${whereClause};`,
      `-- Snapshot rows before executing UPDATE`,
      `SELECT * FROM ${tableName}${whereClause};`,
      `-- Rollback template (restore captured values from snapshot)`,
      `-- UPDATE ${tableName} SET <col> = <previous_value>${whereClause};`,
    ].join("\n");
  }

  const deleteMatch = stmt.match(
    /^delete\s+(?:from\s+)?([`"[\]\w.]+)(?:\s+where\s+([\s\S]+))?$/i,
  );
  if (deleteMatch) {
    const [, tableName, rawWhere] = deleteMatch;
    const whereClause = rawWhere?.trim() ? ` WHERE ${rawWhere.trim()}` : "";
    return [
      `-- Dry-run check`,
      `SELECT COUNT(*) AS rows_to_delete FROM ${tableName}${whereClause};`,
      `-- Snapshot rows before executing DELETE`,
      `SELECT * FROM ${tableName}${whereClause};`,
      `-- Rollback template`,
      `-- INSERT INTO ${tableName} SELECT * FROM ${tableName}_backup${whereClause};`,
    ].join("\n");
  }

  return null;
}
