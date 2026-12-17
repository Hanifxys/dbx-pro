import { maskCellValue } from "./piiMasking";

export interface ResultSnapshot {
  id: string;
  label: string;
  createdAt: number;
  columns: string[];
  rows: unknown[][];
}

export interface SnapshotCellChange {
  rowIdx: number;
  colIdx: number;
  columnName: string;
  before: unknown;
  after: unknown;
}

export interface SnapshotRowEntry {
  rowIdx: number;
  row: unknown[];
}

export interface SnapshotDiffRow {
  kind: "added" | "removed" | "modified" | "unchanged";
  key: string;
  beforeRowIdx: number | null;
  afterRowIdx: number | null;
  beforeRow: unknown[] | null;
  afterRow: unknown[] | null;
  changedCols: number[];
}

export interface SnapshotDiffResult {
  beforeLabel: string;
  afterLabel: string;
  columns: string[];
  schemaChanged: boolean;
  addedRows: SnapshotRowEntry[];
  removedRows: SnapshotRowEntry[];
  changedCells: SnapshotCellChange[];
  unchangedCount: number;
  rows: SnapshotDiffRow[];
}

let snapshotSeq = 0;

function cloneCellValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (Array.isArray(value)) {
    return value.map(cloneCellValue);
  }
  try {
    return structuredClone(value);
  } catch {
    return { ...(value as Record<string, unknown>) };
  }
}

