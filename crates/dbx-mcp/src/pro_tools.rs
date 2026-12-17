//! Pro-Plan read-only DBA & data-safety tools for MCP:
//! - Live DBA Health & Lock Monitor (`health_queries_for_db`, `format_db_health_markdown`)
//! - PII Detector & Masker (`mask_sensitive_rows`, `format_masked_query_markdown`)
//! - Cross-Env Table Data Diff (`build_data_diff_select_sql`, `compute_data_diff`, `format_data_diff_markdown`)
//! - DDL/DML Rollback Generator & Dry-Run Count (`analyze_ddl_dml_rollback`, `format_rollback_markdown`)

use std::collections::{BTreeMap, HashMap};

use dbx_core::models::connection::DatabaseType;
use serde::Serialize;
use serde_json::{Map, Value};
#[cfg(test)]
use serde_json::json;
use sqlparser::ast::{
    AlterTableOperation, FromTable, ObjectName, Statement, TableFactor, TableWithJoins,
};
use sqlparser::dialect::{Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect};
use sqlparser::parser::Parser;

// ============================================================================
// 1. Live DBA Health & Lock Monitor (`dbx_db_health`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HealthQuerySpec {
    pub key: &'static str,
    pub title: &'static str,
    pub sql: &'static str,
    pub privilege_hint: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HealthSectionResult {
    pub key: String,
    pub title: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Returns read-only diagnostic health queries tailored to the target database engine.
pub fn health_queries_for_db(db_type: DatabaseType) -> Vec<HealthQuerySpec> {
    match db_type {
        DatabaseType::Postgres | DatabaseType::OpenGauss => vec![
            HealthQuerySpec {
                key: "activity_summary",
                title: "Session Activity Summary",
                sql: "SELECT COALESCE(state, 'unknown') AS state, COUNT(*) AS sessions, COALESCE(MAX(EXTRACT(EPOCH FROM (now() - query_start)))::bigint, 0) AS max_duration_secs FROM pg_stat_activity WHERE pid <> pg_backend_pid() GROUP BY state ORDER BY sessions DESC",
                privilege_hint: None,
            },
            HealthQuerySpec {
                key: "long_running_queries",
                title: "Active & Long-Running Queries",
                sql: "SELECT pid, usename, state, wait_event_type, wait_event, COALESCE(EXTRACT(EPOCH FROM (now() - query_start))::bigint, 0) AS duration_secs, LEFT(query, 200) AS query_snippet FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state IS NOT NULL AND state <> 'idle' ORDER BY query_start ASC NULLS LAST LIMIT 20",
                privilege_hint: None,
            },
            HealthQuerySpec {
                key: "blocking_locks",
                title: "Blocking Lock Chains",
                sql: "SELECT blocked.pid AS blocked_pid, blocked.usename AS blocked_user, blocker.pid AS blocker_pid, blocker.usename AS blocker_user, LEFT(blocked.query, 160) AS blocked_query, LEFT(blocker.query, 160) AS blocker_query FROM pg_locks bl JOIN pg_stat_activity blocked ON bl.pid = blocked.pid JOIN pg_locks kl ON kl.locktype = bl.locktype AND kl.database IS NOT DISTINCT FROM bl.database AND kl.relation IS NOT DISTINCT FROM bl.relation AND kl.page IS NOT DISTINCT FROM bl.page AND kl.tuple IS NOT DISTINCT FROM bl.tuple AND kl.transactionid IS NOT DISTINCT FROM bl.transactionid AND kl.pid <> bl.pid JOIN pg_stat_activity blocker ON kl.pid = blocker.pid WHERE NOT bl.granted AND kl.granted LIMIT 25",
                privilege_hint: None,
            },
            HealthQuerySpec {
                key: "table_bloat",
                title: "Top Tables by Dead Tuples",
                sql: "SELECT schemaname, relname, n_live_tup, n_dead_tup, CASE WHEN (n_live_tup + n_dead_tup) > 0 THEN ROUND(100.0 * n_dead_tup / (n_live_tup + n_dead_tup), 2) ELSE 0 END AS dead_pct, last_autovacuum FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 20",
                privilege_hint: None,
            },
        ],
        DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks => vec![
            HealthQuerySpec {
                key: "processlist_summary",
                title: "Processlist Command Summary",
                sql: "SELECT COMMAND, COUNT(*) AS sessions, COALESCE(MAX(TIME), 0) AS max_time_secs FROM information_schema.processlist GROUP BY COMMAND ORDER BY sessions DESC",
                privilege_hint: Some("Requires PROCESS privilege to view sessions from other users."),
            },
            HealthQuerySpec {
                key: "active_queries",
                title: "Active Queries (Processlist)",
                sql: "SELECT ID, USER, HOST, DB, COMMAND, TIME AS duration_secs, STATE, LEFT(INFO, 200) AS query_snippet FROM information_schema.processlist WHERE COMMAND <> 'Sleep' ORDER BY TIME DESC LIMIT 30",
                privilege_hint: Some("Requires PROCESS privilege to view sessions from other users."),
            },
        ],
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle => vec![
            HealthQuerySpec {
                key: "active_sessions",
                title: "Active Sessions (v$session)",
                sql: "SELECT sid, serial#, username, status, event, last_call_et AS duration_secs, sql_id FROM v$session WHERE username IS NOT NULL AND status = 'ACTIVE' AND ROWNUM <= 30",
                privilege_hint: Some("Requires SELECT privilege on v_$session (or SELECT_CATALOG_ROLE)."),
            },
            HealthQuerySpec {
                key: "locked_objects",
                title: "Locked Objects (v$locked_object)",
                sql: "SELECT lo.session_id AS sid, lo.oracle_username, lo.os_user_name, lo.locked_mode, ao.owner, ao.object_name FROM v$locked_object lo JOIN all_objects ao ON lo.object_id = ao.object_id WHERE ROWNUM <= 30",
                privilege_hint: Some("Requires SELECT privilege on v_$locked_object (or SELECT_CATALOG_ROLE)."),
            },
        ],
        _ => Vec::new(),
    }
}

fn cell_to_display(value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::String(s) => s.replace('\n', " ").replace('|', "\\|"),
        other => other.to_string(),
    }
}

