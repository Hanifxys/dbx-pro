import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  PRO_TOOLS,
  analyzeIndexOpportunities,
  assertSafeIdentifier,
  assertSafeWhereClause,
  buildHealthQueries,
  diffDataRows,
  diffSchemas,
  extractConnections,
  formatHealthReport,
  generateDdlRollback,
  generateErdMermaid,
  maskRows,
  maskValue,
} from "./server.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, "server.mjs");

// ---------------------------------------------------------------------------
// 1. Unit Tests — Tool Contract & Security
// ---------------------------------------------------------------------------

test("PRO_TOOLS exposes exactly 7 read-only Pro tools with strict annotations", () => {
  assert.equal(PRO_TOOLS.length, 7);
  const expectedNames = [
    "dbx_schema_diff",
    "dbx_export_erd_mermaid",
    "dbx_index_advisor",
    "dbx_db_health",
    "dbx_query_masked",
    "dbx_data_diff",
    "dbx_ddl_rollback",
  ];
  assert.deepEqual(
    PRO_TOOLS.map((t) => t.name),
    expectedNames
  );
  for (const tool of PRO_TOOLS) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("SQL identifier and WHERE clause sanitization blocks injection attempts", () => {
  assert.equal(assertSafeIdentifier("public.users"), "public.users");
  assert.throws(() => assertSafeIdentifier("users; DROP TABLE users;--"), /Invalid SQL/);
  assert.equal(assertSafeWhereClause("status = 'ACTIVE' AND id > 10"), "status = 'ACTIVE' AND id > 10");
  assert.throws(() => assertSafeWhereClause("1=1; DELETE FROM users"), /Unsafe characters/);
  assert.throws(() => assertSafeWhereClause("1=1 -- comment"), /Unsafe characters/);
});

// ---------------------------------------------------------------------------
// 2. Unit Tests — PII & Secret Masking (dbx_query_masked)
// ---------------------------------------------------------------------------

test("maskRows deterministically masks emails, MSISDN/NIK, secrets, and extra_columns", () => {
  const columns = ["id", "email", "msisdn", "nik", "password_hash", "api_key", "custom_pin", "status"];
  const rows = [
    {
      id: 1,
      email: "muhamad.hanif@example.com",
      msisdn: "081234567890",
      nik: "3171234567890001",
      password_hash: "s3cr3tHash!",
      api_key: "sk-live-999999",
      custom_pin: "99887766",
      status: "ACTIVE",
    },
  ];

  const res = maskRows(columns, rows, ["custom_pin"]);
  assert.deepEqual(res.masked_columns, [
    "email",
    "msisdn",
    "nik",
    "password_hash",
    "api_key",
    "custom_pin",
  ]);
  const r = res.rows[0];
  assert.equal(r.id, 1);
  assert.equal(r.status, "ACTIVE");
  assert.equal(r.email, "m***@example.com");
  assert.equal(r.msisdn, "0812****7890");
  assert.equal(r.nik, "3171****0001");
  assert.equal(r.password_hash, "[REDACTED]");
  assert.equal(r.api_key, "[REDACTED]");
  assert.equal(r.custom_pin, "998****66");
  assert.equal(maskValue(null, "email"), null);
  assert.match(res.markdown, /\| id \| email \|/);
});

// ---------------------------------------------------------------------------
// 3. Unit Tests — Schema Diff (dbx_schema_diff)
// ---------------------------------------------------------------------------

test("diffSchemas compares tables/columns case-insensitively and emits ADD COLUMN preview SQL", () => {
  const source = {
    Users: [
      { name: "id", data_type: "bigint", nullable: false, primary_key: true },
      { name: "email", data_type: "varchar(100)", nullable: true, default_value: null },
      { name: "legacy_col", data_type: "text", nullable: true },
    ],
    old_audit: [{ name: "id", data_type: "int", nullable: false, primary_key: true }],
  };
  const target = {
    users: [
      { name: "ID", data_type: "bigint", nullable: false, primary_key: true },
      { name: "email", data_type: "varchar(255)", nullable: false, default_value: "''" },
      { name: "created_at", data_type: "timestamptz", nullable: false, default_value: "now()" },
    ],
    sessions: [{ name: "sid", data_type: "uuid", nullable: false, primary_key: true }],
  };

  const diff = diffSchemas(source, target);
  assert.equal(diff.summary.identical, false);
  assert.deepEqual(diff.added_tables, ["sessions"]);
  assert.deepEqual(diff.removed_tables, ["old_audit"]);
  assert.equal(diff.modified_tables.length, 1);

  const mod = diff.modified_tables[0];
  assert.equal(mod.added_columns.length, 1);
  assert.equal(mod.added_columns[0].name, "created_at");
  assert.equal(mod.removed_columns.length, 1);
  assert.equal(mod.removed_columns[0].name, "legacy_col");
  assert.equal(mod.changed_columns.length, 1);
  assert.equal(mod.changed_columns[0].column, "email");
  assert.equal(mod.changed_columns[0].differences.length, 3); // data_type, nullable, default_value

  assert.equal(diff.preview_sql.length, 1);
  assert.equal(
    diff.preview_sql[0],
    "ALTER TABLE Users ADD COLUMN created_at timestamptz DEFAULT now() NOT NULL;"
  );
  assert.match(diff.markdown, /Schema Diff Report/);
});

// ---------------------------------------------------------------------------
// 4. Unit Tests — ERD Mermaid Export (dbx_export_erd_mermaid)
// ---------------------------------------------------------------------------

test("generateErdMermaid sanitizes identifiers/types, marks PK/FK, and infers *_id relationships", () => {
  const erd = generateErdMermaid({
    users: [
      { name: "id", data_type: "bigint", primary_key: true },
      { name: "full_name", data_type: "character varying(120)" },
    ],
    orders: [
      { name: "id", data_type: "bigint", primary_key: true },
      { name: "user_id", data_type: "bigint" },
      { name: "total_amount", data_type: "numeric(12,2)" },
    ],
  });

  assert.equal(erd.table_count, 2);
  assert.equal(erd.relationships.length, 1);
  assert.deepEqual(erd.relationships[0], {
    from_table: "orders",
    from_column: "user_id",
    to_table: "users",
    to_column: "id",
    cardinality: "}o--||",
    inferred: true,
  });
  assert.match(erd.mermaid, /^erDiagram/);
  assert.match(erd.mermaid, /character_varying_120 full_name/);
  assert.match(erd.mermaid, /bigint id PK/);
  assert.match(erd.mermaid, /bigint user_id FK/);
  assert.match(erd.mermaid, /users \|\|--o\{ orders : "user_id \(inferred\)"/);
  assert.match(erd.markdown, /```mermaid/);
});

// ---------------------------------------------------------------------------
// 5. Unit Tests — Index Advisor (dbx_index_advisor)
// ---------------------------------------------------------------------------

test("analyzeIndexOpportunities detects full scans, parses SQL predicates, and emits CREATE INDEX", () => {
  const sql = `
    SELECT * FROM orders o
    JOIN customers c ON o.customer_id = c.id
    WHERE o.status = 'PENDING' AND c.name LIKE '%telkom%'
    ORDER BY o.created_at DESC
  `;
  const summary = {
    has_full_scan: true,
    tables: ["orders", "customers"],
    indexes: [],
    nodes: [{ operation: "Seq Scan", relation: "orders", estimated_rows: 150000 }],
  };

  const res = analyzeIndexOpportunities(sql, summary);
  assert.ok(res.findings.some((f) => f.severity === "high" && f.code === "FULL_TABLE_SCAN"));
  assert.ok(res.findings.some((f) => f.severity === "medium" && f.code === "LEADING_WILDCARD_LIKE"));
  assert.ok(res.findings.some((f) => f.severity === "info" && f.code === "SELECT_STAR"));
  assert.ok(res.recommendations.length >= 1);
  assert.match(
    res.recommendations[0].sql,
    /^CREATE INDEX idx_orders_[a-z0-9_]+ ON orders \([^)]+\);$/
  );
});

// ---------------------------------------------------------------------------
// 6. Unit Tests — DB Health Query Builders (dbx_db_health)
// ---------------------------------------------------------------------------

test("buildHealthQueries generates engine-specific read-only checks for Postgres, Oracle, MySQL", () => {
  const pg = buildHealthQueries("postgres");
  assert.equal(pg.engine, "postgres");
  assert.equal(pg.checks.length, 3);
  assert.match(pg.checks[0].sql, /pg_stat_activity/);
  assert.match(pg.checks[1].sql, /pg_locks/);
  assert.match(pg.checks[2].sql, /pg_stat_user_tables/);

  const ora = buildHealthQueries("oracle");
  assert.equal(ora.engine, "oracle");
  assert.equal(ora.checks.length, 2);
  assert.ok(ora.checks[0].restrictedHint);

  const my = buildHealthQueries("mysql");
  assert.equal(my.engine, "mysql");
  assert.equal(my.checks.length, 1);

  const report = formatHealthReport({ name: "rms" }, "postgres", [
    { id: "sessions", title: "Sessions", columns: ["pid"], rows: [{ pid: 42 }], error: null },
  ]);
  assert.match(report, /Database Health Report/);
  assert.match(report, /\| 42 \|/);
});

// ---------------------------------------------------------------------------
// 7. Unit Tests — Data Diff (dbx_data_diff)
// ---------------------------------------------------------------------------

test("diffDataRows computes added/removed/changed rows by composite PK and emits upsert preview SQL", () => {
  const diff = diffDataRows({
    table: "app_config",
    primaryKeyColumns: ["env", "cfg_key"],
    sourceRows: [
      { env: "prod", cfg_key: "timeout", cfg_val: "30" },
      { env: "prod", cfg_key: "feature_x", cfg_val: "on" },
    ],
    targetRows: [
      { env: "prod", cfg_key: "timeout", cfg_val: "15" },
      { env: "prod", cfg_key: "deprecated_flag", cfg_val: "off" },
    ],
    dialect: "postgres",
  });

  assert.equal(diff.summary.added_count, 1);
  assert.equal(diff.summary.removed_count, 1);
  assert.equal(diff.summary.changed_count, 1);
  assert.deepEqual(diff.changed_rows[0].changes.cfg_val, { before: "15", after: "30" });
  assert.equal(diff.sync_preview_sql.length, 2);
  assert.match(diff.sync_preview_sql[0], /INSERT INTO app_config .* ON CONFLICT \(env, cfg_key\) DO UPDATE SET/);

  const oraDiff = diffDataRows({
    table: "app_config",
    primaryKeyColumns: ["cfg_key"],
    sourceRows: [{ cfg_key: "k1", cfg_val: "v2" }],
    targetRows: [{ cfg_key: "k1", cfg_val: "v1" }],
    dialect: "oracle",
  });
  assert.match(oraDiff.sync_preview_sql[0], /^MERGE INTO app_config t USING/);
});

// ---------------------------------------------------------------------------
// 8. Unit Tests — DDL / DML Rollback Generator (dbx_ddl_rollback)
// ---------------------------------------------------------------------------

test("generateDdlRollback produces inverse DDL, backup snapshots, dry-run targets, and full-table warnings", () => {
  const ddl = generateDdlRollback(
    `
    ALTER TABLE users ADD COLUMN last_login timestamptz;
    ALTER TABLE users RENAME COLUMN fname TO first_name;
    CREATE UNIQUE INDEX idx_users_email ON users (email);
    CREATE TABLE temp_audit (id int);
    DELETE FROM sessions WHERE expired_at < now();
    `,
    { timestamp: "20261216000000" }
  );

  assert.equal(ddl.statement_count, 5);
  assert.equal(ddl.warnings.length, 0);
  assert.match(ddl.rollback_sql, /ALTER TABLE users DROP COLUMN IF EXISTS last_login;/);
  assert.match(ddl.rollback_sql, /ALTER TABLE users RENAME COLUMN first_name TO fname;/);
  assert.match(ddl.rollback_sql, /DROP INDEX IF EXISTS idx_users_email;/);
  assert.match(ddl.rollback_sql, /DROP TABLE IF EXISTS temp_audit;/);
  assert.match(ddl.rollback_sql, /CREATE TABLE sessions_bak_20261216000000 AS SELECT \* FROM sessions WHERE expired_at < now\(\);/);
  assert.equal(ddl.dry_run_targets.length, 1);
  assert.equal(ddl.dry_run_targets[0].table, "sessions");

  const dangerous = generateDdlRollback("UPDATE orders SET status = 'CANCELLED';");
  assert.ok(
    dangerous.warnings.some((w) => w.includes("CRITICAL: Full-table mutation without WHERE clause!"))
  );
  assert.equal(dangerous.dry_run_targets.length, 0);
});

// ---------------------------------------------------------------------------
// 9. Full E2E Stdio Bridge Test (16 Native + 7 Pro = 23 Tools, 8 Connections)
// ---------------------------------------------------------------------------

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

function createStdioClient(cmd, args, env = process.env) {
  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });

  const pending = new Map();
  let stderrBuf = "";
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });

  let nextId = 1;
  const request = (method, params = {}, timeoutMs = 15_000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. stderr:\n${stderrBuf}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  const notify = (method, params) => {
    const msg = params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const close = () => {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    child.kill();
  };

  return { request, notify, close, getStderr: () => stderrBuf };
}

test("Full E2E stdio bridge test: 23 tools (16 native + 7 Pro), 8 connections, and all 7 Pro tools", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "dbx-pro-bridge-test-"));
  const mockUpstreamPath = join(tmpDir, "mock-dbx-mcp.mjs");
  const mockSource = `
import { createInterface } from "node:readline";

const NATIVE_TOOL_NAMES = [
  "dbx_close_session", "dbx_describe_table", "dbx_execute_and_show", "dbx_execute_batch",
  "dbx_execute_query", "dbx_explain_query", "dbx_get_routine_source", "dbx_get_schema_context",
  "dbx_list_connections", "dbx_list_databases", "dbx_list_routines", "dbx_list_tables",
  "dbx_open_session", "dbx_open_table", "dbx_query", "dbx_search_schema"
];

const CONNECTIONS = [
  { id: "c1", name: "rms", db_type: "postgres", host: "10.0.0.1", port: 5432, database: "rms" },
  { id: "c2", name: "app_prod", db_type: "postgres", host: "10.0.0.2", port: 5432, database: "app_prod" },
  { id: "c3", name: "app_preprod", db_type: "postgres", host: "10.0.0.3", port: 5432, database: "app_preprod" },
  { id: "c4", name: "APP_PROD", db_type: "oracle", host: "10.0.0.4", port: 1521, database: "APP_PROD" },
  { id: "c5", name: "opsex", db_type: "postgres", host: "10.0.0.5", port: 5432, database: "oet" },
  { id: "c6", name: "svc_preprod", db_type: "postgres", host: "10.0.0.6", port: 5432, database: "svc_preprod" },
  { id: "c7", name: "rms 2", db_type: "postgres", host: "10.0.0.7", port: 5432, database: "rms" },
  { id: "c8", name: "app_prod 2", db_type: "postgres", host: "10.0.0.8", port: 5432, database: "app_prod" }
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;

  if (req.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { resources: {}, tools: {} },
        serverInfo: { name: "dbx-mock", version: "0.4.153" }
      }
    });
  }
  if (req.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: NATIVE_TOOL_NAMES.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }))
      }
    });
  }
  if (req.method === "tools/call") {
    const { name, arguments: args = {} } = req.params;
    if (name === "dbx_list_connections") {
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "8 connections" }],
          structuredContent: { connections: CONNECTIONS }
        }
      });
    }
    if (name === "dbx_list_tables") {
      const tables = args.connection_name === "app_preprod" ? ["users", "orders", "audit_new"] : ["users", "orders"];
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: tables.join("\\n") }], structuredContent: { tables } }
      });
    }
    if (name === "dbx_describe_table") {
      const isTarget = args.connection_name === "app_preprod";
      const cols = args.table === "orders"
        ? [
            { name: "id", data_type: "bigint", nullable: false, is_primary_key: true },
            { name: "user_id", data_type: "bigint", nullable: false, is_primary_key: false }
          ]
        : [
            { name: "id", data_type: "bigint", nullable: false, is_primary_key: true },
            { name: "email", data_type: isTarget ? "varchar(255)" : "varchar(120)", nullable: false },
            ...(isTarget ? [{ name: "phone", data_type: "varchar(32)", nullable: true }] : [])
          ];
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }], structuredContent: { columns: cols } }
      });
    }
    if (name === "dbx_explain_query") {
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "Seq Scan on orders" }],
          structuredContent: {
            summary: {
              has_full_scan: true,
              tables: ["orders"],
              indexes: [],
              nodes: [{ operation: "Seq Scan", relation: "orders", estimated_rows: 50000 }]
            }
          }
        }
      });
    }
    if (name === "dbx_query") {
      const sql = String(args.sql || "");
      if (/COUNT\\(\\*\\)\\s+AS\\s+affected_rows/i.test(sql)) {
        return send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "affected_rows: 42" }],
            structuredContent: { columns: ["affected_rows"], rows: [{ affected_rows: 42 }] }
          }
        });
      }
      if (/pg_stat_activity|pg_locks|pg_stat_user_tables/i.test(sql)) {
        return send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { columns: ["pid", "state"], rows: [{ pid: 101, state: "active" }] }
          }
        });
      }
      if (/FROM\\s+cfg_items/i.test(sql)) {
        const rows = args.connection_name === "app_prod"
          ? [{ id: 1, val: "new" }, { id: 2, val: "only_src" }]
          : [{ id: 1, val: "old" }];
        return send({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { columns: ["id", "val"], rows }
          }
        });
      }
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            columns: ["id", "email", "msisdn", "password"],
            rows: [{ id: 1, email: "alice@example.com", msisdn: "081234567890", password: "secret" }]
          }
        }
      });
    }
  }
  send({ jsonrpc: "2.0", id: req.id, result: {} });
});
`;
  writeFileSync(mockUpstreamPath, mockSource, "utf8");

  const client = createStdioClient(
    process.execPath,
    [SERVER_PATH, mockUpstreamPath],
    { ...process.env, DBX_MCP_BIN: process.execPath }
  );

  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mock-e2e", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2024-11-05");
    client.notify("notifications/initialized");

    const list = await client.request("tools/list", {});
    assert.equal(list.result.tools.length, 23, "16 native + 7 Pro = 23 tools");

    const conns = await client.request("tools/call", { name: "dbx_list_connections", arguments: {} });
    assert.equal(extractConnections(conns.result).length, 8);

    // 1. dbx_schema_diff
    const sDiff = await client.request("tools/call", {
      name: "dbx_schema_diff",
      arguments: { source_connection_name: "app_prod", target_connection_name: "app_preprod" },
    });
    assert.deepEqual(sDiff.result.structuredContent.added_tables, ["audit_new"]);
    assert.equal(sDiff.result.structuredContent.preview_sql.length, 1);

    // 2. dbx_export_erd_mermaid
    const erd = await client.request("tools/call", {
      name: "dbx_export_erd_mermaid",
      arguments: { connection_name: "app_prod" },
    });
    assert.equal(erd.result.structuredContent.relationships.length, 1);
    assert.equal(erd.result.structuredContent.relationships[0].inferred, true);

    // 3. dbx_index_advisor
    const idx = await client.request("tools/call", {
      name: "dbx_index_advisor",
      arguments: { connection_name: "app_prod", sql: "SELECT id FROM orders WHERE user_id = 5" },
    });
    assert.ok(idx.result.structuredContent.recommendations[0].sql.includes("CREATE INDEX"));

    // 4. dbx_db_health
    const health = await client.request("tools/call", {
      name: "dbx_db_health",
      arguments: { connection_name: "app_prod" },
    });
    assert.equal(health.result.structuredContent.engine, "postgres");
    assert.equal(health.result.structuredContent.checks.length, 3);

    // 5. dbx_query_masked
    const masked = await client.request("tools/call", {
      name: "dbx_query_masked",
      arguments: { connection_name: "app_prod", sql: "SELECT id, email, msisdn, password FROM users" },
    });
    assert.equal(masked.result.structuredContent.rows[0].email, "a***@example.com");
    assert.equal(masked.result.structuredContent.rows[0].msisdn, "0812****7890");
    assert.equal(masked.result.structuredContent.rows[0].password, "[REDACTED]");

    // 6. dbx_data_diff
    const dDiff = await client.request("tools/call", {
      name: "dbx_data_diff",
      arguments: {
        source_connection_name: "app_prod",
        target_connection_name: "app_preprod",
        table: "cfg_items",
        primary_key_columns: ["id"],
      },
    });
    assert.equal(dDiff.result.structuredContent.summary.added_count, 1);
    assert.equal(dDiff.result.structuredContent.summary.changed_count, 1);

    // 7. dbx_ddl_rollback with live dry-run count
    const rb = await client.request("tools/call", {
      name: "dbx_ddl_rollback",
      arguments: {
        connection_name: "app_prod",
        sql: "DELETE FROM sessions WHERE expired = true;",
        run_dry_run_count: true,
      },
    });
    assert.equal(rb.result.structuredContent.dry_run_results[0].affected_rows, 42);
  } finally {
    client.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Live End-to-End Stdio Smoke Test against real dbx-mcp.exe
// ---------------------------------------------------------------------------

test("Live E2E stdio smoke test: server.mjs wrapping real dbx-mcp.exe", async () => {
  const client = createStdioClient(process.execPath, [SERVER_PATH]);
  try {
    // 1. initialize
    const initResp = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-pro-bridge-test", version: "1.0.0" },
    });
    assert.ok(!initResp.error, `initialize error: ${JSON.stringify(initResp.error)}`);
    assert.ok(initResp.result.protocolVersion, "protocolVersion present");
    assert.ok(initResp.result.capabilities?.tools, "tools capability present");

    client.notify("notifications/initialized");

    // 2. tools/list
    const listResp = await client.request("tools/list", {});
    assert.ok(!listResp.error, `tools/list error: ${JSON.stringify(listResp.error)}`);
    const tools = listResp.result.tools;
    assert.ok(Array.isArray(tools), "tools is array");

    const toolNames = new Set(tools.map((t) => t.name));
    for (const pro of PRO_TOOLS) {
      assert.ok(toolNames.has(pro.name), `Missing Pro tool: ${pro.name}`);
    }
    assert.ok(toolNames.has("dbx_list_connections"), "Missing native tool: dbx_list_connections");

    // 3. Pro tool invocation (dbx_ddl_rollback dry_run=false works without live DB)
    const rollbackResp = await client.request("tools/call", {
      name: "dbx_ddl_rollback",
      arguments: {
        sql: "ALTER TABLE invoices ADD COLUMN tax_code varchar(32);",
        run_dry_run_count: false,
      },
    });
    assert.ok(!rollbackResp.error);
    assert.equal(rollbackResp.result.isError, undefined);
    assert.match(
      rollbackResp.result.structuredContent.rollback_sql,
      /ALTER TABLE invoices DROP COLUMN IF EXISTS tax_code;/
    );

    // 4. Native tool proxy: dbx_list_connections
    const connResp = await client.request("tools/call", {
      name: "dbx_list_connections",
      arguments: {},
    });
    assert.ok(!connResp.error, `dbx_list_connections RPC error: ${JSON.stringify(connResp.error)}`);

    const isPolicyUnavailable =
      Boolean(connResp.result?.isError) &&
      String(connResp.result?.content?.[0]?.text || "").includes("DATA_MIGRATION_REQUIRED");

    console.log(
      `[Live E2E] initialize OK (server=${initResp.result.serverInfo?.name} v${initResp.result.serverInfo?.version}) | tools/list count=${tools.length} (includes all 7 Pro tools) | dbx_list_connections isError=${Boolean(connResp.result?.isError)}`
    );

    if (!connResp.result?.isError) {
      const conns = extractConnections(connResp.result);
      console.log(
        `[Live E2E] dbx_list_connections returned ${conns.length} connection(s): ${conns.map((c) => c.name).join(", ")}`
      );
      assert.equal(tools.length, 23, `Expected 23 tools (16 native + 7 Pro), got ${tools.length}`);
      assert.equal(conns.length, 8, `Expected 8 connections, got ${conns.length}`);
    } else if (isPolicyUnavailable) {
      console.log(
        `[Live E2E] Upstream dbx-mcp.exe reported environment state: ${connResp.result.content[0].text} (fallback catalog=${tools.length} tools; bridge proxy verified cleanly).`
      );
    } else {
      throw new Error(`dbx_list_connections unexpected error: ${connResp.result?.content?.[0]?.text}`);
    }
  } finally {
    client.close();
  }
});
