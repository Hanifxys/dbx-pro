export type InferredColumnType = "integer" | "float" | "boolean" | "date" | "string" | "json" | "empty";

export interface TopValueEntry {
  value: string;
  count: number;
}

export interface ColumnProfileStats {
  column: string;
  index: number;
  totalRows: number;
  nonNullCount: number;
  nullCount: number;
  nullPct: number;
  distinctCount: number;
  inferredType: InferredColumnType;
  min: number | null;
  max: number | null;
  avg: number | null;
  sum: number | null;
  topValues: TopValueEntry[];
}

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const NUMERIC_STRING_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function classifyValue(val: unknown): { kind: Exclude<InferredColumnType, "empty">; num?: number } {
  if (typeof val === "boolean") {
    return { kind: "boolean" };
  }
  if (typeof val === "number") {
    if (Number.isFinite(val)) {
      return { kind: Number.isInteger(val) ? "integer" : "float", num: val };
    }
    return { kind: "string" };
  }
  if (typeof val === "object" && val !== null) {
    if (val instanceof Date) {
      return { kind: "date" };
    }
    return { kind: "json" };
  }

  const str = String(val).trim();
  if (NUMERIC_STRING_RE.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num)) {
      return { kind: str.includes(".") ? "float" : "integer", num };
    }
  }
  if (ISO_DATE_RE.test(str)) {
    return { kind: "date" };
  }
  if ((str.startsWith("{") && str.endsWith("}")) || (str.startsWith("[") && str.endsWith("]"))) {
    try {
      JSON.parse(str);
      return { kind: "json" };
    } catch {
      // Not valid JSON, treat as string.
    }
  }
  return { kind: "string" };
}

function formatDisplayValue(val: unknown): string {
  if (typeof val === "object" && val !== null) {
    return val instanceof Date ? val.toISOString() : JSON.stringify(val);
  }
  return String(val);
}

export function profileResultSet(columns: string[], rows: unknown[][]): ColumnProfileStats[] {
  const totalRows = rows.length;

  return columns.map((column, index) => {
    let nullCount = 0;
    const distinctKeys = new Set<string>();
    const valueCounts = new Map<string, number>();
    const observedKinds = new Set<Exclude<InferredColumnType, "empty">>();
    const numericValues: number[] = [];

    for (let r = 0; r < totalRows; r += 1) {
      const val = rows[r]?.[index];
      if (val === null || val === undefined) {
        nullCount += 1;
        continue;
      }

      const display = formatDisplayValue(val);
      const distinctKey = `${typeof val}:${display}`;
      distinctKeys.add(distinctKey);
      valueCounts.set(display, (valueCounts.get(display) ?? 0) + 1);

      const classified = classifyValue(val);
      observedKinds.add(classified.kind);
      if (classified.num !== undefined) {
        numericValues.push(classified.num);
      }
    }

    const nonNullCount = totalRows - nullCount;
    let inferredType: InferredColumnType = "empty";
    if (nonNullCount > 0) {
      if (observedKinds.size === 1) {
        inferredType = observedKinds.values().next().value!;
      } else if (observedKinds.size === 2 && observedKinds.has("integer") && observedKinds.has("float")) {
        inferredType = "float";
      } else {
        inferredType = "string";
      }
    }

    const isNumeric = inferredType === "integer" || inferredType === "float";
    let min: number | null = null;
    let max: number | null = null;
    let avg: number | null = null;
    let sum: number | null = null;

    if (isNumeric && numericValues.length > 0) {
      let lo = numericValues[0];
      let hi = numericValues[0];
      let total = 0;
      for (const n of numericValues) {
        if (n < lo) lo = n;
        if (n > hi) hi = n;
        total += n;
      }
      min = lo;
      max = hi;
      sum = total;
      avg = total / numericValues.length;
    }

    const topValues: TopValueEntry[] = [...valueCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([value, count]) => ({ value, count }));

    const nullPct = totalRows === 0 ? 0 : Math.round((nullCount / totalRows) * 1000) / 10;

    return {
      column,
      index,
      totalRows,
      nonNullCount,
      nullCount,
      nullPct,
      distinctCount: distinctKeys.size,
      inferredType,
      min,
      max,
      avg,
      sum,
      topValues,
    };
  });
}