fn render_markdown_table(columns: &[String], rows: &[Vec<Value>], max_rows: usize) -> String {
    if columns.is_empty() {
        return "_No columns returned._".to_string();
    }
    if rows.is_empty() {
        return "_0 rows._".to_string();
    }
    let mut lines = Vec::new();
    lines.push(format!("| {} |", columns.join(" | ")));
    lines.push(format!("| {} |", columns.iter().map(|_| "---").collect::<Vec<_>>().join(" | ")));
    for row in rows.iter().take(max_rows) {
        let cells: Vec<String> = (0..columns.len())
            .map(|idx| row.get(idx).map(cell_to_display).unwrap_or_default())
            .collect();
        lines.push(format!("| {} |", cells.join(" | ")));
    }
    if rows.len() > max_rows {
        lines.push(format!("_... and {} more rows._", rows.len() - max_rows));
    }
    lines.join("\n")
}

pub fn format_db_health_markdown(
    connection_name: &str,
    db_type: &str,
    database: &str,
    sections: &[HealthSectionResult],
) -> String {
    let mut lines = vec![
        format!("# Database Health Snapshot: `{connection_name}` ({db_type})"),
        format!("Database: `{database}`"),
    ];
    if sections.is_empty() {
        lines.push(String::new());
        lines.push(format!(
            "Live lock/activity health checks are currently tailored for PostgreSQL, MySQL, and Oracle (not `{db_type}`)."
        ));
        return lines.join("\n");
    }
    for section in sections {
        lines.push(String::new());
        lines.push(format!("## {} ({} rows)", section.title, section.row_count));
        if let Some(err) = &section.error {
            lines.push(format!("> Unavailable: {err}"));
            if let Some(note) = &section.note {
                lines.push(format!("> Hint: {note}"));
            }
        } else {
            lines.push(render_markdown_table(&section.columns, &section.rows, 30));
        }
    }
    lines.join("\n")
}

// ============================================================================
// 2. PII Detector & Masker (`mask_sensitive_rows` / `dbx_query_masked`)
// ============================================================================

