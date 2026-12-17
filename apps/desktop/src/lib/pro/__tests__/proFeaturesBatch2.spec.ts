import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createResultSnapshot,
  diffSnapshots,
  exportJiraEvidenceMarkdown,
} from "../snapshotDiff";
import { compareSideBySideResults, isReadOnlySelectSql } from "../multiEnvCompare";
import {
  buildVirtualFkPreviewQuery,
  detectVirtualFkColumns,
  inferVirtualFkTarget,
} from "../virtualFk";
import {
  bindSqlParams,
  extractSqlParams,
  loadParamHistory,
  PARAM_HISTORY_STORAGE_KEY,
  saveParamHistory,
} from "../sqlParams";
import {
  buildLiveHealthQueries,
  parseExplainToBottlenecks,
} from "../explainVisualizer";

describe("snapshotDiff", () => {
  it("clones rows on snapshot creation so later mutations do not corrupt Before state", () => {
    const rows: unknown[][] = [[1, "081234567890", "PENDING"]];
    const snap = createResultSnapshot("Before Fix", ["id", "msisdn", "status"], rows);
    rows[0][2] = "ACTIVE";

    expect(snap.label).toBe("Before Fix");
    expect(snap.rows[0][2]).toBe("PENDING");
  });

  it("computes positional addedRows, removedRows, changedCells, and unchangedCount", () => {
    const before = createResultSnapshot(
      "Before",
      ["id", "status", "amount"],
      [
        [1, "PENDING", 100],
        [2, "ACTIVE", 200],
        [3, "CANCELLED", 50],
      ],
    );
    const after = createResultSnapshot(
      "After",
      ["id", "status", "amount"],
      [
        [1, "ACTIVE", 100],
        [2, "ACTIVE", 200],
      ],
    );

    const diff = diffSnapshots(before, after);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.changedCells).toEqual([
      { rowIdx: 0, colIdx: 1, columnName: "status", before: "PENDING", after: "ACTIVE" },
    ]);
    expect(diff.removedRows).toEqual([{ rowIdx: 2, row: [3, "CANCELLED", 50] }]);
    expect(diff.addedRows).toEqual([]);
  });

  it("aligns rows by keyColumnIndex even when order changes", () => {
    const before = createResultSnapshot(
      "Before",
      ["id", "msisdn", "status"],
      [
        [10, "081234567890", "PENDING"],
        [20, "081399998888", "ACTIVE"],
      ],
    );
    const after = createResultSnapshot(
      "After",
      ["id", "msisdn", "status"],
      [
        [20, "081399998888", "ACTIVE"],
        [10, "081234567890", "SUCCESS"],
        [30, "081122223333", "NEW"],
      ],
    );

    const diff = diffSnapshots(before, after, 0);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.changedCells).toEqual([
      { rowIdx: 1, colIdx: 2, columnName: "status", before: "PENDING", after: "SUCCESS" },
    ]);
    expect(diff.addedRows).toEqual([{ rowIdx: 2, row: [30, "081122223333", "NEW"] }]);
    expect(diff.removedRows).toEqual([]);
  });

  it("exports Jira evidence markdown with PII auto-masked by default", () => {
    const before = createResultSnapshot(
      "Before",
      ["id", "msisdn", "email", "password", "status"],
      [[1, "081234567890", "budi@example.com", "secret-123", "PENDING"]],
    );
    const after = createResultSnapshot(
      "After",
      ["id", "msisdn", "email", "password", "status"],
      [[1, "081299990000", "budi.new@example.com", "secret-456", "ACTIVE"]],
    );

    const diff = diffSnapshots(before, after, 0);
    const maskedMd = exportJiraEvidenceMarkdown(diff, after.columns, true);

    expect(maskedMd).toContain("Verification Evidence: Before -> After");
    expect(maskedMd).toContain("0812****7890");
    expect(maskedMd).toContain("0812****0000");
    expect(maskedMd).toContain("b***@example.com");
    expect(maskedMd).toContain("[REDACTED]");
    expect(maskedMd).not.toContain("081234567890");
    expect(maskedMd).not.toContain("secret-123");

    const unmaskedMd = exportJiraEvidenceMarkdown(diff, after.columns, false);
    expect(unmaskedMd).toContain("081234567890");
    expect(unmaskedMd).toContain("secret-123");
  });
});

