export interface SideBySideEnvResult {
  columns: readonly string[];
  rows: readonly unknown[][];
  executionTimeMs?: number;
}

export interface MultiEnvAlignedRow {
  key: string;
  status: "match" | "diff" | "only_left" | "only_right";
  leftRowIdx: number | null;
  rightRowIdx: number | null;
  leftCells: unknown[];
  rightCells: unknown[];
  diffColIndexes: number[];
}

export interface MultiEnvCompareResult {
  columns: string[];
  leftOnlyColumns: string[];
  rightOnlyColumns: string[];
  matchedBy: string;
  keyColumnName: string | null;
  leftRows: number;
  rightRows: number;
  diffCells: number;
  onlyLeft: number;
  onlyRight: number;
  matchedRows: number;
  diffRows: number;
  alignedRows: MultiEnvAlignedRow[];
}

const PK_LIKE_EXACT = new Set([
  "id",
  "uuid",
  "guid",
  "msisdn",
  "order_id",
  "user_id",
  "customer_id",
  "account_id",
  "trx_id",
  "transaction_id",
  "code",
  "key",
]);

function normalizeCellKey(value: unknown): string {
  if (value === null) return "__NULL__";
  if (value === undefined) return "__UNDEF__";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return `${typeof value}:${String(value)}`;
}

function cellsEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === "object" && typeof b === "object") {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

function isUniqueKeyColumn(rows: readonly unknown[][], colIndex: number): boolean {
  if (rows.length === 0) return true;
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const val = rows[i]?.[colIndex];
    if (val === null || val === undefined) return false;
    const key = normalizeCellKey(val);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function detectPkColumn(
  leftCols: readonly string[],
  leftRows: readonly unknown[][],
  rightCols: readonly string[],
  rightRows: readonly unknown[][],
): { leftIdx: number; rightIdx: number; name: string } | null {
  const rightMap = new Map<string, number>();
  for (let i = 0; i < rightCols.length; i += 1) {
    const key = rightCols[i].toLowerCase();
    if (!rightMap.has(key)) rightMap.set(key, i);
  }

  const candidates: Array<{ leftIdx: number; rightIdx: number; name: string; priority: number }> = [];

  for (let i = 0; i < leftCols.length; i += 1) {
    const name = leftCols[i];
    const lower = name.toLowerCase();
    const rightIdx = rightMap.get(lower);
    if (rightIdx === undefined) continue;

    let priority = -1;
    if (lower === "id") priority = 0;
    else if (PK_LIKE_EXACT.has(lower)) priority = 1;
    else if (lower.endsWith("_id") || lower.endsWith("_code") || lower.endsWith("_key")) priority = 2;

    if (priority >= 0) {
      candidates.push({ leftIdx: i, rightIdx, name, priority });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.leftIdx - b.leftIdx);

  for (const cand of candidates) {
    if (isUniqueKeyColumn(leftRows, cand.leftIdx) && isUniqueKeyColumn(rightRows, cand.rightIdx)) {
      return { leftIdx: cand.leftIdx, rightIdx: cand.rightIdx, name: cand.name };
    }
  }

  return null;
}

function projectRow(
  row: readonly unknown[],
  sourceIndexByColumn: Map<string, number>,
  targetColumns: readonly string[],
): unknown[] {
  return targetColumns.map((col) => {
    const idx = sourceIndexByColumn.get(col);
    return idx === undefined ? undefined : row[idx];
  });
}

function buildColumnMap(columns: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < columns.length; i += 1) {
    if (!map.has(columns[i])) map.set(columns[i], i);
  }
  return map;
}

export function compareSideBySideResults(
  leftResult: SideBySideEnvResult,
  rightResult: SideBySideEnvResult,
  keyColumnIndex?: number,
): MultiEnvCompareResult {
  const leftCols = [...leftResult.columns];
  const rightCols = [...rightResult.columns];
  const leftSet = new Set(leftCols);
  const rightSet = new Set(rightCols);

  const columns = [...leftCols, ...rightCols.filter((c) => !leftSet.has(c))];
  const leftOnlyColumns = leftCols.filter((c) => !rightSet.has(c));
  const rightOnlyColumns = rightCols.filter((c) => !leftSet.has(c));

  const leftColMap = buildColumnMap(leftCols);
  const rightColMap = buildColumnMap(rightCols);

  let pkMatch: { leftIdx: number; rightIdx: number; name: string } | null = null;
  if (keyColumnIndex !== undefined && keyColumnIndex >= 0 && keyColumnIndex < columns.length) {
    const colName = columns[keyColumnIndex];
    const lIdx = leftColMap.get(colName);
    const rIdx = rightColMap.get(colName);
    if (lIdx !== undefined && rIdx !== undefined) {
      pkMatch = { leftIdx: lIdx, rightIdx: rIdx, name: colName };
    }
  } else if (keyColumnIndex === undefined) {
    pkMatch = detectPkColumn(leftCols, leftResult.rows, rightCols, rightResult.rows);
  }

  const alignedRows: MultiEnvAlignedRow[] = [];
  let diffCells = 0;
  let onlyLeft = 0;
  let onlyRight = 0;
  let matchedRows = 0;
  let diffRows = 0;

  if (pkMatch) {
    const rightByKey = new Map<string, { idx: number; row: readonly unknown[] }>();
    const rightDuplicateKeys = new Set<string>();

    for (let r = 0; r < rightResult.rows.length; r += 1) {
      const row = rightResult.rows[r];
      const key = normalizeCellKey(row[pkMatch.rightIdx]);
      if (rightByKey.has(key)) {
        rightDuplicateKeys.add(key);
      } else {
        rightByKey.set(key, { idx: r, row });
      }
    }

    if (rightDuplicateKeys.size === 0) {
      const consumedRight = new Set<number>();

      for (let l = 0; l < leftResult.rows.length; l += 1) {
        const leftRaw = leftResult.rows[l];
        const key = normalizeCellKey(leftRaw[pkMatch.leftIdx]);
        const displayKey = String(leftRaw[pkMatch.leftIdx] ?? `#${l + 1}`);
        const leftCells = projectRow(leftRaw, leftColMap, columns);
        const rightEntry = rightByKey.get(key);

        if (!rightEntry) {
          onlyLeft += 1;
          alignedRows.push({
            key: displayKey,
            status: "only_left",
            leftRowIdx: l,
            rightRowIdx: null,
            leftCells,
            rightCells: columns.map(() => undefined),
            diffColIndexes: [],
          });
          continue;
        }

        consumedRight.add(rightEntry.idx);
        const rightCells = projectRow(rightEntry.row, rightColMap, columns);
        const diffColIndexes: number[] = [];
        for (let c = 0; c < columns.length; c += 1) {
          if (!cellsEqual(leftCells[c], rightCells[c])) {
            diffColIndexes.push(c);
          }
        }

        if (diffColIndexes.length > 0) {
          diffRows += 1;
          diffCells += diffColIndexes.length;
        } else {
          matchedRows += 1;
        }

        alignedRows.push({
          key: displayKey,
          status: diffColIndexes.length > 0 ? "diff" : "match",
          leftRowIdx: l,
          rightRowIdx: rightEntry.idx,
          leftCells,
          rightCells,
          diffColIndexes,
        });
      }

      for (let r = 0; r < rightResult.rows.length; r += 1) {
        if (consumedRight.has(r)) continue;
        const rightRaw = rightResult.rows[r];
        const displayKey = String(rightRaw[pkMatch.rightIdx] ?? `#${r + 1}`);
        const rightCells = projectRow(rightRaw, rightColMap, columns);
        onlyRight += 1;
        alignedRows.push({
          key: displayKey,
          status: "only_right",
          leftRowIdx: null,
          rightRowIdx: r,
          leftCells: columns.map(() => undefined),
          rightCells,
          diffColIndexes: [],
        });
      }

      return {
        columns,
        leftOnlyColumns,
        rightOnlyColumns,
        matchedBy: `column:${pkMatch.name}`,
        keyColumnName: pkMatch.name,
        leftRows: leftResult.rows.length,
        rightRows: rightResult.rows.length,
        diffCells,
        onlyLeft,
        onlyRight,
        matchedRows,
        diffRows,
        alignedRows,
      };
    }
  }

  const maxRows = Math.max(leftResult.rows.length, rightResult.rows.length);
  for (let i = 0; i < maxRows; i += 1) {
    const hasLeft = i < leftResult.rows.length;
    const hasRight = i < rightResult.rows.length;

    if (hasLeft && hasRight) {
      const leftCells = projectRow(leftResult.rows[i], leftColMap, columns);
      const rightCells = projectRow(rightResult.rows[i], rightColMap, columns);
      const diffColIndexes: number[] = [];
      for (let c = 0; c < columns.length; c += 1) {
        if (!cellsEqual(leftCells[c], rightCells[c])) {
          diffColIndexes.push(c);
        }
      }
      if (diffColIndexes.length > 0) {
        diffRows += 1;
        diffCells += diffColIndexes.length;
      } else {
        matchedRows += 1;
      }
      alignedRows.push({
        key: `#${i + 1}`,
        status: diffColIndexes.length > 0 ? "diff" : "match",
        leftRowIdx: i,
        rightRowIdx: i,
        leftCells,
        rightCells,
        diffColIndexes,
      });
    } else if (hasLeft) {
      onlyLeft += 1;
      alignedRows.push({
        key: `#${i + 1}`,
        status: "only_left",
        leftRowIdx: i,
        rightRowIdx: null,
        leftCells: projectRow(leftResult.rows[i], leftColMap, columns),
        rightCells: columns.map(() => undefined),
        diffColIndexes: [],
      });
    } else if (hasRight) {
      onlyRight += 1;
      alignedRows.push({
        key: `#${i + 1}`,
        status: "only_right",
        leftRowIdx: null,
        rightRowIdx: i,
        leftCells: columns.map(() => undefined),
        rightCells: projectRow(rightResult.rows[i], rightColMap, columns),
        diffColIndexes: [],
      });
    }
  }

  return {
    columns,
    leftOnlyColumns,
    rightOnlyColumns,
    matchedBy: "row_index",
    keyColumnName: null,
    leftRows: leftResult.rows.length,
    rightRows: rightResult.rows.length,
    diffCells,
    onlyLeft,
    onlyRight,
    matchedRows,
    diffRows,
    alignedRows,
  };
}

function stripLeadingComments(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    while (i < sql.length && /\s/.test(sql[i])) i += 1;
    if (sql[i] === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

const READ_ONLY_START_RE = /^(?:select|with|show|describe|desc|explain|pragma)\b/i;
const MUTATION_KEYWORD_RE = /\b(?:insert|update|delete|merge|upsert|drop|truncate|alter|create|grant|revoke|call|exec|execute)\b/i;

export function isReadOnlySelectSql(sql: string): boolean {
  const cleaned = stripLeadingComments(sql).trim();
  if (!cleaned) return false;
  if (!READ_ONLY_START_RE.test(cleaned)) return false;

  // Strip string literals and comments before scanning for mutation keywords
  let stripped = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        while (i < cleaned.length && cleaned[i] !== "\n") i += 1;
        stripped += " ";
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < cleaned.length && !(cleaned[i] === "*" && cleaned[i + 1] === "/")) i += 1;
        i += 1;
        stripped += " ";
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      stripped += " ";
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      stripped += " ";
      continue;
    }
    if (!inSingle && !inDouble) stripped += ch;
  }

  // Reject multi-statement scripts and write CTEs (WITH ... DELETE/UPDATE/INSERT)
  const nonEmptyStatements = stripped.split(";").filter((part) => part.trim().length > 0);
  if (nonEmptyStatements.length > 1) return false;
  return !MUTATION_KEYWORD_RE.test(stripped);
}
