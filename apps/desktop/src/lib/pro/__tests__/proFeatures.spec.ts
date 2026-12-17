import { describe, expect, it } from "vitest";
import { countSensitiveColumns, isSensitiveColumn, maskCellValue } from "../piiMasking";
import { analyzeSqlRealtime, detectEnvTier, generateQuickRollbackSql } from "../sqlGuardrail";
import { profileResultSet } from "../gridProfiler";
import { generateCodeFromGrid } from "../codeGenerator";

describe("piiMasking", () => {
  it("detects sensitive PII and secret column names accurately without false positives", () => {
    const sensitive = [
      "msisdn",
      "customer_msisdn",
      "phone",
      "phone_number",
      "no_hp",
      "hp",
      "nik",
      "no_ktp",
      "ktp",
      "email",
      "userEmail",
      "password",
      "passwd",
      "client_secret",
      "access_token",
      "api_key",
      "apiKey",
      "ssn",
      "card_number",
      "npwp",
      "home_address",
    ];
    for (const col of sensitive) {
      expect(isSensitiveColumn(col), `expected ${col} to be sensitive`).toBe(true);
    }

    const nonSensitive = ["id", "created_at", "ship_date", "http_status", "session_id", "unique_key", "depth"];
    for (const col of nonSensitive) {
      expect(isSensitiveColumn(col), `expected ${col} NOT to be sensitive`).toBe(false);
    }
  });

  it("masks values according to column category while preserving null and undefined", () => {
    expect(maskCellValue("email", null)).toBe("NULL");
    expect(maskCellValue("email", undefined)).toBe("");
    expect(maskCellValue("email", "")).toBe("");
    expect(maskCellValue("username", "michael")).toBe("michael");

    expect(maskCellValue("password", "super-secret-123")).toBe("[REDACTED]");
    expect(maskCellValue("api_key", "sk_live_abc123")).toBe("[REDACTED]");
    expect(maskCellValue("access_token", "eyJhbGciOiJIUzI1NiJ9")).toBe("[REDACTED]");

    expect(maskCellValue("email", "michael@domain.com")).toBe("m***@domain.com");
    expect(maskCellValue("user_email", "a@b.co")).toBe("a***@b.co");

    expect(maskCellValue("msisdn", "081234567890")).toBe("0812****7890");
    expect(maskCellValue("nik", "3201234567890001")).toBe("3201****0001");
    expect(maskCellValue("no_hp", "123456")).toBe("12****56");
    expect(maskCellValue("hp", "1234")).toBe("****");

    expect(maskCellValue("address", "Jl. Sudirman No 12")).toBe("Jl***12");
    expect(maskCellValue("address", "abcdef")).toBe("ab***ef");
  });

  it("counts sensitive columns in a result set", () => {
    const matched = countSensitiveColumns(["id", "msisdn", "email", "status", "nik", "created_at"]);
    expect(matched).toEqual(["msisdn", "email", "nik"]);
  });
});