const SECRET_PATTERNS: &[&str] = &["password", "passwd", "secret", "token", "api_key"];
const EMAIL_PATTERNS: &[&str] = &["email"];
const ID_PHONE_PATTERNS: &[&str] = &["msisdn", "phone", "no_hp", "nik", "ktp", "ssn", "card_number", "npwp"];
const ADDRESS_PATTERNS: &[&str] = &["address"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PiiKind {
    Secret,
    Email,
    PhoneOrId,
    AddressOrCustom,
}

/// Classifies whether a column name matches built-in PII/secret patterns or user-supplied extra columns.
pub fn classify_sensitive_column(column_name: &str, extra_columns: &[String]) -> Option<PiiKind> {
    let lower = column_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if SECRET_PATTERNS.iter().any(|pat| lower.contains(pat)) {
        return Some(PiiKind::Secret);
    }
    if EMAIL_PATTERNS.iter().any(|pat| lower.contains(pat)) {
        return Some(PiiKind::Email);
    }
    if ID_PHONE_PATTERNS.iter().any(|pat| lower.contains(pat)) {
        return Some(PiiKind::PhoneOrId);
    }
    if ADDRESS_PATTERNS.iter().any(|pat| lower.contains(pat)) {
        return Some(PiiKind::AddressOrCustom);
    }
    if extra_columns
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .any(|pat| lower == pat || lower.contains(&pat))
    {
        return Some(PiiKind::AddressOrCustom);
    }
    None
}

fn mask_email(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((local, domain)) = trimmed.split_once('@') {
        let first = local.chars().next().map(|c| c.to_string()).unwrap_or_default();
        format!("{first}***@{domain}")
    } else {
        "***".to_string()
    }
}

fn mask_phone_or_id(raw: &str) -> String {
    let chars: Vec<char> = raw.trim().chars().collect();
    if chars.len() >= 8 {
        let prefix: String = chars[..4].iter().collect();
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("{prefix}****{suffix}")
    } else if chars.len() >= 5 {
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("****{suffix}")
    } else {
        "****".to_string()
    }
}

fn mask_address_or_custom(raw: &str) -> String {
    let chars: Vec<char> = raw.trim().chars().collect();
    if chars.len() > 6 {
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("***{suffix}")
    } else {
        "[MASKED]".to_string()
    }
}

pub fn mask_value(value: &Value, kind: PiiKind) -> Value {
    if value.is_null() {
        return Value::Null;
    }
    let raw = match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let masked = match kind {
        PiiKind::Secret => "[REDACTED]".to_string(),
        PiiKind::Email => mask_email(&raw),
        PiiKind::PhoneOrId => mask_phone_or_id(&raw),
        PiiKind::AddressOrCustom => mask_address_or_custom(&raw),
    };
    Value::String(masked)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MaskedRowsResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub masked_columns: Vec<String>,
    pub masked_cell_count: usize,
}

/// Deterministically masks all sensitive PII/secret columns in a query result set.
pub fn mask_sensitive_rows(
    columns: &[String],
    rows: &[Vec<Value>],
    extra_columns: &[String],
) -> MaskedRowsResult {
    let col_kinds: Vec<Option<PiiKind>> = columns
        .iter()
        .map(|col| classify_sensitive_column(col, extra_columns))
        .collect();

    let masked_columns: Vec<String> = columns
        .iter()
        .zip(col_kinds.iter())
        .filter_map(|(name, kind)| kind.map(|_| name.clone()))
        .collect();

    let mut masked_cell_count = 0usize;
    let masked_rows: Vec<Vec<Value>> = rows
        .iter()
        .map(|row| {
            row.iter()
                .enumerate()
                .map(|(idx, val)| match col_kinds.get(idx).copied().flatten() {
                    Some(kind) if !val.is_null() => {
                        masked_cell_count += 1;
                        mask_value(val, kind)
                    }
                    _ => val.clone(),
                })
                .collect()
        })
        .collect();

    MaskedRowsResult {
        columns: columns.to_vec(),
        rows: masked_rows,
        masked_columns,
        masked_cell_count,
    }
}

pub fn format_masked_query_markdown(
    connection_name: &str,
    database: &str,
    masked: &MaskedRowsResult,
) -> String {
    let lines = vec![
        format!("# Masked Query Result: `{connection_name}/{database}`"),
        format!(
            "- Rows: **{}**\n- Masked columns ({}): {}\n- Masked cells: **{}**",
            masked.rows.len(),
            masked.masked_columns.len(),
            if masked.masked_columns.is_empty() {
                "_none detected_".to_string()
            } else {
                masked.masked_columns.iter().map(|c| format!("`{c}`")).collect::<Vec<_>>().join(", ")
            },
            masked.masked_cell_count
        ),
        String::new(),
        render_markdown_table(&masked.columns, &masked.rows, 100),
    ];
    lines.join("\n")
}

// ============================================================================
// 3. Cross-Env Table Data Diff (`dbx_data_diff`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CellDiff {
    pub column: String,
    pub source: Value,
    pub target: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RowChange {
    pub primary_key: Map<String, Value>,
    pub changes: Vec<CellDiff>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DataDiffResult {
    pub is_identical: bool,
    pub table: String,
    pub primary_key_columns: Vec<String>,
    pub source_row_count: usize,
    pub target_row_count: usize,
    pub unchanged_row_count: usize,
    pub added_rows: Vec<Map<String, Value>>,
    pub removed_rows: Vec<Map<String, Value>>,
    pub changed_rows: Vec<RowChange>,
    pub sync_preview_sql: String,
}

fn is_safe_sql_identifier(ident: &str) -> bool {
    let trimmed = ident.trim();
    !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '$')
}

/// Builds a safe, bounded read-only `SELECT` query for fetching rows to compare in `dbx_data_diff`.
pub fn build_data_diff_select_sql(
    table: &str,
    schema: Option<&str>,
    where_clause: Option<&str>,
    pk_cols: &[String],
    max_rows: usize,
    db_type: DatabaseType,
) -> Result<String, String> {
    let table = table.trim();
    if !is_safe_sql_identifier(table) {
        return Err(format!("Invalid table identifier: `{table}`"));
    }
    if pk_cols.is_empty() {
        return Err("At least one primary_key_columns entry is required.".to_string());
    }
    for pk in pk_cols {
        if !is_safe_sql_identifier(pk) {
            return Err(format!("Invalid primary key column identifier: `{pk}`"));
        }
    }
    let qualified_table = match schema.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => {
            if !is_safe_sql_identifier(s) {
                return Err(format!("Invalid schema identifier: `{s}`"));
            }
            if table.contains('.') {
                table.to_string()
            } else {
                format!("{s}.{table}")
            }
        }
        None => table.to_string(),
    };

    let where_part = match where_clause.map(str::trim).filter(|w| !w.is_empty()) {
        Some(w) => {
            if w.contains(';') {
                return Err("where_clause cannot contain semicolons.".to_string());
            }
            format!(" WHERE {w}")
        }
        None => String::new(),
    };
    let order_by = pk_cols.iter().map(|c| c.trim()).collect::<Vec<_>>().join(", ");

    let sql = match db_type {
        DatabaseType::SqlServer => {
            format!("SELECT TOP {max_rows} * FROM {qualified_table}{where_part} ORDER BY {order_by}")
        }
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle => {
            format!("SELECT * FROM {qualified_table}{where_part} ORDER BY {order_by} FETCH FIRST {max_rows} ROWS ONLY")
        }
        _ => {
            format!("SELECT * FROM {qualified_table}{where_part} ORDER BY {order_by} LIMIT {max_rows}")
        }
    };
    Ok(sql)
}

fn value_to_sql_literal(val: &Value) -> String {
    match val {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => if *b { "TRUE".to_string() } else { "FALSE".to_string() },
        Value::Number(n) => n.to_string(),
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        other => format!("'{}'", other.to_string().replace('\'', "''")),
    }
}