describe("multiEnvCompare", () => {
  it("aligns by PK-like column and computes diff summary counts accurately", () => {
    const left = {
      columns: ["id", "plan_code", "price"],
      rows: [
        [1, "MAX_10GB", 50000],
        [2, "MAX_20GB", 90000],
        [3, "LEGACY_5GB", 25000],
      ],
    };
    const right = {
      columns: ["id", "plan_code", "price"],
      rows: [
        [2, "MAX_20GB", 95000],
        [1, "MAX_10GB", 50000],
        [4, "NEW_50GB", 150000],
      ],
    };

    const result = compareSideBySideResults(left, right);
    expect(result.matchedBy).toBe("column:id");
    expect(result.leftRows).toBe(3);
    expect(result.rightRows).toBe(3);
    expect(result.matchedRows).toBe(1);
    expect(result.diffRows).toBe(1);
    expect(result.diffCells).toBe(1);
    expect(result.onlyLeft).toBe(1);
    expect(result.onlyRight).toBe(1);
  });

  it("falls back to row_index alignment when no unique key column exists", () => {
    const left = {
      columns: ["region", "total"],
      rows: [
        ["JKT", 10],
        ["JKT", 20],
      ],
    };
    const right = {
      columns: ["region", "total"],
      rows: [
        ["JKT", 10],
        ["BDG", 25],
      ],
    };

    const result = compareSideBySideResults(left, right);
    expect(result.matchedBy).toBe("row_index");
    expect(result.matchedRows).toBe(1);
    expect(result.diffRows).toBe(1);
    expect(result.diffCells).toBe(2);
  });

  it("enforces read-only SELECT/WITH/SHOW/EXPLAIN and rejects writes or multi-statements", () => {
    expect(isReadOnlySelectSql("-- check order\nSELECT * FROM orders LIMIT 10;")).toBe(true);
    expect(isReadOnlySelectSql("WITH cte AS (SELECT id FROM users) SELECT * FROM cte")).toBe(true);
    expect(isReadOnlySelectSql("SELECT 'DELETE FROM users' AS label")).toBe(true);

    expect(isReadOnlySelectSql("UPDATE orders SET status = 'X' WHERE id = 1")).toBe(false);
    expect(isReadOnlySelectSql("DELETE FROM orders WHERE id = 1")).toBe(false);
    expect(isReadOnlySelectSql("WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d")).toBe(false);
    expect(isReadOnlySelectSql("SELECT 1; DROP TABLE orders;")).toBe(false);
  });
});

describe("virtualFk", () => {
  it("infers singular, plural, prefixed, and schema-qualified FK targets", () => {
    const tables = ["users", "public.orders", "t_customer", "m_product", "categories"];

    const orderTarget = inferVirtualFkTarget("order_id", tables, 42);
    expect(orderTarget?.tableName).toBe("public.orders");
    expect(orderTarget?.previewSql).toBe("SELECT * FROM public.orders WHERE id = 42 LIMIT 5");

    const customerTarget = inferVirtualFkTarget("customer_id", tables, "C-100");
    expect(customerTarget?.tableName).toBe("t_customer");
    expect(customerTarget?.previewSql).toBe("SELECT * FROM t_customer WHERE id = 'C-100' LIMIT 5");

    const catTarget = inferVirtualFkTarget("category_id", tables, 7);
    expect(catTarget?.tableName).toBe("categories");

    const camelTarget = inferVirtualFkTarget("userId", tables, 9);
    expect(camelTarget?.tableName).toBe("users");

    expect(inferVirtualFkTarget("id", tables, 1)).toBeNull();
  });

  it("builds dialect-safe preview queries and escapes single quotes", () => {
    expect(buildVirtualFkPreviewQuery("users", "id", "O'Reilly")).toBe(
      "SELECT * FROM users WHERE id = 'O''Reilly' LIMIT 5",
    );
    expect(buildVirtualFkPreviewQuery("subscribers", "msisdn", "081234567890")).toBe(
      "SELECT * FROM subscribers WHERE msisdn = '081234567890' LIMIT 5",
    );
    expect(buildVirtualFkPreviewQuery("orders", "id", 101, "oracle")).toBe(
      "SELECT * FROM orders WHERE id = 101 AND ROWNUM <= 5",
    );
    expect(buildVirtualFkPreviewQuery("orders", "id", null)).toBe(
      "SELECT * FROM orders WHERE id IS NULL LIMIT 5",
    );
  });

  it("detects FK columns across a grid row", () => {
    const matches = detectVirtualFkColumns(
      ["id", "user_id", "status", "order_id"],
      [1, 55, "PAID", 991],
      ["users", "orders"],
    );
    expect(matches.map((m) => m.columnName)).toEqual(["user_id", "order_id"]);
    expect(matches[0].target?.tableName).toBe("users");
    expect(matches[1].target?.tableName).toBe("orders");
  });
});

describe("sqlParams", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extracts :param and {{param}} while ignoring ::casts, strings, and comments", () => {
    const sql = `
      -- Filter by :ignored_comment and {{ignored_block}}
      SELECT id::text, created_at::timestamptz, '10:30:00' AS tm, ':not_param' AS lit
      FROM orders
      WHERE msisdn = :msisdn
        AND order_id = :order_id
        AND tenant = {{tenant_id}}
        AND backup_msisdn = :msisdn
    `;
    expect(extractSqlParams(sql)).toEqual(["msisdn", "order_id", "tenant_id"]);
  });

  it("binds string and numeric parameters safely while preserving leading-zero MSISDNs", () => {
    const sql =
      "SELECT id::bigint FROM orders WHERE msisdn = :msisdn AND qty >= :min_qty AND note = {{note}} AND env = :env;";
    const bound = bindSqlParams(sql, {
      msisdn: "081234567890",
      min_qty: "5",
      note: "O'Brien",
    });

    expect(bound).toBe(
      "SELECT id::bigint FROM orders WHERE msisdn = '081234567890' AND qty >= 5 AND note = 'O''Brien' AND env = :env;",
    );
  });

  it("persists and loads parameter history under dbx_pro_param_history", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
      key: () => null,
      length: 0,
    });

    saveParamHistory({ msisdn: "081234567890", limit: "25" });
    expect(store.has(PARAM_HISTORY_STORAGE_KEY)).toBe(true);
    expect(loadParamHistory()).toEqual({ msisdn: "081234567890", limit: "25" });

    saveParamHistory({ order_id: "ORD-99" });
    expect(loadParamHistory()).toEqual({
      msisdn: "081234567890",
      limit: "25",
      order_id: "ORD-99",
    });
  });
});