describe("sqlGuardrail", () => {
  it("detects production, preprod, and dev environment tiers", () => {
    expect(detectEnvTier("CoreBilling", "oracle")).toEqual({ tier: "prod", label: "PROD / ORACLE" });
    expect(detectEnvTier("billing-prod-pg", "postgres")).toEqual({ tier: "prod", label: "PROD" });
    expect(detectEnvTier("preprod-oracle", "oracle")).toEqual({ tier: "preprod", label: "PREPROD" });
    expect(detectEnvTier("orders-staging", "mysql")).toEqual({ tier: "preprod", label: "PREPROD" });
    expect(detectEnvTier("stg_db", "postgres")).toEqual({ tier: "preprod", label: "PREPROD" });
    expect(detectEnvTier("pre-release-db", "mysql")).toEqual({ tier: "preprod", label: "PREPROD" });
    expect(detectEnvTier("nonprod-cluster", "mysql")).toEqual({ tier: "preprod", label: "PREPROD" });
    expect(detectEnvTier("local-dev", "postgres")).toEqual({ tier: "dev", label: "DEV" });
  });

  it("flags critical, warning, and info SQL risks in real time", () => {
    const updateNoWhere = analyzeSqlRealtime("UPDATE users SET active = 0;", "dev");
    expect(updateNoWhere.some((f) => f.severity === "critical" && f.code === "UPDATE_NO_WHERE")).toBe(true);

    const deleteNoWhere = analyzeSqlRealtime("DELETE FROM orders;", "dev");
    expect(deleteNoWhere.some((f) => f.severity === "critical" && f.code === "DELETE_NO_WHERE")).toBe(true);

    const dropStmt = analyzeSqlRealtime("DROP TABLE temp_users;", "dev");
    expect(dropStmt.some((f) => f.severity === "critical" && f.code === "DESTRUCTIVE_DDL")).toBe(true);

    const truncateStmt = analyzeSqlRealtime("TRUNCATE TABLE audit_logs;", "dev");
    expect(truncateStmt.some((f) => f.severity === "critical" && f.code === "DESTRUCTIVE_DDL")).toBe(true);

    const selectStarLike = analyzeSqlRealtime("SELECT * FROM customers WHERE name LIKE '%john%' LIMIT 10;", "prod");
    expect(selectStarLike.some((f) => f.severity === "warning" && f.code === "SELECT_STAR")).toBe(true);
    expect(selectStarLike.some((f) => f.severity === "warning" && f.code === "LEADING_WILDCARD_LIKE")).toBe(true);
    expect(selectStarLike.some((f) => f.code === "UNBOUNDED_SELECT")).toBe(false);

    const unboundedProd = analyzeSqlRealtime("SELECT id, name FROM users WHERE active = 1;", "prod");
    expect(unboundedProd).toEqual([
      expect.objectContaining({ severity: "info", code: "UNBOUNDED_SELECT" }),
    ]);

    const boundedOracle = analyzeSqlRealtime("SELECT id FROM users WHERE ROWNUM <= 50;", "prod");
    expect(boundedOracle).toEqual([]);

    const countOnly = analyzeSqlRealtime("SELECT COUNT(*) FROM users;", "dev");
    expect(countOnly).toEqual([]);

    const ignoredCommentsAndLiterals = analyzeSqlRealtime(
      "-- DROP TABLE users;\nSELECT 'DELETE FROM users' AS note FROM dual LIMIT 1;",
      "prod",
    );
    expect(ignoredCommentsAndLiterals).toEqual([]);
  });

  it("generates quick rollback SQL and dry-run templates for DDL/DML statements", () => {
    const alterRb = generateQuickRollbackSql("ALTER TABLE users ADD COLUMN nickname VARCHAR(64);");
    expect(alterRb).toContain("SELECT COUNT(*) AS affected_rows FROM users;");
    expect(alterRb).toContain("ALTER TABLE users DROP COLUMN nickname;");

    const indexRb = generateQuickRollbackSql("CREATE INDEX idx_users_email ON users (email);");
    expect(indexRb).toContain("DROP INDEX idx_users_email;");
    expect(indexRb).toContain("ON users");

    const tableRb = generateQuickRollbackSql("CREATE TABLE IF NOT EXISTS temp_audit (id INT);");
    expect(tableRb).toContain("SELECT COUNT(*) AS row_count FROM temp_audit;");
    expect(tableRb).toContain("DROP TABLE IF EXISTS temp_audit;");

    const updateRb = generateQuickRollbackSql("UPDATE users SET status = 'inactive' WHERE id = 42;");
    expect(updateRb).toContain("SELECT COUNT(*) AS rows_to_update FROM users WHERE id = 42;");
    expect(updateRb).toContain("SELECT * FROM users WHERE id = 42;");

    const deleteRb = generateQuickRollbackSql("DELETE FROM sessions WHERE expired_at < '2025-01-01';");
    expect(deleteRb).toContain("SELECT COUNT(*) AS rows_to_delete FROM sessions WHERE expired_at < '2025-01-01';");

    expect(generateQuickRollbackSql("SELECT id FROM users LIMIT 10;")).toBeNull();
  });
});