fn pk_key_string(val: &Value) -> String {
    match val {
        Value::Null => "<NULL>".to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn row_to_map(columns: &[String], row: &[Value]) -> Map<String, Value> {
    let mut map = Map::new();
    for (idx, col) in columns.iter().enumerate() {
        map.insert(col.clone(), row.get(idx).cloned().unwrap_or(Value::Null));
    }
    map
}

fn render_upsert_sql(
    table: &str,
    columns: &[String],
    row_map: &Map<String, Value>,
    pk_cols: &[String],
    db_type: DatabaseType,
) -> String {
    let vals: Vec<String> = columns
        .iter()
        .map(|col| row_map.get(col).map(value_to_sql_literal).unwrap_or_else(|| "NULL".to_string()))
        .collect();
    let pk_lower: Vec<String> = pk_cols.iter().map(|c| c.to_ascii_lowercase()).collect();
    let non_pk_cols: Vec<&String> = columns
        .iter()
        .filter(|c| !pk_lower.contains(&c.to_ascii_lowercase()))
        .collect();

    let col_list = columns.join(", ");
    let val_list = vals.join(", ");

    match db_type {
        DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks => {
            if non_pk_cols.is_empty() {
                format!("INSERT IGNORE INTO {table} ({col_list}) VALUES ({val_list});")
            } else {
                let updates: Vec<String> =
                    non_pk_cols.iter().map(|c| format!("{c} = VALUES({c})")).collect();
                format!(
                    "INSERT INTO {table} ({col_list}) VALUES ({val_list}) ON DUPLICATE KEY UPDATE {};",
                    updates.join(", ")
                )
            }
        }
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::SqlServer => {
            let on_clause = pk_cols
                .iter()
                .map(|pk| format!("t.{pk} = s.{pk}"))
                .collect::<Vec<_>>()
                .join(" AND ");
            let select_cols = columns
                .iter()
                .zip(vals.iter())
                .map(|(c, v)| format!("{v} AS {c}"))
                .collect::<Vec<_>>()
                .join(", ");
            let from_dual = if matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle) {
                " FROM DUAL"
            } else {
                ""
            };
            let update_part = if non_pk_cols.is_empty() {
                String::new()
            } else {
                let sets = non_pk_cols
                    .iter()
                    .map(|c| format!("t.{c} = s.{c}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(" WHEN MATCHED THEN UPDATE SET {sets}")
            };
            let insert_vals = columns.iter().map(|c| format!("s.{c}")).collect::<Vec<_>>().join(", ");
            format!(
                "MERGE INTO {table} t USING (SELECT {select_cols}{from_dual}) s ON ({on_clause}){update_part} WHEN NOT MATCHED THEN INSERT ({col_list}) VALUES ({insert_vals});"
            )
        }
        _ => {
            let pk_list = pk_cols.join(", ");
            if non_pk_cols.is_empty() {
                format!("INSERT INTO {table} ({col_list}) VALUES ({val_list}) ON CONFLICT ({pk_list}) DO NOTHING;")
            } else {
                let updates: Vec<String> =
                    non_pk_cols.iter().map(|c| format!("{c} = EXCLUDED.{c}")).collect();
                format!(
                    "INSERT INTO {table} ({col_list}) VALUES ({val_list}) ON CONFLICT ({pk_list}) DO UPDATE SET {};",
                    updates.join(", ")
                )
            }
        }
    }
}

/// Diffs rows fetched from `source` (baseline) and `target` (desired) by composite primary key.
/// Produces `added_rows` (present in target, absent in source), `removed_rows` (present in source,
/// absent in target), `changed_rows` (column-level before/after), and reviewable sync SQL preview.
pub fn compute_data_diff(
    table: &str,
    source_cols: &[String],
    source_rows: &[Vec<Value>],
    target_cols: &[String],
    target_rows: &[Vec<Value>],
    pk_cols: &[String],
    target_db_type: DatabaseType,
) -> Result<DataDiffResult, String> {
    if pk_cols.is_empty() {
        return Err("primary_key_columns cannot be empty.".to_string());
    }

    let find_pk_indices = |cols: &[String], side: &str| -> Result<Vec<usize>, String> {
        let mut indices = Vec::with_capacity(pk_cols.len());
        for pk in pk_cols {
            let idx = cols
                .iter()
                .position(|c| c.eq_ignore_ascii_case(pk))
                .ok_or_else(|| format!("Primary key column `{pk}` not found in {side} result columns."))?;
            indices.push(idx);
        }
        Ok(indices)
    };

    let src_pk_idx = if source_rows.is_empty() && source_cols.is_empty() {
        Vec::new()
    } else {
        find_pk_indices(source_cols, "source")?
    };
    let tgt_pk_idx = if target_rows.is_empty() && target_cols.is_empty() {
        Vec::new()
    } else {
        find_pk_indices(target_cols, "target")?
    };

    let mut source_map: BTreeMap<Vec<String>, (Map<String, Value>, Map<String, Value>)> = BTreeMap::new();
    for row in source_rows {
        let key: Vec<String> = src_pk_idx
            .iter()
            .map(|&i| row.get(i).map(pk_key_string).unwrap_or_else(|| "<NULL>".to_string()))
            .collect();
        let mut pk_obj = Map::new();
        for (pk_name, &i) in pk_cols.iter().zip(src_pk_idx.iter()) {
            pk_obj.insert(pk_name.clone(), row.get(i).cloned().unwrap_or(Value::Null));
        }
        source_map.insert(key, (pk_obj, row_to_map(source_cols, row)));
    }

    let mut target_map: BTreeMap<Vec<String>, (Map<String, Value>, Map<String, Value>)> = BTreeMap::new();
    for row in target_rows {
        let key: Vec<String> = tgt_pk_idx
            .iter()
            .map(|&i| row.get(i).map(pk_key_string).unwrap_or_else(|| "<NULL>".to_string()))
            .collect();
        let mut pk_obj = Map::new();
        for (pk_name, &i) in pk_cols.iter().zip(tgt_pk_idx.iter()) {
            pk_obj.insert(pk_name.clone(), row.get(i).cloned().unwrap_or(Value::Null));
        }
        target_map.insert(key, (pk_obj, row_to_map(target_cols, row)));
    }

    let mut added_rows = Vec::new();
    let mut removed_rows = Vec::new();
    let mut changed_rows = Vec::new();
    let mut unchanged_row_count = 0usize;
    let mut sql_lines = Vec::new();

    for (key, (_pk_obj, tgt_row)) in &target_map {
        if !source_map.contains_key(key) {
            added_rows.push(tgt_row.clone());
            sql_lines.push(render_upsert_sql(table, target_cols, tgt_row, pk_cols, target_db_type));
        }
    }

    for (key, (pk_obj, src_row)) in &source_map {
        if !target_map.contains_key(key) {
            removed_rows.push(src_row.clone());
            let where_pk = pk_obj
                .iter()
                .map(|(k, v)| format!("{k} = {}", value_to_sql_literal(v)))
                .collect::<Vec<_>>()
                .join(" AND ");
            sql_lines.push(format!(
                "-- Review: DELETE FROM {table} WHERE {where_pk}; (present in source, absent in target)"
            ));
        }
    }

    // Build case-insensitive lookup for source column names
    for (key, (pk_obj, src_row)) in &source_map {
        let Some((_tgt_pk, tgt_row)) = target_map.get(key) else {
            continue;
        };
        let src_lower: HashMap<String, &Value> = src_row
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v))
            .collect();
        let mut cell_diffs = Vec::new();
        for col in target_cols {
            let tgt_val = tgt_row.get(col).unwrap_or(&Value::Null);
            let src_val = src_lower.get(&col.to_ascii_lowercase()).copied().unwrap_or(&Value::Null);
            if src_val != tgt_val {
                cell_diffs.push(CellDiff {
                    column: col.clone(),
                    source: src_val.clone(),
                    target: tgt_val.clone(),
                });
            }
        }
        if cell_diffs.is_empty() {
            unchanged_row_count += 1;
        } else {
            sql_lines.push(render_upsert_sql(table, target_cols, tgt_row, pk_cols, target_db_type));
            changed_rows.push(RowChange { primary_key: pk_obj.clone(), changes: cell_diffs });
        }
    }

    let is_identical = added_rows.is_empty() && removed_rows.is_empty() && changed_rows.is_empty();
    let sync_preview_sql = if sql_lines.is_empty() {
        "-- Data is identical across compared rows; no sync statements needed.".to_string()
    } else {
        sql_lines.join("\n")
    };

    Ok(DataDiffResult {
        is_identical,
        table: table.to_string(),
        primary_key_columns: pk_cols.to_vec(),
        source_row_count: source_rows.len(),
        target_row_count: target_rows.len(),
        unchanged_row_count,
        added_rows,
        removed_rows,
        changed_rows,
        sync_preview_sql,
    })
}

pub fn format_data_diff_markdown(diff: &DataDiffResult, source_label: &str, target_label: &str) -> String {
    let mut lines = vec![
        format!("# Data Diff on `{}`: `{source_label}` -> `{target_label}`", diff.table),
        String::new(),
        format!(
            "- Primary Key: `{}`\n- Source rows fetched: **{}** | Target rows fetched: **{}**\n- Added rows (in target): **{}**\n- Removed rows (only in source): **{}**\n- Changed rows: **{}**\n- Unchanged rows: **{}**",
            diff.primary_key_columns.join(", "),
            diff.source_row_count,
            diff.target_row_count,
            diff.added_rows.len(),
            diff.removed_rows.len(),
            diff.changed_rows.len(),
            diff.unchanged_row_count
        ),
    ];

    if !diff.changed_rows.is_empty() {
        lines.push(String::new());
        lines.push("## Changed Rows (sample)".to_string());
        for row in diff.changed_rows.iter().take(20) {
            let pk_str = serde_json::to_string(&row.primary_key).unwrap_or_default();
            let diffs = row
                .changes
                .iter()
                .map(|c| format!("`{}`: `{}` -> `{}`", c.column, cell_to_display(&c.source), cell_to_display(&c.target)))
                .collect::<Vec<_>>()
                .join("; ");
            lines.push(format!("- PK `{pk_str}`: {diffs}"));
        }
    }

    lines.push(String::new());
    lines.push("## Reviewable Sync SQL Preview (Never Auto-Executed)".to_string());
    lines.push("```sql".to_string());
    lines.push(diff.sync_preview_sql.clone());
    lines.push("```".to_string());
    lines.join("\n")
}

// ============================================================================
// 4. DDL / DML Rollback Generator & Dry-Run Count (`dbx_ddl_rollback`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RollbackAnalysis {
    pub parsed_ok: bool,
    pub statement_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_object: Option<String>,
    pub risk_level: String,
    pub rollback_sql: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dry_run_count_sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_affected_rows: Option<u64>,
    pub warnings: Vec<String>,
}

