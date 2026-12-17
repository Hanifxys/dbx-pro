// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIT_ROLLBACK_STORAGE_KEY,
  analyzeWriteSql,
  buildBeforeSnapshotSql,
  buildTransactionSandboxSql,
  clearAuditEntries,
  deleteAuditEntry,
  formatAuditEvidenceJson,
  formatAuditEvidenceMarkdown,
  generateAuditRollbackSql,
  loadAuditEntries,
  markAuditEntryRolledBack,
  MAX_AUDIT_ENTRIES,
  recordAuditEntry,
} from "../auditRollback";
import { buildCommandPaletteItems, searchCommandPaletteItems } from "../commandPalette";
import ProAuditRollbackDialog from "@/components/pro/ProAuditRollbackDialog.vue";
import ProEditorToolbarActions from "@/components/pro/ProEditorToolbarActions.vue";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("auditRollback.analyzeWriteSql", () => {
  it("strips leading comments and classifies UPDATE / DELETE / INSERT / DDL / OTHER", () => {
    const upd = analyzeWriteSql(`-- ticket CR-1042\n/* safe patch */ UPDATE "public"."users" SET status = 'inactive' WHERE id = 42;`);
    expect(upd.statementKind).toBe("UPDATE");
    expect(upd.targetTable).toBe('"public"."users"');
    expect(upd.whereClause).toBe("id = 42");
    expect(upd.isUnboundedWrite).toBe(false);

    const del = analyzeWriteSql("DELETE FROM APP_PROD.SUBSCRIBERS WHERE status = 'EXPIRED';");
    expect(del.statementKind).toBe("DELETE");
    expect(del.targetTable).toBe("APP_PROD.SUBSCRIBERS");
    expect(del.whereClause).toBe("status = 'EXPIRED'");
    expect(del.isUnboundedWrite).toBe(false);

    const ins = analyzeWriteSql("INSERT INTO `orders` (id, total) VALUES (1, 99);");
    expect(ins.statementKind).toBe("INSERT");
    expect(ins.targetTable).toBe("`orders`");
    expect(ins.isUnboundedWrite).toBe(false);

    const ddl = analyzeWriteSql("ALTER TABLE public.accounts ADD COLUMN tier VARCHAR(16);");
    expect(ddl.statementKind).toBe("DDL");
    expect(ddl.targetTable).toBe("public.accounts");
    expect(ddl.isUnboundedWrite).toBe(false);

    const idxDdl = analyzeWriteSql("CREATE INDEX idx_users_email ON public.users (email);");
    expect(idxDdl.statementKind).toBe("DDL");
    expect(idxDdl.targetTable).toBe("public.users");

    const sel = analyzeWriteSql("-- UPDATE fake\nSELECT id FROM users WHERE id = 1;");
    expect(sel.statementKind).toBe("OTHER");
    expect(sel.isUnboundedWrite).toBe(false);
  });

  it("ignores WHERE inside string literals or subqueries and detects unbounded writes", () => {
    const literalWhere = analyzeWriteSql("UPDATE users SET note = 'from where clause';");
    expect(literalWhere.statementKind).toBe("UPDATE");
    expect(literalWhere.whereClause).toBeUndefined();
    expect(literalWhere.isUnboundedWrite).toBe(true);

    const subqueryWhere = analyzeWriteSql("UPDATE orders SET total = (SELECT SUM(amount) FROM items WHERE order_id = orders.id) WHERE status = 'OPEN' RETURNING id;");
    expect(subqueryWhere.whereClause).toBe("status = 'OPEN'");
    expect(subqueryWhere.isUnboundedWrite).toBe(false);

    const delNoWhere = analyzeWriteSql("DELETE FROM temp_sessions;");
    expect(delNoWhere.isUnboundedWrite).toBe(true);

    const trunc = analyzeWriteSql("TRUNCATE TABLE audit_staging;");
    expect(trunc.statementKind).toBe("DDL");
    expect(trunc.targetTable).toBe("audit_staging");
    expect(trunc.isUnboundedWrite).toBe(true);
  });
});

describe("auditRollback.buildBeforeSnapshotSql", () => {
  it("builds dialect-aware SELECT snapshot queries for UPDATE and DELETE", () => {
    expect(buildBeforeSnapshotSql("UPDATE users SET active = 0 WHERE role = 'guest';", 250)).toBe("SELECT * FROM users WHERE role = 'guest' LIMIT 250");

    expect(buildBeforeSnapshotSql("DELETE FROM APP_PROD.SUBSCRIBERS WHERE id IN (1, 2);", 500, "oracle")).toBe("SELECT * FROM APP_PROD.SUBSCRIBERS WHERE id IN (1, 2) FETCH FIRST 500 ROWS ONLY");

    expect(buildBeforeSnapshotSql("UPDATE users u SET u.active = 0 WHERE u.id = 9;", { limit: 100 })).toBe("SELECT * FROM users u WHERE u.id = 9 LIMIT 100");
  });

  it("returns null for non-DML, INSERT, or empty SQL", () => {
    expect(buildBeforeSnapshotSql("INSERT INTO users (id) VALUES (1);")).toBeNull();
    expect(buildBeforeSnapshotSql("DROP TABLE temp_t;")).toBeNull();
    expect(buildBeforeSnapshotSql("SELECT * FROM users;")).toBeNull();
    expect(buildBeforeSnapshotSql("   ")).toBeNull();
  });
});

