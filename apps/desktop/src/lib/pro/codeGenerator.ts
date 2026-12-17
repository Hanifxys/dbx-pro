import { profileResultSet, type ColumnProfileStats } from "./gridProfiler";

export type CodeGenTarget = "go" | "typescript" | "zod" | "ddl";

function splitIdentifierWords(name: string): string[] {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.length > 0 ? words : ["Field"];
}

function toPascalCase(name: string): string {
  const pascal = splitIdentifierWords(name)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join("");
  return /^\d/.test(pascal) ? `Col${pascal}` : pascal;
}

function toSnakeCase(name: string): string {
  const snake = splitIdentifierWords(name)
    .map((word) => word.toLowerCase())
    .join("_");
  return /^\d/.test(snake) ? `col_${snake}` : snake;
}

function toTsPropertyKey(colName: string): string {
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(colName)) return colName;
  return JSON.stringify(colName);
}

function maxStringLength(rows: unknown[][], colIndex: number): number {
  let maxLen = 0;
  for (let r = 0; r < rows.length; r += 1) {
    const val = rows[r]?.[colIndex];
    if (val === null || val === undefined) continue;
    const len = String(val).length;
    if (len > maxLen) maxLen = len;
  }
  return maxLen;
}

function goFieldType(stat: ColumnProfileStats): string {
  const nullable = stat.nullCount > 0;
  let base: string;
  switch (stat.inferredType) {
    case "integer":
      base = "int64";
      break;
    case "float":
      base = "float64";
      break;
    case "boolean":
      base = "bool";
      break;
    case "date":
      base = "time.Time";
      break;
    default:
      base = "string";
      break;
  }
  return nullable ? `*${base}` : base;
}

function tsFieldType(stat: ColumnProfileStats): string {
  const nullable = stat.nullCount > 0;
  let base: string;
  switch (stat.inferredType) {
    case "integer":
    case "float":
      base = "number";
      break;
    case "boolean":
      base = "boolean";
      break;
    case "json":
      base = "Record<string, unknown>";
      break;
    default:
      base = "string";
      break;
  }
  return nullable ? `${base} | null` : base;
}

function zodFieldSchema(stat: ColumnProfileStats): string {
  const nullable = stat.nullCount > 0;
  let base: string;
  switch (stat.inferredType) {
    case "integer":
      base = "z.number().int()";
      break;
    case "float":
      base = "z.number()";
      break;
    case "boolean":
      base = "z.boolean()";
      break;
    case "json":
      base = "z.record(z.string(), z.unknown())";
      break;
    default:
      base = "z.string()";
      break;
  }
  return nullable ? `${base}.nullable()` : base;
}

function ddlColumnType(stat: ColumnProfileStats, rows: unknown[][]): string {
  switch (stat.inferredType) {
    case "integer":
      return "BIGINT";
    case "float":
      return "DOUBLE PRECISION";
    case "boolean":
      return "BOOLEAN";
    case "date":
      return "TIMESTAMP";
    case "json":
      return "JSONB";
    default:
      return maxStringLength(rows, stat.index) > 255 ? "TEXT" : "VARCHAR(255)";
  }
}

export function generateCodeFromGrid(
  target: CodeGenTarget,
  entityName: string,
  columns: string[],
  rows: unknown[][],
): string {
  const safeName = entityName.trim() || "QueryResult";
  const pascalName = toPascalCase(safeName);
  const snakeName = toSnakeCase(safeName);
  const stats = profileResultSet(columns, rows);

  if (target === "go") {
    const usesTime = stats.some((s) => s.inferredType === "date");
    const lines: string[] = [];
    if (usesTime) {
      lines.push(`import "time"`, "");
    }
    lines.push(`type ${pascalName} struct {`);
    for (const stat of stats) {
      const fieldName = toPascalCase(stat.column);
      const fieldType = goFieldType(stat);
      lines.push(`\t${fieldName} ${fieldType} \`db:"${stat.column}" json:"${stat.column}"\``);
    }
    lines.push("}");
    return lines.join("\n");
  }

  if (target === "typescript") {
    const lines = [`export interface ${pascalName} {`];
    for (const stat of stats) {
      lines.push(`  ${toTsPropertyKey(stat.column)}: ${tsFieldType(stat)};`);
    }
    lines.push("}");
    return lines.join("\n");
  }

  if (target === "zod") {
    const lines = [
      `import { z } from "zod";`,
      "",
      `export const ${pascalName}Schema = z.object({`,
    ];
    for (const stat of stats) {
      lines.push(`  ${toTsPropertyKey(stat.column)}: ${zodFieldSchema(stat)},`);
    }
    lines.push("});", "", `export type ${pascalName} = z.infer<typeof ${pascalName}Schema>;`);
    return lines.join("\n");
  }

  const colDefs = stats.map((stat) => {
    const colName = toSnakeCase(stat.column);
    const sqlType = ddlColumnType(stat, rows);
    const notNull = stat.nullCount === 0 && stat.totalRows > 0 ? " NOT NULL" : "";
    return `  ${colName} ${sqlType}${notNull}`;
  });
  return [`CREATE TABLE ${snakeName} (`, colDefs.join(",\n"), ");"].join("\n");
}
