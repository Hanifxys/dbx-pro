import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DatabaseType, QueryResult } from "@/types/database";
import { isReadOnlySelectSql } from "./multiEnvCompare";

export interface ProQueryRunOptions {
  connectionId: string;
  sql: string;
  database?: string;
  schema?: string;
  catalog?: string;
  maxRows?: number;
  timeoutSecs?: number;
  enforceReadOnly?: boolean;
}

export interface ProQueryRunOutcome {
  ok: boolean;
  result?: QueryResult;
  error?: string;
  elapsedMs: number;
}

export async function executeProReadOnlyQuery(
  options: ProQueryRunOptions,
): Promise<ProQueryRunOutcome> {
  const startedAt = performance.now();
  const sql = options.sql.trim();
  if (!sql) {
    return { ok: false, error: "SQL statement is empty.", elapsedMs: 0 };
  }

  if (options.enforceReadOnly !== false && !isReadOnlySelectSql(sql)) {
    return {
      ok: false,
      error: "Read-only mode enforced: only single SELECT / WITH / SHOW / EXPLAIN statements are permitted.",
      elapsedMs: 0,
    };
  }

  const connectionStore = useConnectionStore();
  const config = connectionStore.getConfig(options.connectionId);
  const database = options.database ?? config?.database ?? "";
  const schema = options.schema ?? config?.default_schema;

  try {
    if (!connectionStore.connectedIds.has(options.connectionId)) {
      await connectionStore.ensureConnected(options.connectionId, {
        activate: false,
        verifyHealth: false,
      });
    }

    const dbType = config?.db_type;
    const result = await api.executeQuery(
      options.connectionId,
      database,
      sql,
      schema,
      undefined,
      {
        maxRows: options.maxRows ?? 250,
        catalog: options.catalog,
        timeoutSecs: options.timeoutSecs ?? 30,
        executionMode: dbType === "postgres" ? "postgres_read_only_transaction" : undefined,
      },
    );

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (isQueryExecutionErrorResult(result)) {
      const msg = result.error ? formatError(result.error) : String(result.rows[0]?.[0] ?? "Query execution failed");
      return { ok: false, error: msg, result, elapsedMs };
    }

    return { ok: true, result, elapsedMs };
  } catch (error) {
    return {
      ok: false,
      error: formatError(error),
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  }
}

export async function listAvailableTablesForConnection(
  connectionId: string,
  database?: string,
  schema?: string,
  catalog?: string,
): Promise<string[]> {
  const connectionStore = useConnectionStore();
  const config = connectionStore.getConfig(connectionId);
  const resolvedDb = database ?? config?.database ?? "";
  const resolvedSchema = schema ?? config?.default_schema ?? "";

  const localTables = connectionStore
    .lookupLocalCompletionTables(connectionId, resolvedDb, "", 500, resolvedSchema || undefined, catalog)
    .map((t) => (t.schema && t.schema !== resolvedSchema ? `${t.schema}.${t.name}` : t.name));

  if (localTables.length > 0) {
    return [...new Set(localTables)];
  }

  try {
    if (!connectionStore.connectedIds.has(connectionId)) {
      await connectionStore.ensureConnected(connectionId, {
        activate: false,
        verifyHealth: false,
      });
    }
    const fetched = await api.listTables(
      connectionId,
      resolvedDb,
      resolvedSchema,
      undefined,
      500,
      0,
      undefined,
      catalog,
    );
    return [...new Set(fetched.map((t) => (t.schema && t.schema !== resolvedSchema ? `${t.schema}.${t.name}` : t.name)))];
  } catch {
    return [];
  }
}

export async function fetchProExplainPlanText(options: {
  connectionId: string;
  sql: string;
  database?: string;
  schema?: string;
  catalog?: string;
  databaseType?: DatabaseType;
}): Promise<{ ok: boolean; rawPlan?: string; explainSql?: string; error?: string }> {
  const rawSql = options.sql.trim();
  if (!rawSql) {
    return { ok: false, error: "Editor SQL is empty." };
  }

  const connectionStore = useConnectionStore();
  const config = connectionStore.getConfig(options.connectionId);
  const databaseType = options.databaseType ?? config?.db_type;
  const database = options.database ?? config?.database ?? "";
  const schema = options.schema ?? config?.default_schema;

  try {
    if (!connectionStore.connectedIds.has(options.connectionId)) {
      await connectionStore.ensureConnected(options.connectionId, {
        activate: false,
        verifyHealth: false,
      });
    }

    // Oracle / OceanBase-Oracle / Dameng use getExplainInfo (never executes DML).
    if (databaseType === "oracle" || databaseType === "oceanbase-oracle" || databaseType === "dameng") {
      const planText = await api.getExplainInfo(
        options.connectionId,
        database || undefined,
        schema,
        rawSql,
        "explain",
        undefined,
        20,
      );
      if (!planText || !planText.trim()) {
        return { ok: false, error: "Database returned an empty explain plan." };
      }
      return { ok: true, rawPlan: planText };
    }

    // Build non-analyzing EXPLAIN (analyze=false so writes/queries are NEVER executed).
    const built = await api.buildExplainSql({
      databaseType,
      sql: rawSql,
      format: "json",
      analyze: false,
    });

    let explainSql: string;
    if (built.ok && built.sql) {
      explainSql = built.sql;
    } else if (databaseType === "postgres") {
      explainSql = `EXPLAIN (FORMAT JSON) ${rawSql}`;
    } else if (databaseType === "mysql") {
      explainSql = `EXPLAIN FORMAT=JSON ${rawSql}`;
    } else {
      return {
        ok: false,
        error: `Explain is not supported for this statement or dialect (${built.reason ?? "unsupported"}).`,
      };
    }

    const res = await api.executeQuery(
      options.connectionId,
      database,
      explainSql,
      schema,
      undefined,
      {
        catalog: options.catalog,
        timeoutSecs: 20,
        executionMode: databaseType === "postgres" ? "postgres_read_only_transaction" : undefined,
      },
    );

    if (isQueryExecutionErrorResult(res)) {
      // Fallback for MySQL variants that don't support FORMAT=JSON
      if (databaseType === "mysql") {
        const treeSql = `EXPLAIN FORMAT=TREE ${rawSql}`;
        const treeRes = await api.executeQuery(
          options.connectionId,
          database,
          treeSql,
          schema,
          undefined,
          { catalog: options.catalog, timeoutSecs: 20 },
        );
        if (!isQueryExecutionErrorResult(treeRes) && treeRes.rows.length > 0) {
          const text = treeRes.rows.map((r) => String(r[0] ?? "")).join("\n");
          return { ok: true, rawPlan: text, explainSql: treeSql };
        }
      }
      const errMsg = res.error ? formatError(res.error) : String(res.rows[0]?.[0] ?? "Explain failed");
      return { ok: false, error: errMsg, explainSql };
    }

    const firstCell = res.rows[0]?.[0];
    let rawPlan: string;
    if (res.rows.length === 1 && firstCell !== null && firstCell !== undefined) {
      rawPlan = typeof firstCell === "object" ? JSON.stringify(firstCell) : String(firstCell);
    } else {
      rawPlan = res.rows.map((row) => row.map((c) => (c === null ? "" : String(c))).join("\t")).join("\n");
    }

    return { ok: true, rawPlan, explainSql };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}