fn dialect_for_db_type(db_type: DatabaseType) -> Box<dyn Dialect> {
    match db_type {
        DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks => Box::new(MySqlDialect {}),
        DatabaseType::Postgres | DatabaseType::OpenGauss => Box::new(PostgreSqlDialect {}),
        DatabaseType::Sqlite | DatabaseType::DuckDb => Box::new(SQLiteDialect {}),
        DatabaseType::SqlServer => Box::new(MsSqlDialect {}),
        _ => Box::new(GenericDialect {}),
    }
}

fn format_object_name(name: &ObjectName) -> String {
    name.to_string()
}

fn table_name_from_twj(twj: &TableWithJoins) -> Option<String> {
    match &twj.relation {
        TableFactor::Table { name, .. } => Some(format_object_name(name)),
        _ => None,
    }
}

fn sanitize_backup_suffix(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

/// Parses a proposed DDL (`ALTER TABLE`, `CREATE TABLE`, `CREATE INDEX`) or DML (`UPDATE`, `DELETE`)
/// statement and synthesizes a reviewable rollback script plus an optional read-only `SELECT COUNT(*)`
/// dry-run query for `UPDATE`/`DELETE`.
pub fn analyze_ddl_dml_rollback(sql: &str, db_type: DatabaseType) -> RollbackAnalysis {
    let dialect = dialect_for_db_type(db_type);
    let parsed = Parser::parse_sql(dialect.as_ref(), sql)
        .or_else(|_| Parser::parse_sql(&GenericDialect {}, sql));

    let statements = match parsed {
        Ok(stmts) if !stmts.is_empty() => stmts,
        Ok(_) => {
            return RollbackAnalysis {
                parsed_ok: false,
                statement_kind: "empty".to_string(),
                target_object: None,
                risk_level: "info".to_string(),
                rollback_sql: "-- No SQL statement provided.".to_string(),
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings: vec!["No SQL statement found.".to_string()],
            };
        }
        Err(err) => {
            return RollbackAnalysis {
                parsed_ok: false,
                statement_kind: "unparsed".to_string(),
                target_object: None,
                risk_level: "medium".to_string(),
                rollback_sql: "-- Could not parse SQL statement automatically; craft rollback script manually.".to_string(),
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings: vec![format!("SQL parser error: {err}")],
            };
        }
    };

    let mut warnings = Vec::new();
    if statements.len() > 1 {
        warnings.push(format!(
            "Multiple statements detected ({}); analyzing the first statement only.",
            statements.len()
        ));
    }

    match &statements[0] {
        Statement::AlterTable(alter) => {
            let table = format_object_name(&alter.name);
            let mut rollback_lines = Vec::new();
            let mut risk = "medium";

            for op in &alter.operations {
                match op {
                    AlterTableOperation::AddColumn { column_def, .. } => {
                        rollback_lines.push(format!(
                            "ALTER TABLE {table} DROP COLUMN {};",
                            column_def.name
                        ));
                    }
                    AlterTableOperation::RenameColumn { old_column_name, new_column_name } => {
                        rollback_lines.push(format!(
                            "ALTER TABLE {table} RENAME COLUMN {new_column_name} TO {old_column_name};"
                        ));
                    }
                    AlterTableOperation::RenameTable { table_name } => {
                        rollback_lines.push(format!(
                            "ALTER TABLE {table_name} RENAME TO {table};"
                        ));
                    }
                    AlterTableOperation::DropColumn { column_names, .. } => {
                        risk = "high";
                        let cols = column_names.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(", ");
                        let backup = format!("bak_{}_pre_drop", sanitize_backup_suffix(&table));
                        warnings.push(format!(
                            "DROP COLUMN ({cols}) is destructive and irreversible without a backup snapshot."
                        ));
                        rollback_lines.push(format!(
                            "-- Step 1 (BEFORE running DROP): CREATE TABLE {backup} AS SELECT * FROM {table};"
                        ));
                        rollback_lines.push(format!(
                            "-- Step 2 (Rollback): re-add column(s) ({cols}) and restore values from {backup}."
                        ));
                    }
                    other => {
                        warnings.push(format!(
                            "Operation `{other}` requires verifying original column/constraint definition for exact rollback."
                        ));
                        rollback_lines.push(format!(
                            "-- Manual rollback required for ALTER TABLE {table} {other}"
                        ));
                    }
                }
            }

            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: "ALTER TABLE".to_string(),
                target_object: Some(table),
                risk_level: risk.to_string(),
                rollback_sql: rollback_lines.join("\n"),
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings,
            }
        }
        Statement::CreateIndex(create_idx) => {
            let idx_name = create_idx
                .name
                .as_ref()
                .map(format_object_name)
                .unwrap_or_else(|| "<index_name>".to_string());
            let table = format_object_name(&create_idx.table_name);
            let rollback_sql = match db_type {
                DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks => {
                    format!("DROP INDEX {idx_name} ON {table};")
                }
                _ => format!("DROP INDEX IF EXISTS {idx_name};"),
            };
            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: "CREATE INDEX".to_string(),
                target_object: Some(idx_name),
                risk_level: "low".to_string(),
                rollback_sql,
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings,
            }
        }
        Statement::CreateTable(create_tbl) => {
            let table = format_object_name(&create_tbl.name);
            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: "CREATE TABLE".to_string(),
                target_object: Some(table.clone()),
                risk_level: "low".to_string(),
                rollback_sql: format!("DROP TABLE IF EXISTS {table};"),
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings,
            }
        }
        Statement::Update(update) => {
            let table = table_name_from_twj(&update.table).unwrap_or_else(|| update.table.to_string());
            let backup = format!("bak_{}_pre_update", sanitize_backup_suffix(&table));
            let (where_clause, risk, count_sql) = match &update.selection {
                Some(expr) => {
                    let pred = expr.to_string();
                    (
                        format!(" WHERE {pred}"),
                        "medium",
                        format!("SELECT COUNT(*) AS affected_rows FROM {table} WHERE {pred}"),
                    )
                }
                None => {
                    warnings.push("HIGH RISK: UPDATE has no WHERE clause and will modify EVERY row in the table!".to_string());
                    (
                        String::new(),
                        "high",
                        format!("SELECT COUNT(*) AS affected_rows FROM {table}"),
                    )
                }
            };
            let rollback_sql = format!(
                "-- Step 1 (Run BEFORE executing UPDATE to capture affected rows):\n\
                 CREATE TABLE {backup} AS SELECT * FROM {table}{where_clause};\n\
                 \n\
                 -- Step 2 (Rollback template if UPDATE must be reverted):\n\
                 -- UPDATE {table} t SET <col> = b.<col> FROM {backup} b WHERE t.<pk> = b.<pk>;\n\
                 -- (Or delete affected rows and re-insert: INSERT INTO {table} SELECT * FROM {backup};)"
            );
            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: "UPDATE".to_string(),
                target_object: Some(table),
                risk_level: risk.to_string(),
                rollback_sql,
                dry_run_count_sql: Some(count_sql),
                estimated_affected_rows: None,
                warnings,
            }
        }
        Statement::Delete(delete) => {
            let tables = match &delete.from {
                FromTable::WithFromKeyword(list) | FromTable::WithoutKeyword(list) => list,
            };
            let table = tables
                .first()
                .and_then(table_name_from_twj)
                .unwrap_or_else(|| "<table_name>".to_string());
            let backup = format!("bak_{}_pre_delete", sanitize_backup_suffix(&table));
            let (where_clause, risk, count_sql) = match &delete.selection {
                Some(expr) => {
                    let pred = expr.to_string();
                    (
                        format!(" WHERE {pred}"),
                        "high",
                        format!("SELECT COUNT(*) AS affected_rows FROM {table} WHERE {pred}"),
                    )
                }
                None => {
                    warnings.push("CRITICAL RISK: DELETE has no WHERE clause and will delete EVERY row in the table!".to_string());
                    (
                        String::new(),
                        "high",
                        format!("SELECT COUNT(*) AS affected_rows FROM {table}"),
                    )
                }
            };
            let rollback_sql = format!(
                "-- Step 1 (Run BEFORE executing DELETE to snapshot rows to be removed):\n\
                 CREATE TABLE {backup} AS SELECT * FROM {table}{where_clause};\n\
                 \n\
                 -- Step 2 (Rollback: restore deleted rows from snapshot):\n\
                 INSERT INTO {table} SELECT * FROM {backup};"
            );
            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: "DELETE".to_string(),
                target_object: Some(table),
                risk_level: risk.to_string(),
                rollback_sql,
                dry_run_count_sql: Some(count_sql),
                estimated_affected_rows: None,
                warnings,
            }
        }
        other => {
            warnings.push(format!(
                "Statement type is not directly supported for automatic rollback synthesis; review manually."
            ));
            RollbackAnalysis {
                parsed_ok: true,
                statement_kind: format!("{:?}", std::mem::discriminant(other)),
                target_object: None,
                risk_level: "info".to_string(),
                rollback_sql: "-- Review statement manually to prepare an inverse rollback script.".to_string(),
                dry_run_count_sql: None,
                estimated_affected_rows: None,
                warnings,
            }
        }
    }
}

