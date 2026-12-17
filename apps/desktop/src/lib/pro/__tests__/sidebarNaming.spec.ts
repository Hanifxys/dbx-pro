import { describe, expect, it } from "vitest";
import { formatDbEngineTag, isSystemSchemaName } from "../sidebarNaming";

describe("sidebarNaming", () => {
  describe("formatDbEngineTag", () => {
    it.each([
      ["postgresql", "PG"],
      ["postgres", "PG"],
      ["POSTGRESQL", "PG"],
      ["oracle", "ORA"],
      ["mysql", "MY"],
      ["mariadb", "MARIA"],
      ["sqlserver", "MSSQL"],
      ["mssql", "MSSQL"],
      ["sqlite", "SQLITE"],
      ["mongodb", "MONGO"],
      ["mongo", "MONGO"],
      ["redis", "REDIS"],
      ["clickhouse", "CH"],
      ["elasticsearch", "ES"],
      ["easysearch", "ES"],
      ["dynamodb", "DDB"],
      ["duckdb", "DUCK"],
      ["doris", "DORIS"],
      ["dameng", "DM"],
    ])("maps %s -> %s", (dbType, expected) => {
      expect(formatDbEngineTag(dbType)).toBe(expected);
    });

    it("falls back to uppercase truncated to 5 chars and handles empty input", () => {
      expect(formatDbEngineTag(undefined)).toBe("");
      expect(formatDbEngineTag("")).toBe("");
      expect(formatDbEngineTag("   ")).toBe("");
      expect(formatDbEngineTag("tidb")).toBe("TIDB");
      expect(formatDbEngineTag("opengauss")).toBe("OPENG");
      expect(formatDbEngineTag("  gaussdb  ")).toBe("GAUSS");
    });
  });

  describe("isSystemSchemaName", () => {
    it.each([
      "pg_catalog",
      "pg_toast",
      "pg_temp_1",
      "pg_temp_42",
      "information_schema",
      "INFORMATION_SCHEMA",
      "aq$_schedules",
      "AQ$_QUEUE_TABLES",
      "dbms_output",
      "DBMS_STATS",
      "sys",
      "SYS",
      "system",
      "SYSTEM",
      "ctxsys",
      "mdsys",
      "xdb",
      "ordsys",
      "outln",
      "wmsys",
      "olapsys",
      "apex_050000",
      "APEX_230200",
      "flows_files",
      "sysman",
      "db_owner",
      "db_accessadmin",
      "guest",
    ])("detects system schema %s", (schemaName) => {
      expect(isSystemSchemaName(schemaName)).toBe(true);
    });

    it.each(["public", "rms", "app_prod", "oet", "dbo", "app", "analytics", "scott", "pg_custom", "", "   ", undefined])("keeps user or empty schema %s non-dimmed", (schemaName) => {
      expect(isSystemSchemaName(schemaName)).toBe(false);
    });
  });
});