describe("gridProfiler", () => {
  it("computes per-column statistics, numeric aggregates, top 3 values, and inferred types", () => {
    const columns = ["id", "score", "active", "msisdn", "created_at", "empty_col"];
    const rows: unknown[][] = [
      [1, 10.5, true, "081234567890", "2026-01-01T10:00:00Z", null],
      [2, 20.5, false, "081234567890", "2026-01-02T10:00:00Z", null],
      [3, null, true, "081299998888", "2026-01-03T10:00:00Z", null],
      [4, 30.0, true, "081211112222", null, null],
    ];

    const stats = profileResultSet(columns, rows);
    expect(stats).toHaveLength(6);

    expect(stats[0]).toMatchObject({
      column: "id",
      totalRows: 4,
      nullCount: 0,
      nullPct: 0,
      distinctCount: 4,
      inferredType: "integer",
      min: 1,
      max: 4,
      avg: 2.5,
      sum: 10,
    });

    expect(stats[1]).toMatchObject({
      column: "score",
      nullCount: 1,
      nullPct: 25,
      distinctCount: 3,
      inferredType: "float",
      min: 10.5,
      max: 30,
      avg: 20.333333333333332,
      sum: 61,
    });

    expect(stats[2]).toMatchObject({
      column: "active",
      inferredType: "boolean",
      topValues: [
        { value: "true", count: 3 },
        { value: "false", count: 1 },
      ],
    });

    // Leading-zero phone number must stay string, not integer
    expect(stats[3].inferredType).toBe("string");
    expect(stats[3].topValues[0]).toEqual({ value: "081234567890", count: 2 });

    expect(stats[4]).toMatchObject({
      column: "created_at",
      inferredType: "date",
      nullCount: 1,
      nullPct: 25,
    });

    expect(stats[5]).toMatchObject({
      column: "empty_col",
      inferredType: "empty",
      nullCount: 4,
      nullPct: 100,
      distinctCount: 0,
    });
  });
});

describe("codeGenerator", () => {
  const columns = ["user_id", "email", "balance", "is_active", "created_at", "note"];
  const rows: unknown[][] = [
    [1, "a@example.com", 99.5, true, "2026-01-01T00:00:00Z", "first"],
    [2, null, null, null, null, "second"],
  ];

  it("generates idiomatic Go struct with db/json tags and pointer types for nullable fields", () => {
    const goCode = generateCodeFromGrid("go", "user_account", columns, rows);
    expect(goCode).toContain('import "time"');
    expect(goCode).toContain("type UserAccount struct {");
    expect(goCode).toContain('UserId int64 `db:"user_id" json:"user_id"`');
    expect(goCode).toContain('Email *string `db:"email" json:"email"`');
    expect(goCode).toContain('Balance *float64 `db:"balance" json:"balance"`');
    expect(goCode).toContain('IsActive *bool `db:"is_active" json:"is_active"`');
    expect(goCode).toContain('CreatedAt *time.Time `db:"created_at" json:"created_at"`');
    expect(goCode).toContain('Note string `db:"note" json:"note"`');
  });

  it("generates clean TypeScript interface", () => {
    const tsCode = generateCodeFromGrid("typescript", "user_account", columns, rows);
    expect(tsCode).toContain("export interface UserAccount {");
    expect(tsCode).toContain("  user_id: number;");
    expect(tsCode).toContain("  email: string | null;");
    expect(tsCode).toContain("  balance: number | null;");
    expect(tsCode).toContain("  is_active: boolean | null;");
  });

  it("generates clean Zod schema", () => {
    const zodCode = generateCodeFromGrid("zod", "user_account", columns, rows);
    expect(zodCode).toContain('import { z } from "zod";');
    expect(zodCode).toContain("export const UserAccountSchema = z.object({");
    expect(zodCode).toContain("  user_id: z.number().int(),");
    expect(zodCode).toContain("  email: z.string().nullable(),");
    expect(zodCode).toContain("  balance: z.number().nullable(),");
    expect(zodCode).toContain("  is_active: z.boolean().nullable(),");
  });

  it("generates clean SQL DDL", () => {
    const ddlCode = generateCodeFromGrid("ddl", "UserAccount", columns, rows);
    expect(ddlCode).toContain("CREATE TABLE user_account (");
    expect(ddlCode).toContain("  user_id BIGINT NOT NULL,");
    expect(ddlCode).toContain("  email VARCHAR(255),");
    expect(ddlCode).toContain("  balance DOUBLE PRECISION,");
    expect(ddlCode).toContain("  is_active BOOLEAN,");
    expect(ddlCode).toContain("  created_at TIMESTAMP,");
    expect(ddlCode).toContain("  note VARCHAR(255) NOT NULL");
  });
});