describe("auditRollback.generateAuditRollbackSql", () => {
  it("generates exact inverse INSERTs for DELETE using captured beforeSnapshot with literal escaping", () => {
    const rb = generateAuditRollbackSql("DELETE FROM users WHERE id IN (1, 2);", {
      columns: ["id", "name", "active", "deleted_at", "meta"],
      rows: [
        [1, "O'Brien", true, null, { tier: "gold" }],
        [2, "Alice", false, "2026-01-01", null],
      ],
    });

    expect(rb).toBe(["BEGIN;", `INSERT INTO users (id, name, active, deleted_at, meta) VALUES (1, 'O''Brien', TRUE, NULL, '{"tier":"gold"}');`, `INSERT INTO users (id, name, active, deleted_at, meta) VALUES (2, 'Alice', FALSE, '2026-01-01', NULL);`, "COMMIT;"].join("\n"));
  });

  it("generates exact inverse UPDATEs using pkColumn, id fallback, or first column", () => {
    const rbById = generateAuditRollbackSql("UPDATE users SET status = 'LOCKED', retries = 3 WHERE id = 10;", {
      columns: ["status", "id", "retries"],
      rows: [["ACTIVE", 10, 0]],
    });
    expect(rbById).toBe(["BEGIN;", "UPDATE users SET status = 'ACTIVE', retries = 0 WHERE id = 10;", "COMMIT;"].join("\n"));

    const rbCustomPk = generateAuditRollbackSql(
      "UPDATE subscribers SET balance = 0 WHERE msisdn = '081234567890';",
      {
        columns: ["msisdn", "balance", "plan"],
        rows: [["081234567890", 50000, "HALO"]],
      },
      "msisdn",
    );
    expect(rbCustomPk).toBe(["BEGIN;", "UPDATE subscribers SET balance = 50000, plan = 'HALO' WHERE msisdn = '081234567890';", "COMMIT;"].join("\n"));

    const rbFirstCol = generateAuditRollbackSql("UPDATE settings SET val = 'off';", {
      columns: ["setting_key", "val"],
      rows: [["feature_x", "on"]],
    });
    expect(rbFirstCol).toContain("WHERE setting_key = 'feature_x';");
  });

  it("handles DDL inverse rollback and template fallbacks", () => {
    expect(generateAuditRollbackSql("ALTER TABLE users ADD COLUMN nick VARCHAR(32);")).toContain("ALTER TABLE users DROP COLUMN nick;");
    expect(generateAuditRollbackSql("ALTER TABLE users RENAME COLUMN nick TO handle;")).toContain("ALTER TABLE users RENAME COLUMN handle TO nick;");
    expect(generateAuditRollbackSql("ALTER TABLE old_tbl RENAME TO new_tbl;")).toContain("ALTER TABLE new_tbl RENAME TO old_tbl;");
    expect(generateAuditRollbackSql("CREATE VIEW active_users AS SELECT * FROM users;")).toContain("DROP VIEW IF EXISTS active_users;");
    expect(generateAuditRollbackSql("INSERT INTO logs (msg) VALUES ('ok');")).toContain("No automatic inverse rollback SQL");
  });
});

describe("auditRollback.buildTransactionSandboxSql", () => {
  it("wraps SQL in BEGIN/ROLLBACK for preview and BEGIN/COMMIT for commit without double semicolons", () => {
    expect(buildTransactionSandboxSql("UPDATE users SET a = 1 WHERE id = 1;; ", "preview")).toBe("BEGIN;\nUPDATE users SET a = 1 WHERE id = 1;\nROLLBACK;");
    expect(buildTransactionSandboxSql("DELETE FROM logs WHERE id = 5", "commit")).toBe("BEGIN;\nDELETE FROM logs WHERE id = 5;\nCOMMIT;");
    expect(buildTransactionSandboxSql("   ", "preview")).toBe("");
  });
});