describe("explainVisualizer", () => {
  it("parses PostgreSQL JSON EXPLAIN into cost percentages and index recommendations", () => {
    const pgJson = JSON.stringify([
      {
        Plan: {
          "Node Type": "Limit",
          "Startup Cost": 0.0,
          "Total Cost": 1000.0,
          "Plan Rows": 10,
          Plans: [
            {
              "Node Type": "Seq Scan",
              "Relation Name": "orders",
              "Startup Cost": 0.0,
              "Total Cost": 950.0,
              "Plan Rows": 50000,
              Filter: "(status = 'PENDING'::text)",
            },
          ],
        },
      },
    ]);

    const result = parseExplainToBottlenecks(pgJson);
    expect(result.dialect).toBe("postgres");
    expect(result.bottlenecks[0]).toMatchObject({
      operation: "Seq Scan",
      relation: "orders",
      costPct: 95,
      isFullScan: true,
      severity: "high",
      suggestedIndexSql: "CREATE INDEX idx_orders_status ON orders (status);",
    });
  });

  it("parses PostgreSQL text EXPLAIN output", () => {
    const pgText = `
Limit  (cost=0.00..200.00 rows=20 width=48)
  ->  Seq Scan on subscribers  (cost=0.00..200.00 rows=10000 width=48)
        Filter: (msisdn = '081234567890')
    `.trim();

    const result = parseExplainToBottlenecks(pgText);
    expect(result.dialect).toBe("postgres");
    expect(result.bottlenecks[0]).toMatchObject({
      operation: "Seq Scan",
      relation: "subscribers",
      costPct: 100,
      isFullScan: true,
      suggestedIndexSql: "CREATE INDEX idx_subscribers_msisdn ON subscribers (msisdn);",
    });
  });

  it("parses MySQL JSON EXPLAIN and Oracle DBMS_XPLAN text", () => {
    const mysqlJson = JSON.stringify({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: "1200.00" },
        table: {
          table_name: "invoices",
          access_type: "ALL",
          rows_examined_per_scan: 25000,
          attached_condition: "(`db`.`invoices`.`customer_id` = 42)",
          cost_info: { read_cost: "1200.00" },
        },
      },
    });

    const mysqlRes = parseExplainToBottlenecks(mysqlJson);
    expect(mysqlRes.dialect).toBe("mysql");
    expect(mysqlRes.bottlenecks[0]).toMatchObject({
      relation: "invoices",
      isFullScan: true,
      costPct: 100,
      suggestedIndexSql: "CREATE INDEX idx_invoices_customer_id ON invoices (customer_id);",
    });

    const oracleText = `
---------------------------------------------------------------------------
| Id  | Operation          | Name   | Rows  | Bytes | Cost (%CPU)| Time   |
---------------------------------------------------------------------------
|   0 | SELECT STATEMENT   |        |  1000 | 45000 |   450   (2)| 00:00:01 |
|*  1 |  TABLE ACCESS FULL | ORDERS |  1000 | 45000 |   450   (2)| 00:00:01 |
---------------------------------------------------------------------------
Predicate Information (identified by operation id):
---------------------------------------------------
   1 - filter("STATUS"='PENDING')
    `.trim();

    const oracleRes = parseExplainToBottlenecks(oracleText);
    expect(oracleRes.dialect).toBe("oracle");
    expect(oracleRes.bottlenecks[0]).toMatchObject({
      operation: "TABLE ACCESS FULL",
      relation: "ORDERS",
      isFullScan: true,
      costPct: 100,
      suggestedIndexSql: "CREATE INDEX idx_orders_status ON ORDERS (STATUS);",
    });
  });

  it("builds read-only live health queries for Postgres, Oracle, and MySQL", () => {
    const pg = buildLiveHealthQueries("postgres");
    expect(pg.supported).toBe(true);
    expect(pg.sessionsSql).toContain("pg_stat_activity");
    expect(pg.locksSql).toContain("pg_locks");

    const ora = buildLiveHealthQueries("oracle");
    expect(ora.supported).toBe(true);
    expect(ora.sessionsSql).toContain("v$session");
    expect(ora.locksSql).toContain("blocking_session");

    const my = buildLiveHealthQueries("mysql");
    expect(my.supported).toBe(true);
    expect(my.sessionsSql).toContain("information_schema.processlist");

    const redis = buildLiveHealthQueries("redis");
    expect(redis.supported).toBe(false);
  });
});