pub fn format_rollback_markdown(analysis: &RollbackAnalysis, db_type: &str) -> String {
    let mut lines = vec![
        format!("# DDL/DML Rollback Plan ({db_type})"),
        String::new(),
        format!(
            "- Statement kind: **{}**\n- Target object: `{}`\n- Risk level: **{}**",
            analysis.statement_kind,
            analysis.target_object.as_deref().unwrap_or("n/a"),
            analysis.risk_level.to_uppercase()
        ),
    ];
    if let Some(count) = analysis.estimated_affected_rows {
        lines.push(format!("- Estimated affected rows (read-only dry-run): **{count}**"));
    }
    if !analysis.warnings.is_empty() {
        lines.push(String::new());
        lines.push("## Warnings".to_string());
        for w in &analysis.warnings {
            lines.push(format!("- {w}"));
        }
    }
    lines.push(String::new());
    lines.push("## Rollback SQL Script".to_string());
    lines.push("```sql".to_string());
    lines.push(analysis.rollback_sql.clone());
    lines.push("```".to_string());
    lines.join("\n")
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_queries_cover_postgres_mysql_and_oracle() {
        let pg = health_queries_for_db(DatabaseType::Postgres);
        assert_eq!(pg.len(), 4);
        assert!(pg.iter().any(|q| q.sql.contains("pg_stat_activity")));
        assert!(pg.iter().any(|q| q.sql.contains("pg_locks")));
        assert!(pg.iter().any(|q| q.sql.contains("pg_stat_user_tables")));

        let mysql = health_queries_for_db(DatabaseType::Mysql);
        assert_eq!(mysql.len(), 2);
        assert!(mysql.iter().all(|q| q.sql.contains("information_schema.processlist")));

        let oracle = health_queries_for_db(DatabaseType::Oracle);
        assert_eq!(oracle.len(), 2);
        assert!(oracle.iter().any(|q| q.sql.contains("v$session")));
        assert!(oracle.iter().any(|q| q.sql.contains("v$locked_object")));
    }

    #[test]
    fn pii_masking_masks_sensitive_columns_and_preserves_nulls() {
        let columns = vec![
            "id".to_string(),
            "msisdn".to_string(),
            "email".to_string(),
            "password_hash".to_string(),
            "nik".to_string(),
            "custom_note".to_string(),
        ];
        let rows = vec![
            vec![
                json!(1),
                json!("081234567890"),
                json!("maria@klik.digital"),
                json!("supersecret123"),
                json!("3201011234567890"),
                json!("Jl. Sudirman No 99"),
            ],
            vec![
                json!(2),
                Value::Null,
                json!("budi@example.com"),
                json!("tok_abc"),
                Value::Null,
                json!("short"),
            ],
        ];
        let extra = vec!["custom_note".to_string()];
        let masked = mask_sensitive_rows(&columns, &rows, &extra);

        assert_eq!(masked.masked_columns, vec!["msisdn", "email", "password_hash", "nik", "custom_note"]);
        assert_eq!(masked.masked_cell_count, 8);
        assert_eq!(masked.rows[0][0], json!(1));
        assert_eq!(masked.rows[0][1], json!("0812****7890"));
        assert_eq!(masked.rows[0][2], json!("m***@klik.digital"));
        assert_eq!(masked.rows[0][3], json!("[REDACTED]"));
        assert_eq!(masked.rows[0][4], json!("3201****7890"));
        assert_eq!(masked.rows[0][5], json!("***o 99"));
        assert_eq!(masked.rows[1][1], Value::Null);
        assert_eq!(masked.rows[1][2], json!("b***@example.com"));
        assert_eq!(masked.rows[1][5], json!("[MASKED]"));
    }

    #[test]
    fn data_diff_detects_added_removed_changed_rows_and_emits_upsert_sql() {
        let cols = vec!["id".to_string(), "code".to_string(), "status".to_string()];
        let source_rows = vec![
            vec![json!(1), json!("A"), json!("active")],
            vec![json!(2), json!("B"), json!("old")],
            vec![json!(3), json!("C"), json!("active")],
        ];
        let target_rows = vec![
            vec![json!(1), json!("A"), json!("active")],
            vec![json!(2), json!("B"), json!("new")],
            vec![json!(4), json!("D"), json!("pending")],
        ];
        let diff = compute_data_diff(
            "orders",
            &cols,
            &source_rows,
            &cols,
            &target_rows,
            &["id".to_string()],
            DatabaseType::Postgres,
        )
        .expect("diff should succeed");

        assert!(!diff.is_identical);
        assert_eq!(diff.unchanged_row_count, 1);
        assert_eq!(diff.added_rows.len(), 1);
        assert_eq!(diff.removed_rows.len(), 1);
        assert_eq!(diff.changed_rows.len(), 1);
        assert_eq!(diff.changed_rows[0].changes[0].column, "status");
        assert_eq!(diff.changed_rows[0].changes[0].source, json!("old"));
        assert_eq!(diff.changed_rows[0].changes[0].target, json!("new"));
        assert!(diff.sync_preview_sql.contains("ON CONFLICT (id) DO UPDATE SET"));
        assert!(diff.sync_preview_sql.contains("-- Review: DELETE FROM orders WHERE id = 3;"));
    }

    #[test]
    fn data_diff_select_sql_rejects_unsafe_identifiers_and_semicolons() {
        assert!(build_data_diff_select_sql(
            "users; DROP TABLE users",
            None,
            None,
            &["id".to_string()],
            100,
            DatabaseType::Postgres
        )
        .is_err());
        assert!(build_data_diff_select_sql(
            "users",
            None,
            Some("id = 1; DROP TABLE users"),
            &["id".to_string()],
            100,
            DatabaseType::Postgres
        )
        .is_err());
        let ok = build_data_diff_select_sql(
            "users",
            Some("public"),
            Some("active = true"),
            &["id".to_string()],
            200,
            DatabaseType::Postgres,
        )
        .unwrap();
        assert_eq!(ok, "SELECT * FROM public.users WHERE active = true ORDER BY id LIMIT 200");
    }

    #[test]
    fn ddl_rollback_synthesizes_inverse_alter_create_update_and_delete() {
        let add_col = analyze_ddl_dml_rollback(
            "ALTER TABLE users ADD COLUMN phone VARCHAR(32)",
            DatabaseType::Postgres,
        );
        assert!(add_col.parsed_ok);
        assert_eq!(add_col.statement_kind, "ALTER TABLE");
        assert!(add_col.rollback_sql.contains("ALTER TABLE users DROP COLUMN phone;"));

        let create_idx = analyze_ddl_dml_rollback(
            "CREATE INDEX idx_orders_user ON orders (user_id)",
            DatabaseType::Postgres,
        );
        assert_eq!(create_idx.rollback_sql, "DROP INDEX IF EXISTS idx_orders_user;");

        let create_tbl = analyze_ddl_dml_rollback(
            "CREATE TABLE audit_tmp (id INT)",
            DatabaseType::Postgres,
        );
        assert_eq!(create_tbl.rollback_sql, "DROP TABLE IF EXISTS audit_tmp;");

        let update = analyze_ddl_dml_rollback(
            "UPDATE orders SET status = 'cancelled' WHERE created_at < '2025-01-01'",
            DatabaseType::Postgres,
        );
        assert_eq!(update.statement_kind, "UPDATE");
        assert_eq!(
            update.dry_run_count_sql.as_deref(),
            Some("SELECT COUNT(*) AS affected_rows FROM orders WHERE created_at < '2025-01-01'")
        );
        assert!(update.rollback_sql.contains("CREATE TABLE bak_orders_pre_update AS SELECT * FROM orders WHERE"));

        let delete_no_where = analyze_ddl_dml_rollback("DELETE FROM temp_jobs", DatabaseType::Postgres);
        assert_eq!(delete_no_where.risk_level, "high");
        assert!(delete_no_where.warnings.iter().any(|w| w.contains("no WHERE clause")));
        assert_eq!(
            delete_no_where.dry_run_count_sql.as_deref(),
            Some("SELECT COUNT(*) AS affected_rows FROM temp_jobs")
        );
    }
}
