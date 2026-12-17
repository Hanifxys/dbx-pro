const DB_ENGINE_TAGS: Record<string, string> = {
  postgresql: "PG",
  postgres: "PG",
  oracle: "ORA",
  mysql: "MY",
  mariadb: "MARIA",
  sqlserver: "MSSQL",
  mssql: "MSSQL",
  sqlite: "SQLITE",
  mongodb: "MONGO",
  mongo: "MONGO",
  redis: "REDIS",
  clickhouse: "CH",
  elasticsearch: "ES",
  easysearch: "ES",
  dynamodb: "DDB",
  duckdb: "DUCK",
  doris: "DORIS",
  dameng: "DM",
};

const SYSTEM_SCHEMA_EXACT = new Set(["pg_catalog", "pg_toast", "information_schema", "sys", "system", "ctxsys", "mdsys", "xdb", "ordsys", "outln", "wmsys", "olapsys", "flows_files", "sysman", "db_owner", "db_accessadmin", "guest"]);

const SYSTEM_SCHEMA_PREFIXES = ["pg_temp_", "aq$_", "dbms_", "apex_"] as const;

export function formatDbEngineTag(dbType?: string): string {
  const normalized = dbType?.trim().toLowerCase() ?? "";
  if (!normalized) return "";
  const mapped = DB_ENGINE_TAGS[normalized];
  if (mapped) return mapped;
  return normalized.toUpperCase().slice(0, 5);
}

export function isSystemSchemaName(name?: string): boolean {
  const normalized = name?.trim().toLowerCase() ?? "";
  if (!normalized) return false;
  if (SYSTEM_SCHEMA_EXACT.has(normalized)) return true;
  return SYSTEM_SCHEMA_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}
