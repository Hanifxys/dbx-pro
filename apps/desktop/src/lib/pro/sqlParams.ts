export const PARAM_HISTORY_STORAGE_KEY = "dbx_pro_param_history";
const MAX_PARAM_HISTORY_ENTRIES = 60;

interface ParamToken {
  name: string;
  start: number;
  end: number;
}

function scanSqlParamTokens(sql: string): ParamToken[] {
  const tokens: ParamToken[] = [];
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        if (next === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        if (next === '"') {
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (inBacktick) {
      if (ch === "`") {
        if (next === "`") {
          i += 1;
        } else {
          inBacktick = false;
        }
      }
      continue;
    }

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

    if (ch === "'") {
      inSingle = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === "`") {
      inBacktick = true;
      continue;
    }

    if (ch === ":" && next !== ":" && sql[i - 1] !== ":") {
      const prev = sql[i - 1] ?? "";
      if (!/[a-zA-Z0-9_]/.test(prev)) {
        const rest = sql.slice(i + 1);
        const match = rest.match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
        if (match) {
          tokens.push({
            name: match[1],
            start: i,
            end: i + 1 + match[1].length,
          });
          i += match[1].length;
          continue;
        }
      }
    }

    if (ch === "{" && next === "{") {
      const rest = sql.slice(i);
      const match = rest.match(/^\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/);
      if (match) {
        tokens.push({
          name: match[1],
          start: i,
          end: i + match[0].length,
        });
        i += match[0].length - 1;
      }
    }
  }

  return tokens;
}

export function extractSqlParams(sql: string): string[] {
  if (!sql) return [];
  const tokens = scanSqlParamTokens(sql);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const token of tokens) {
    if (!seen.has(token.name)) {
      seen.add(token.name);
      ordered.push(token.name);
    }
  }
  return ordered;
}

export function formatSqlParamValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  // Pure numeric literals (without leading zeros like 0812...) stay unquoted.
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed) && trimmed.replace(/[-.]/g, "").length <= 18) {
    return trimmed;
  }
  return `'${rawValue.replace(/'/g, "''")}'`;
}

export function bindSqlParams(sql: string, values: Record<string, string>): string {
  if (!sql) return sql;
  const tokens = scanSqlParamTokens(sql);
  if (tokens.length === 0) return sql;

  let out = "";
  let cursor = 0;

  for (const token of tokens) {
    out += sql.slice(cursor, token.start);
    const val = values[token.name];
    if (val !== undefined && val !== "") {
      out += formatSqlParamValue(val);
    } else {
      out += sql.slice(token.start, token.end);
    }
    cursor = token.end;
  }

  out += sql.slice(cursor);
  return out;
}

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

export function loadParamHistory(): Record<string, string> {
  const storage = getSafeLocalStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(PARAM_HISTORY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") result[k] = v;
    }
    return result;
  } catch {
    return {};
  }
}

export function saveParamHistory(values: Record<string, string>): Record<string, string> {
  const merged = { ...loadParamHistory() };
  for (const [key, value] of Object.entries(values)) {
    if (value !== "") {
      merged[key] = value;
    }
  }

  const keys = Object.keys(merged);
  const trimmed: Record<string, string> = {};
  const start = Math.max(0, keys.length - MAX_PARAM_HISTORY_ENTRIES);
  for (let i = start; i < keys.length; i += 1) {
    const key = keys[i];
    trimmed[key] = merged[key];
  }

  const storage = getSafeLocalStorage();
  if (storage) {
    try {
      storage.setItem(PARAM_HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // Ignore storage quota errors
    }
  }
  return trimmed;
}