export function createResultSnapshot(
  label: string,
  columns: readonly string[],
  rows: readonly unknown[][],
): ResultSnapshot {
  snapshotSeq += 1;
  return {
    id: `snap_${Date.now()}_${snapshotSeq}`,
    label: label.trim() || `Snapshot #${snapshotSeq}`,
    createdAt: Date.now(),
    columns: [...columns],
    rows: rows.map((row) => (Array.isArray(row) ? row.map(cloneCellValue) : [])),
  };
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

function normalizeKey(value: unknown): string {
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

function projectRowToColumns(
  sourceColumns: readonly string[],
  row: readonly unknown[],
  targetColumns: readonly string[],
  columnIndexCache: Map<string, number>,
): unknown[] {
  return targetColumns.map((colName) => {
    const idx = columnIndexCache.get(colName);
    if (idx === undefined || idx < 0 || idx >= sourceColumns.length) return undefined;
    return row[idx];
  });
}

function buildColumnIndexMap(columns: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < columns.length; i += 1) {
    const col = columns[i];
    if (!map.has(col)) map.set(col, i);
  }
  return map;
}

export function diffSnapshots(
  before: ResultSnapshot,
  after: ResultSnapshot,
  keyColumnIndex?: number,
): SnapshotDiffResult {
  const sameSchema =
    before.columns.length === after.columns.length &&
    before.columns.every((col, idx) => col === after.columns[idx]);

  const columns = sameSchema
    ? [...after.columns]
    : [...before.columns, ...after.columns.filter((col) => !before.columns.includes(col))];

  const beforeColMap = buildColumnIndexMap(before.columns);
  const afterColMap = buildColumnIndexMap(after.columns);

  const alignedBeforeRows = sameSchema
    ? before.rows
    : before.rows.map((row) => projectRowToColumns(before.columns, row, columns, beforeColMap));
  const alignedAfterRows = sameSchema
    ? after.rows
    : after.rows.map((row) => projectRowToColumns(after.columns, row, columns, afterColMap));

  const addedRows: SnapshotRowEntry[] = [];
  const removedRows: SnapshotRowEntry[] = [];
  const changedCells: SnapshotCellChange[] = [];
  const rows: SnapshotDiffRow[] = [];
  let unchangedCount = 0;

  const validKeyIdx =
    keyColumnIndex !== undefined &&
    Number.isInteger(keyColumnIndex) &&
    keyColumnIndex >= 0 &&
    keyColumnIndex < columns.length
      ? keyColumnIndex
      : undefined;

  if (validKeyIdx !== undefined) {
    const keyColName = columns[validKeyIdx];
    const beforeKeyIdx = sameSchema ? validKeyIdx : (beforeColMap.get(keyColName) ?? -1);
    const afterKeyIdx = sameSchema ? validKeyIdx : (afterColMap.get(keyColName) ?? -1);

    if (beforeKeyIdx >= 0 && afterKeyIdx >= 0) {
      const beforeBuckets = new Map<string, Array<{ idx: number; row: unknown[] }>>();
      const beforeCounts = new Map<string, number>();

      for (let i = 0; i < alignedBeforeRows.length; i += 1) {
        const row = alignedBeforeRows[i];
        const rawKey = normalizeKey(row[validKeyIdx]);
        const occ = beforeCounts.get(rawKey) ?? 0;
        beforeCounts.set(rawKey, occ + 1);
        const compositeKey = `${rawKey}#${occ}`;
        beforeBuckets.set(compositeKey, [{ idx: i, row }]);
      }

      const afterCounts = new Map<string, number>();
      const matchedBeforeKeys = new Set<string>();

      for (let j = 0; j < alignedAfterRows.length; j += 1) {
        const afterRow = alignedAfterRows[j];
        const rawKey = normalizeKey(afterRow[validKeyIdx]);
        const occ = afterCounts.get(rawKey) ?? 0;
        afterCounts.set(rawKey, occ + 1);
        const compositeKey = `${rawKey}#${occ}`;
        const bucket = beforeBuckets.get(compositeKey);

        if (!bucket || bucket.length === 0) {
          addedRows.push({ rowIdx: j, row: afterRow });
          rows.push({
            kind: "added",
            key: String(afterRow[validKeyIdx] ?? `row:${j}`),
            beforeRowIdx: null,
            afterRowIdx: j,
            beforeRow: null,
            afterRow,
            changedCols: [],
          });
          continue;
        }

        matchedBeforeKeys.add(compositeKey);
        const beforeEntry = bucket[0];
        const changedCols: number[] = [];

        for (let c = 0; c < columns.length; c += 1) {
          if (!cellsEqual(beforeEntry.row[c], afterRow[c])) {
            changedCols.push(c);
            changedCells.push({
              rowIdx: j,
              colIdx: c,
              columnName: columns[c],
              before: beforeEntry.row[c],
              after: afterRow[c],
            });
          }
        }

        if (changedCols.length === 0) {
          unchangedCount += 1;
          rows.push({
            kind: "unchanged",
            key: String(afterRow[validKeyIdx] ?? `row:${j}`),
            beforeRowIdx: beforeEntry.idx,
            afterRowIdx: j,
            beforeRow: beforeEntry.row,
            afterRow,
            changedCols: [],
          });
        } else {
          rows.push({
            kind: "modified",
            key: String(afterRow[validKeyIdx] ?? `row:${j}`),
            beforeRowIdx: beforeEntry.idx,
            afterRowIdx: j,
            beforeRow: beforeEntry.row,
            afterRow,
            changedCols,
          });
        }
      }

      for (const [compositeKey, bucket] of beforeBuckets.entries()) {
        if (matchedBeforeKeys.has(compositeKey)) continue;
        for (const entry of bucket) {
          removedRows.push({ rowIdx: entry.idx, row: entry.row });
          rows.push({
            kind: "removed",
            key: String(entry.row[validKeyIdx] ?? `row:${entry.idx}`),
            beforeRowIdx: entry.idx,
            afterRowIdx: null,
            beforeRow: entry.row,
            afterRow: null,
            changedCols: [],
          });
        }
      }

      return {
        beforeLabel: before.label,
        afterLabel: after.label,
        columns,
        schemaChanged: !sameSchema,
        addedRows,
        removedRows,
        changedCells,
        unchangedCount,
        rows,
      };
    }
  }

  const maxLen = Math.max(alignedBeforeRows.length, alignedAfterRows.length);
  for (let i = 0; i < maxLen; i += 1) {
    const hasBefore = i < alignedBeforeRows.length;
    const hasAfter = i < alignedAfterRows.length;

    if (hasBefore && hasAfter) {
      const bRow = alignedBeforeRows[i];
      const aRow = alignedAfterRows[i];
      const changedCols: number[] = [];

      for (let c = 0; c < columns.length; c += 1) {
        if (!cellsEqual(bRow[c], aRow[c])) {
          changedCols.push(c);
          changedCells.push({
            rowIdx: i,
            colIdx: c,
            columnName: columns[c],
            before: bRow[c],
            after: aRow[c],
          });
        }
      }

      if (changedCols.length === 0) {
        unchangedCount += 1;
        rows.push({
          kind: "unchanged",
          key: `#${i + 1}`,
          beforeRowIdx: i,
          afterRowIdx: i,
          beforeRow: bRow,
          afterRow: aRow,
          changedCols: [],
        });
      } else {
        rows.push({
          kind: "modified",
          key: `#${i + 1}`,
          beforeRowIdx: i,
          afterRowIdx: i,
          beforeRow: bRow,
          afterRow: aRow,
          changedCols,
        });
      }
    } else if (hasAfter) {
      const aRow = alignedAfterRows[i];
      addedRows.push({ rowIdx: i, row: aRow });
      rows.push({
        kind: "added",
        key: `#${i + 1}`,
        beforeRowIdx: null,
        afterRowIdx: i,
        beforeRow: null,
        afterRow: aRow,
        changedCols: [],
      });
    } else if (hasBefore) {
      const bRow = alignedBeforeRows[i];
      removedRows.push({ rowIdx: i, row: bRow });
      rows.push({
        kind: "removed",
        key: `#${i + 1}`,
        beforeRowIdx: i,
        afterRowIdx: null,
        beforeRow: bRow,
        afterRow: null,
        changedCols: [],
      });
    }
  }

  return {
    beforeLabel: before.label,
    afterLabel: after.label,
    columns,
    schemaChanged: !sameSchema,
    addedRows,
    removedRows,
    changedCells,
    unchangedCount,
    rows,
  };
}

function formatMarkdownCell(colName: string, value: unknown, maskPii: boolean): string {
  const rendered = maskPii
    ? maskCellValue(colName, value)
    : value === null
      ? "NULL"
      : value === undefined
        ? ""
        : typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
  return rendered.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function escapeHeader(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function exportJiraEvidenceMarkdown(
  diff: SnapshotDiffResult,
  columns: readonly string[],
  maskPii = true,
): string {
  const effectiveCols = columns.length > 0 ? columns : diff.columns;
  const lines: string[] = [
    `### Verification Evidence: ${diff.beforeLabel} -> ${diff.afterLabel}`,
    `- **Added rows**: ${diff.addedRows.length} | **Removed rows**: ${diff.removedRows.length} | **Changed cells**: ${diff.changedCells.length} | **Unchanged rows**: ${diff.unchangedCount} | **PII**: ${maskPii ? "Masked" : "Unmasked"}`,
  ];

  if (
    diff.changedCells.length === 0 &&
    diff.addedRows.length === 0 &&
    diff.removedRows.length === 0
  ) {
    lines.push("", "_No differences detected between Before and After snapshots._");
    return lines.join("\n");
  }

  if (diff.changedCells.length > 0) {
    lines.push(
      "",
      "#### Modified Cells (Before -> After)",
      "| Row # | Column | Before | After |",
      "| ---: | --- | --- | --- |",
    );
    for (const change of diff.changedCells) {
      const colName = effectiveCols[change.colIdx] ?? change.columnName;
      const beforeText = formatMarkdownCell(colName, change.before, maskPii);
      const afterText = formatMarkdownCell(colName, change.after, maskPii);
      lines.push(
        `| ${change.rowIdx + 1} | \`${escapeHeader(colName)}\` | \`${beforeText}\` | \`${afterText}\` |`,
      );
    }
  }

  if (diff.addedRows.length > 0 && effectiveCols.length > 0) {
    const header = `| Row # | ${effectiveCols.map((c) => escapeHeader(c)).join(" | ")} |`;
    const sep = `| ---: | ${effectiveCols.map(() => "---").join(" | ")} |`;
    lines.push("", "#### Added Rows", header, sep);
    for (const entry of diff.addedRows) {
      const cells = effectiveCols.map((col, idx) =>
        formatMarkdownCell(col, entry.row[idx], maskPii),
      );
      lines.push(`| ${entry.rowIdx + 1} | ${cells.join(" | ")} |`);
    }
  }

  if (diff.removedRows.length > 0 && effectiveCols.length > 0) {
    const header = `| Row # | ${effectiveCols.map((c) => escapeHeader(c)).join(" | ")} |`;
    const sep = `| ---: | ${effectiveCols.map(() => "---").join(" | ")} |`;
    lines.push("", "#### Removed Rows", header, sep);
    for (const entry of diff.removedRows) {
      const cells = effectiveCols.map((col, idx) =>
        formatMarkdownCell(col, entry.row[idx], maskPii),
      );
      lines.push(`| ${entry.rowIdx + 1} | ${cells.join(" | ")} |`);
    }
  }

  return lines.join("\n");
}