describe("auditRollback local store & evidence exporters", () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    clearAuditEntries();
  });

  afterEach(() => {
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    }
  });

  it("records, loads newest-first bounded to 100, marks rolled_back, and deletes entries safely", () => {
    localStorage.setItem(AUDIT_ROLLBACK_STORAGE_KEY, "{not-valid-json");
    expect(loadAuditEntries()).toEqual([]);

    for (let i = 1; i <= MAX_AUDIT_ENTRIES + 5; i += 1) {
      recordAuditEntry({
        id: `entry-${i}`,
        createdAt: 1000 + i,
        connectionId: "conn-1",
        connectionName: "billing-prod",
        database: "billing",
        envTier: "prod",
        statementKind: "UPDATE",
        sql: `UPDATE t SET x = ${i} WHERE id = ${i};`,
        targetTable: "t",
        affectedRows: 1,
        rollbackSql: `UPDATE t SET x = 0 WHERE id = ${i};`,
        status: "captured",
      });
    }

    const loaded = loadAuditEntries();
    expect(loaded).toHaveLength(MAX_AUDIT_ENTRIES);
    expect(loaded[0]?.id).toBe(`entry-${MAX_AUDIT_ENTRIES + 5}`);

    const updated = markAuditEntryRolledBack(`entry-${MAX_AUDIT_ENTRIES + 5}`, "rolled_back", "Verified OK");
    expect(updated?.status).toBe("rolled_back");
    expect(updated?.rollbackExecutedAt).toBeTypeOf("number");
    expect(updated?.notes).toBe("Verified OK");

    const remaining = deleteAuditEntry(`entry-${MAX_AUDIT_ENTRIES + 5}`);
    expect(remaining).toHaveLength(MAX_AUDIT_ENTRIES - 1);

    clearAuditEntries();
    expect(loadAuditEntries()).toEqual([]);
  });

  it("exports Jira/CR Markdown and JSON with PII masking respected", () => {
    const entry = recordAuditEntry({
      id: "aud-cr-1",
      createdAt: Date.UTC(2026, 5, 10, 12, 0, 0),
      connectionId: "c1",
      connectionName: "core-prod-pg",
      database: "core",
      schema: "public",
      dbType: "postgres",
      envTier: "prod",
      statementKind: "UPDATE",
      sql: "UPDATE subscribers SET status = 'SUSPENDED' WHERE id = 1;",
      targetTable: "subscribers",
      affectedRows: 1,
      durationMs: 18,
      beforeSnapshot: {
        columns: ["id", "msisdn", "email", "password", "status"],
        rows: [[1, "081234567890", "andi@example.com", "topsecret", "ACTIVE"]],
      },
      rollbackSql: "BEGIN;\nUPDATE subscribers SET status = 'ACTIVE' WHERE id = 1;\nCOMMIT;",
      status: "captured",
    });

    const maskedMd = formatAuditEvidenceMarkdown(entry, { maskPii: true });
    expect(maskedMd).toContain("### DBX Audit & Rollback Evidence — subscribers");
    expect(maskedMd).toContain("0812****7890");
    expect(maskedMd).toContain("a***@example.com");
    expect(maskedMd).toContain("[REDACTED]");
    expect(maskedMd).not.toContain("081234567890");
    expect(maskedMd).not.toContain("topsecret");

    const unmaskedMd = formatAuditEvidenceMarkdown(entry, { maskPii: false });
    expect(unmaskedMd).toContain("081234567890");
    expect(unmaskedMd).toContain("topsecret");

    const maskedJson = JSON.parse(formatAuditEvidenceJson(entry, { maskPii: true }));
    expect(maskedJson.piiMasked).toBe(true);
    expect(maskedJson.sensitiveColumns).toEqual(["msisdn", "email", "password"]);
    expect(maskedJson.beforeSnapshot.rows[0]).toEqual([1, "0812****7890", "a***@example.com", "[REDACTED]", "ACTIVE"]);
  });
});

describe("ProAuditRollback integration & UI", () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    clearAuditEntries();
  });

  afterEach(() => {
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    }
  });

  it("exposes audit-rollback action in commandPalette search", () => {
    const items = buildCommandPaletteItems([]);
    const results = searchCommandPaletteItems(items, "rollback");
    expect(results[0]?.id).toBe("action:audit-rollback");
  });

  it("mounts ProEditorToolbarActions with Audit button and renders ProAuditRollbackDialog capture & trail tabs", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);

    const toolbarHost = document.createElement("div");
    document.body.appendChild(toolbarHost);
    const toolbarApp = createApp(ProEditorToolbarActions, {
      sql: "UPDATE users SET active = 0;",
      connectionName: "billing-prod-pg",
      dbType: "postgres",
    });
    toolbarApp.use(pinia);
    toolbarApp.mount(toolbarHost);
    await nextTick();

    expect(toolbarHost.textContent).toContain("Audit");
    toolbarApp.unmount();
    toolbarHost.remove();

    const dialogHost = document.createElement("div");
    document.body.appendChild(dialogHost);
    const dialogApp = createApp(ProAuditRollbackDialog, {
      open: true,
      sql: "UPDATE users SET active = 0;",
      connectionId: "conn-prod",
      connectionName: "billing-prod-pg",
      database: "billing",
      dbType: "postgres",
    });
    dialogApp.use(pinia);
    dialogApp.mount(dialogHost);
    await nextTick();
    await nextTick();

    expect(document.body.textContent).toContain("Change Safety & Audit Rollback");
    expect(document.body.textContent).toContain("Unbounded write detected");

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.includes("Save to Audit Log"));
    expect(saveBtn).toBeDefined();
    saveBtn!.click();
    await nextTick();

    expect(loadAuditEntries()).toHaveLength(1);
    expect(document.body.textContent).toContain("Saved to Log");

    dialogApp.unmount();
    dialogHost.remove();
  });
});
