//! DataGrip-style read-only analytical tools for MCP:
//! - Schema Diff Engine (`compute_schema_diff`)
//! - Mermaid ERD Generator (`render_erd_mermaid`)
//! - SQL Index Advisor (`analyze_query_for_indexes`)

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use dbx_core::db::ColumnInfo;
use dbx_core::models::connection::DatabaseType;
use serde::Serialize;
use sqlparser::ast::{
    BinaryOperator, Expr, GroupByExpr, JoinConstraint, JoinOperator, ObjectName, OrderByKind, Query, Select, SetExpr,
    Statement, TableFactor, TableWithJoins,
};
use sqlparser::dialect::{Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect};
use sqlparser::parser::Parser;

use crate::explain::ExplainPlanSummary;

// ============================================================================
// 1. Schema Diff Engine
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FieldDiff<T> {
    pub source: T,
    pub target: T,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ColumnSummary {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub is_primary_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

impl From<&ColumnInfo> for ColumnSummary {
    fn from(column: &ColumnInfo) -> Self {
        Self {
            name: column.name.clone(),
            data_type: column.data_type.clone(),
            nullable: column.is_nullable,
            is_primary_key: column.is_primary_key,
            default_value: normalize_default(&column.column_default),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ColumnChange {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_type: Option<FieldDiff<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nullable: Option<FieldDiff<bool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_primary_key: Option<FieldDiff<bool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<FieldDiff<Option<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TableSchemaSummary {
    pub table: String,
    pub columns: Vec<ColumnSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TableDiff {
    pub table: String,
    pub added_columns: Vec<ColumnSummary>,
    pub removed_columns: Vec<ColumnSummary>,
    pub changed_columns: Vec<ColumnChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SchemaDiffResult {
    pub is_identical: bool,
    pub added_tables: Vec<TableSchemaSummary>,
    pub removed_tables: Vec<TableSchemaSummary>,
    pub modified_tables: Vec<TableDiff>,
    pub unchanged_table_count: usize,
    pub migration_preview_sql: String,
}

fn normalize_default(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned)
}

fn normalize_type_for_compare(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase()
}

/// Compare `source` (baseline) vs `target` (desired) table schemas using case-insensitive
/// table and column matching. Emits non-destructive migration preview SQL (`ADD COLUMN`
/// statements plus commented notes for drops, table removals, and column modifications).
pub fn compute_schema_diff(
    source: &[(String, Vec<ColumnInfo>)],
    target: &[(String, Vec<ColumnInfo>)],
) -> SchemaDiffResult {
    let mut source_map: BTreeMap<String, (&str, &[ColumnInfo])> = BTreeMap::new();
    for (table, cols) in source {
        source_map.insert(table.to_ascii_lowercase(), (table.as_str(), cols.as_slice()));
    }
    let mut target_map: BTreeMap<String, (&str, &[ColumnInfo])> = BTreeMap::new();
    for (table, cols) in target {
        target_map.insert(table.to_ascii_lowercase(), (table.as_str(), cols.as_slice()));
    }

    let mut added_tables = Vec::new();
    let mut removed_tables = Vec::new();
    let mut modified_tables = Vec::new();
    let mut unchanged_table_count = 0usize;
    let mut sql_lines: Vec<String> = Vec::new();

    for (key, (target_name, target_cols)) in &target_map {
        if !source_map.contains_key(key) {
            let summaries: Vec<ColumnSummary> = target_cols.iter().map(ColumnSummary::from).collect();
            sql_lines.push(format!("-- New table in target: {target_name}"));
            sql_lines.push(render_create_table_preview(target_name, &summaries));
            added_tables.push(TableSchemaSummary { table: (*target_name).to_string(), columns: summaries });
        }
    }

    for (key, (source_name, source_cols)) in &source_map {
        if !target_map.contains_key(key) {
            let summaries: Vec<ColumnSummary> = source_cols.iter().map(ColumnSummary::from).collect();
            sql_lines.push(format!(
                "-- Review: table `{source_name}` exists in source but not in target (DROP TABLE {source_name}; omitted for safety)"
            ));
            removed_tables.push(TableSchemaSummary { table: (*source_name).to_string(), columns: summaries });
        }
    }

    for (key, (source_name, source_cols)) in &source_map {
        let Some((target_name, target_cols)) = target_map.get(key) else {
            continue;
        };
        let mut src_col_map: BTreeMap<String, &ColumnInfo> = BTreeMap::new();
        for col in *source_cols {
            src_col_map.insert(col.name.to_ascii_lowercase(), col);
        }
        let mut tgt_col_map: BTreeMap<String, &ColumnInfo> = BTreeMap::new();
        for col in *target_cols {
            tgt_col_map.insert(col.name.to_ascii_lowercase(), col);
        }

        let mut added_columns = Vec::new();
        let mut removed_columns = Vec::new();
        let mut changed_columns = Vec::new();

        for col in *target_cols {
            let col_key = col.name.to_ascii_lowercase();
            if !src_col_map.contains_key(&col_key) {
                let summary = ColumnSummary::from(col);
                sql_lines.push(render_add_column_sql(target_name, &summary));
                added_columns.push(summary);
            }
        }

        for col in *source_cols {
            let col_key = col.name.to_ascii_lowercase();
            if !tgt_col_map.contains_key(&col_key) {
                let summary = ColumnSummary::from(col);
                sql_lines.push(format!(
                    "-- Review: ALTER TABLE {source_name} DROP COLUMN {}; (present in source, absent in target)",
                    col.name
                ));
                removed_columns.push(summary);
            }
        }

        for src_col in *source_cols {
            let col_key = src_col.name.to_ascii_lowercase();
            let Some(tgt_col) = tgt_col_map.get(&col_key) else {
                continue;
            };
            let data_type = if normalize_type_for_compare(&src_col.data_type)
                != normalize_type_for_compare(&tgt_col.data_type)
            {
                Some(FieldDiff { source: src_col.data_type.clone(), target: tgt_col.data_type.clone() })
            } else {
                None
            };
            let nullable = if src_col.is_nullable != tgt_col.is_nullable {
                Some(FieldDiff { source: src_col.is_nullable, target: tgt_col.is_nullable })
            } else {
                None
            };
            let is_primary_key = if src_col.is_primary_key != tgt_col.is_primary_key {
                Some(FieldDiff { source: src_col.is_primary_key, target: tgt_col.is_primary_key })
            } else {
                None
            };
            let src_default = normalize_default(&src_col.column_default);
            let tgt_default = normalize_default(&tgt_col.column_default);
            let default_value = if src_default != tgt_default {
                Some(FieldDiff { source: src_default, target: tgt_default })
            } else {
                None
            };

            if data_type.is_some() || nullable.is_some() || is_primary_key.is_some() || default_value.is_some() {
                let mut parts = Vec::new();
                if let Some(diff) = &data_type {
                    parts.push(format!("type: {} -> {}", diff.source, diff.target));
                }
                if let Some(diff) = &nullable {
                    parts.push(format!("nullable: {} -> {}", diff.source, diff.target));
                }
                if let Some(diff) = &is_primary_key {
                    parts.push(format!("primary_key: {} -> {}", diff.source, diff.target));
                }
                if let Some(diff) = &default_value {
                    parts.push(format!(
                        "default: {} -> {}",
                        diff.source.as_deref().unwrap_or("NONE"),
                        diff.target.as_deref().unwrap_or("NONE")
                    ));
                }
                sql_lines.push(format!(
                    "-- Review: column {target_name}.{} changed ({})",
                    tgt_col.name,
                    parts.join(", ")
                ));
                changed_columns.push(ColumnChange {
                    name: tgt_col.name.clone(),
                    data_type,
                    nullable,
                    is_primary_key,
                    default_value,
                });
            }
        }

        if added_columns.is_empty() && removed_columns.is_empty() && changed_columns.is_empty() {
            unchanged_table_count += 1;
        } else {
            modified_tables.push(TableDiff {
                table: (*target_name).to_string(),
                added_columns,
                removed_columns,
                changed_columns,
            });
        }
    }

    let is_identical = added_tables.is_empty() && removed_tables.is_empty() && modified_tables.is_empty();
    let migration_preview_sql = if sql_lines.is_empty() {
        "-- Schemas are identical; no migration statements needed.".to_string()
    } else {
        sql_lines.join("\n")
    };

    SchemaDiffResult {
        is_identical,
        added_tables,
        removed_tables,
        modified_tables,
        unchanged_table_count,
        migration_preview_sql,
    }
}

fn render_column_definition(col: &ColumnSummary) -> String {
    let mut def = format!("{} {}", col.name, col.data_type);
    if !col.nullable {
        def.push_str(" NOT NULL");
    }
    if let Some(default) = &col.default_value {
        def.push_str(" DEFAULT ");
        def.push_str(default);
    }
    def
}

fn render_add_column_sql(table: &str, col: &ColumnSummary) -> String {
    format!("ALTER TABLE {table} ADD COLUMN {};", render_column_definition(col))
}

fn render_create_table_preview(table: &str, cols: &[ColumnSummary]) -> String {
    if cols.is_empty() {
        return format!("-- CREATE TABLE {table} (...);");
    }
    let defs: Vec<String> = cols.iter().map(|c| format!("    {}", render_column_definition(c))).collect();
    format!("CREATE TABLE {table} (\n{}\n);", defs.join(",\n"))
}

pub fn format_schema_diff_markdown(diff: &SchemaDiffResult, source_label: &str, target_label: &str) -> String {
    let mut lines = vec![
        format!("# Schema Diff: `{source_label}` -> `{target_label}`"),
        String::new(),
        format!(
            "- Added tables: **{}**\n- Removed tables: **{}**\n- Modified tables: **{}**\n- Unchanged tables: **{}**",
            diff.added_tables.len(),
            diff.removed_tables.len(),
            diff.modified_tables.len(),
            diff.unchanged_table_count
        ),
    ];

    if !diff.added_tables.is_empty() {
        lines.push(String::new());
        lines.push("## Added Tables (in target)".to_string());
        for table in &diff.added_tables {
            lines.push(format!("- `{}` ({} columns)", table.table, table.columns.len()));
        }
    }
    if !diff.removed_tables.is_empty() {
        lines.push(String::new());
        lines.push("## Removed Tables (only in source)".to_string());
        for table in &diff.removed_tables {
            lines.push(format!("- `{}` ({} columns)", table.table, table.columns.len()));
        }
    }
    if !diff.modified_tables.is_empty() {
        lines.push(String::new());
        lines.push("## Modified Tables".to_string());
        for table in &diff.modified_tables {
            lines.push(format!("### `{}`", table.table));
            for col in &table.added_columns {
                lines.push(format!("- `+` `{}` (`{}`)", col.name, col.data_type));
            }
            for col in &table.removed_columns {
                lines.push(format!("- `-` `{}` (`{}`)", col.name, col.data_type));
            }
            for col in &table.changed_columns {
                let mut changes = Vec::new();
                if let Some(d) = &col.data_type {
                    changes.push(format!("type `{}` -> `{}`", d.source, d.target));
                }
                if let Some(d) = &col.nullable {
                    changes.push(format!("nullable `{}` -> `{}`", d.source, d.target));
                }
                if let Some(d) = &col.is_primary_key {
                    changes.push(format!("pk `{}` -> `{}`", d.source, d.target));
                }
                if let Some(d) = &col.default_value {
                    changes.push(format!(
                        "default `{}` -> `{}`",
                        d.source.as_deref().unwrap_or("NONE"),
                        d.target.as_deref().unwrap_or("NONE")
                    ));
                }
                lines.push(format!("- `~` `{}`: {}", col.name, changes.join(", ")));
            }
        }
    }

    lines.push(String::new());
    lines.push("## Migration Preview SQL (Non-Destructive)".to_string());
    lines.push("```sql".to_string());
    lines.push(diff.migration_preview_sql.clone());
    lines.push("```".to_string());
    lines.join("\n")
}

// ============================================================================
// 2. Mermaid ERD Generator
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErdRelationship {
    pub from_table: String,
    pub from_column: String,
    pub to_table: String,
    pub to_column: String,
    pub cardinality: String,
    pub inferred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErdMermaidResult {
    pub mermaid: String,
    pub table_count: usize,
    pub column_count: usize,
    pub relationships: Vec<ErdRelationship>,
}

fn sanitize_mermaid_ident(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    let base = if trimmed.is_empty() { "entity" } else { trimmed };
    if base.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("_{base}")
    } else {
        base.to_string()
    }
}

fn sanitize_mermaid_type(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "unknown".to_string()
    } else if trimmed.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("t_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

fn table_base_name(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or(name)
}

fn table_name_variants(base_lower: &str) -> Vec<String> {
    let mut variants = vec![base_lower.to_string()];
    if let Some(stem) = base_lower.strip_suffix("ies") {
        if !stem.is_empty() {
            variants.push(format!("{stem}y"));
        }
    }
    if let Some(stem) = base_lower.strip_suffix("ses") {
        if !stem.is_empty() {
            variants.push(format!("{stem}s"));
        }
    }
    if let Some(stem) = base_lower.strip_suffix("xes") {
        if !stem.is_empty() {
            variants.push(format!("{stem}x"));
        }
    }
    if let Some(stem) = base_lower.strip_suffix('s') {
        if !stem.is_empty() && !base_lower.ends_with("ss") {
            variants.push(stem.to_string());
        }
    }
    variants
}

/// Generate a valid Mermaid `erDiagram` from `(table_name, Vec<ColumnInfo>)` entries.
/// Primary keys are marked `PK`; foreign keys are heuristically inferred from `*_id`
/// columns matching another table's singular/plural name and marked `inferred: true`.
pub fn render_erd_mermaid(tables: &[(String, Vec<ColumnInfo>)]) -> ErdMermaidResult {
    // Map normalized singular/plural table name variants -> (original table name, pk column name).
    let mut lookup: HashMap<String, (String, String)> = HashMap::new();
    for (table_name, columns) in tables {
        let pk_col = columns
            .iter()
            .find(|col| col.is_primary_key)
            .map(|col| col.name.clone())
            .unwrap_or_else(|| "id".to_string());
        let base_lower = table_base_name(table_name).to_ascii_lowercase();
        for variant in table_name_variants(&base_lower) {
            lookup.entry(variant).or_insert_with(|| (table_name.clone(), pk_col.clone()));
        }
    }

    let mut relationships = Vec::new();
    let mut fk_columns: HashSet<(String, String)> = HashSet::new();
    let mut seen_rel: HashSet<(String, String, String)> = HashSet::new();

    for (table_name, columns) in tables {
        for col in columns {
            let col_lower = col.name.to_ascii_lowercase();
            let Some(stem) = col_lower.strip_suffix("_id") else {
                continue;
            };
            if stem.is_empty() {
                continue;
            }
            let matched = lookup
                .get(stem)
                .or_else(|| lookup.get(&format!("{stem}s")))
                .or_else(|| {
                    stem.strip_suffix('y').and_then(|s| lookup.get(&format!("{s}ies")))
                });
            if let Some((target_table, target_pk)) = matched {
                let dedup_key = (
                    table_name.to_ascii_lowercase(),
                    col_lower.clone(),
                    target_table.to_ascii_lowercase(),
                );
                if seen_rel.insert(dedup_key) {
                    fk_columns.insert((table_name.to_ascii_lowercase(), col_lower));
                    let cardinality = if col.is_nullable { "}o--||" } else { "}|--||" };
                    relationships.push(ErdRelationship {
                        from_table: table_name.clone(),
                        from_column: col.name.clone(),
                        to_table: target_table.clone(),
                        to_column: target_pk.clone(),
                        cardinality: cardinality.to_string(),
                        inferred: true,
                    });
                }
            }
        }
    }

    let mut lines = vec!["erDiagram".to_string()];
    let mut column_count = 0usize;

    for (table_name, columns) in tables {
        let entity_id = sanitize_mermaid_ident(table_name);
        lines.push(format!("    {entity_id} {{"));
        for col in columns {
            column_count += 1;
            let col_type = sanitize_mermaid_type(&col.data_type);
            let col_name = sanitize_mermaid_ident(&col.name);
            let is_fk = fk_columns.contains(&(table_name.to_ascii_lowercase(), col.name.to_ascii_lowercase()));
            let key_tag = match (col.is_primary_key, is_fk, col.is_unique) {
                (true, true, _) => " PK,FK",
                (true, false, _) => " PK",
                (false, true, _) => " FK",
                (false, false, true) => " UK",
                (false, false, false) => "",
            };
            lines.push(format!("        {col_type} {col_name}{key_tag}"));
        }
        lines.push("    }".to_string());
    }

    for rel in &relationships {
        let from_id = sanitize_mermaid_ident(&rel.from_table);
        let to_id = sanitize_mermaid_ident(&rel.to_table);
        let label = rel.from_column.replace('"', "'");
        lines.push(format!("    {from_id} {} {to_id} : \"{label}\"", rel.cardinality));
    }

    ErdMermaidResult {
        mermaid: lines.join("\n"),
        table_count: tables.len(),
        column_count,
        relationships,
    }
}

pub fn format_erd_mermaid_markdown(result: &ErdMermaidResult, label: &str, truncated: bool) -> String {
    let mut lines = vec![
        format!("# Mermaid ERD: `{label}`"),
        String::new(),
        format!(
            "- Tables: **{}**{}\n- Columns: **{}**\n- Inferred FK relationships: **{}**",
            result.table_count,
            if truncated { " (truncated to max_tables)" } else { "" },
            result.column_count,
            result.relationships.len()
        ),
        String::new(),
        "```mermaid".to_string(),
        result.mermaid.clone(),
        "```".to_string(),
    ];
    if !result.relationships.is_empty() {
        lines.push(String::new());
        lines.push("> Note: Foreign-key relationships above are heuristically inferred from `*_id` column naming (`inferred: true`).".to_string());
    }
    lines.join("\n")
}

// ============================================================================
// 3. SQL Index Advisor
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IndexAdvice {
    pub severity: String,
    pub table: String,
    pub columns: Vec<String>,
    pub clauses: Vec<String>,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_ddl: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IndexAdvisorResult {
    pub parsed_ok: bool,
    pub has_full_scan: bool,
    pub analyzed_tables: Vec<String>,
    pub recommendations: Vec<IndexAdvice>,
    pub notes: Vec<String>,
}

#[derive(Debug, Default)]
struct TableCandidates {
    display_name: String,
    where_eq: Vec<String>,
    join_keys: Vec<String>,
    where_range: Vec<String>,
    group_by: Vec<String>,
    order_by: Vec<String>,
    non_sargable_cols: Vec<String>,
}

impl TableCandidates {
    fn push_unique(list: &mut Vec<String>, col: &str) {
        if !list.iter().any(|existing| existing.eq_ignore_ascii_case(col)) {
            list.push(col.to_string());
        }
    }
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

fn object_name_to_table(name: &ObjectName) -> String {
    name.0
        .last()
        .map(|part| part.to_string().trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']').to_string())
        .unwrap_or_default()
}

fn extract_column_ref(expr: &Expr) -> Option<(Option<String>, String)> {
    match expr {
        Expr::Identifier(ident) => Some((None, ident.value.clone())),
        Expr::CompoundIdentifier(idents) if idents.len() >= 2 => {
            let col = idents.last()?.value.clone();
            let qualifier = idents[idents.len() - 2].value.clone();
            Some((Some(qualifier), col))
        }
        Expr::Nested(inner) => extract_column_ref(inner),
        _ => None,
    }
}

fn collect_function_wrapped_columns(expr: &Expr, out: &mut Vec<(Option<String>, String)>) {
    match expr {
        Expr::Function(func) => {
            if let sqlparser::ast::FunctionArguments::List(arg_list) = &func.args {
                for arg in &arg_list.args {
                    if let sqlparser::ast::FunctionArg::Unnamed(sqlparser::ast::FunctionArgExpr::Expr(inner))
                    | sqlparser::ast::FunctionArg::Named {
                        arg: sqlparser::ast::FunctionArgExpr::Expr(inner),
                        ..
                    } = arg
                    {
                        if let Some(col_ref) = extract_column_ref(inner) {
                            out.push(col_ref);
                        }
                    }
                }
            }
        }
        Expr::Nested(inner) => collect_function_wrapped_columns(inner, out),
        _ => {}
    }
}

fn resolve_table_for_ref(
    qualifier: Option<&str>,
    aliases: &HashMap<String, String>,
    default_table: Option<&str>,
) -> Option<String> {
    if let Some(q) = qualifier {
        if let Some(real) = aliases.get(&q.to_ascii_lowercase()) {
            return Some(real.clone());
        }
        return Some(q.to_string());
    }
    default_table.map(ToOwned::to_owned)
}

fn collect_where_expr(
    expr: &Expr,
    aliases: &HashMap<String, String>,
    default_table: Option<&str>,
    candidates: &mut BTreeMap<String, TableCandidates>,
) {
    match expr {
        Expr::Nested(inner) | Expr::UnaryOp { expr: inner, .. } => {
            collect_where_expr(inner, aliases, default_table, candidates);
        }
        Expr::BinaryOp { left, op, right } => match op {
            BinaryOperator::And | BinaryOperator::Or => {
                collect_where_expr(left, aliases, default_table, candidates);
                collect_where_expr(right, aliases, default_table, candidates);
            }
            BinaryOperator::Eq => {
                let left_col = extract_column_ref(left);
                let right_col = extract_column_ref(right);
                match (left_col, right_col) {
                    (Some((q1, c1)), Some((q2, c2))) => {
                        // Implicit join predicate in WHERE (a.x = b.y)
                        for (q, c) in [(q1, c1), (q2, c2)] {
                            if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                                let entry = candidates
                                    .entry(table.to_ascii_lowercase())
                                    .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                                TableCandidates::push_unique(&mut entry.join_keys, &c);
                            }
                        }
                    }
                    (Some((q, c)), None) | (None, Some((q, c))) => {
                        if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                            let entry = candidates
                                .entry(table.to_ascii_lowercase())
                                .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                            TableCandidates::push_unique(&mut entry.where_eq, &c);
                        }
                    }
                    (None, None) => {
                        let mut wrapped = Vec::new();
                        collect_function_wrapped_columns(left, &mut wrapped);
                        collect_function_wrapped_columns(right, &mut wrapped);
                        for (q, c) in wrapped {
                            if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                                let entry = candidates
                                    .entry(table.to_ascii_lowercase())
                                    .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                                TableCandidates::push_unique(&mut entry.non_sargable_cols, &c);
                            }
                        }
                    }
                }
            }
            BinaryOperator::Gt
            | BinaryOperator::GtEq
            | BinaryOperator::Lt
            | BinaryOperator::LtEq
            | BinaryOperator::NotEq => {
                if let Some((q, c)) = extract_column_ref(left).or_else(|| extract_column_ref(right)) {
                    if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                        let entry = candidates
                            .entry(table.to_ascii_lowercase())
                            .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                        TableCandidates::push_unique(&mut entry.where_range, &c);
                    }
                }
            }
            _ => {}
        },
        Expr::InList { expr: inner, .. } | Expr::IsNull(inner) | Expr::IsNotNull(inner) => {
            if let Some((q, c)) = extract_column_ref(inner) {
                if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                    let entry = candidates
                        .entry(table.to_ascii_lowercase())
                        .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                    TableCandidates::push_unique(&mut entry.where_eq, &c);
                }
            }
        }
        Expr::Between { expr: inner, .. }
        | Expr::Like { expr: inner, .. }
        | Expr::ILike { expr: inner, .. } => {
            if let Some((q, c)) = extract_column_ref(inner) {
                if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                    let entry = candidates
                        .entry(table.to_ascii_lowercase())
                        .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                    TableCandidates::push_unique(&mut entry.where_range, &c);
                }
            }
        }
        _ => {}
    }
}

fn collect_join_on_expr(
    expr: &Expr,
    aliases: &HashMap<String, String>,
    default_table: Option<&str>,
    candidates: &mut BTreeMap<String, TableCandidates>,
) {
    match expr {
        Expr::Nested(inner) => collect_join_on_expr(inner, aliases, default_table, candidates),
        Expr::BinaryOp { left, op, right } => match op {
            BinaryOperator::And | BinaryOperator::Or => {
                collect_join_on_expr(left, aliases, default_table, candidates);
                collect_join_on_expr(right, aliases, default_table, candidates);
            }
            BinaryOperator::Eq
            | BinaryOperator::Gt
            | BinaryOperator::GtEq
            | BinaryOperator::Lt
            | BinaryOperator::LtEq => {
                for side in [left, right] {
                    if let Some((q, c)) = extract_column_ref(side) {
                        if let Some(table) = resolve_table_for_ref(q.as_deref(), aliases, default_table) {
                            let entry = candidates
                                .entry(table.to_ascii_lowercase())
                                .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                            TableCandidates::push_unique(&mut entry.join_keys, &c);
                        }
                    }
                }
            }
            _ => {}
        },
        _ => {}
    }
}

fn register_table_factor(
    factor: &TableFactor,
    aliases: &mut HashMap<String, String>,
    tables_in_scope: &mut Vec<String>,
) {
    if let TableFactor::Table { name, alias, .. } = factor {
        let table_name = object_name_to_table(name);
        if !table_name.is_empty() {
            aliases.insert(table_name.to_ascii_lowercase(), table_name.clone());
            if let Some(alias) = alias {
                aliases.insert(alias.name.value.to_ascii_lowercase(), table_name.clone());
            }
            if !tables_in_scope.iter().any(|t| t.eq_ignore_ascii_case(&table_name)) {
                tables_in_scope.push(table_name);
            }
        }
    }
}

fn inspect_table_with_joins(
    twj: &TableWithJoins,
    aliases: &mut HashMap<String, String>,
    tables_in_scope: &mut Vec<String>,
    candidates: &mut BTreeMap<String, TableCandidates>,
) {
    register_table_factor(&twj.relation, aliases, tables_in_scope);
    for join in &twj.joins {
        register_table_factor(&join.relation, aliases, tables_in_scope);
    }
    let default_table = if tables_in_scope.len() == 1 {
        Some(tables_in_scope[0].as_str())
    } else {
        None
    };
    for join in &twj.joins {
        let constraint = match &join.join_operator {
            JoinOperator::Join(c)
            | JoinOperator::Inner(c)
            | JoinOperator::Left(c)
            | JoinOperator::LeftOuter(c)
            | JoinOperator::Right(c)
            | JoinOperator::RightOuter(c)
            | JoinOperator::FullOuter(c)
            | JoinOperator::Semi(c)
            | JoinOperator::LeftSemi(c)
            | JoinOperator::RightSemi(c)
            | JoinOperator::Anti(c)
            | JoinOperator::LeftAnti(c)
            | JoinOperator::RightAnti(c) => Some(c),
            _ => None,
        };
        if let Some(constraint) = constraint {
            match constraint {
                JoinConstraint::On(expr) => collect_join_on_expr(expr, aliases, default_table, candidates),
                JoinConstraint::Using(cols) => {
                    for col_name in cols {
                        let col = object_name_to_table(col_name);
                        for table in tables_in_scope.iter() {
                            let entry = candidates
                                .entry(table.to_ascii_lowercase())
                                .or_insert_with(|| TableCandidates { display_name: table.clone(), ..Default::default() });
                            TableCandidates::push_unique(&mut entry.join_keys, &col);
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn inspect_select(
    select: &Select,
    outer_aliases: &mut HashMap<String, String>,
    outer_tables: &mut Vec<String>,
    candidates: &mut BTreeMap<String, TableCandidates>,
) {
    for twj in &select.from {
        inspect_table_with_joins(twj, outer_aliases, outer_tables, candidates);
    }
    let default_table = if outer_tables.len() == 1 {
        Some(outer_tables[0].as_str())
    } else {
        None
    };
    if let Some(selection) = &select.selection {
        collect_where_expr(selection, outer_aliases, default_table, candidates);
    }
    if let GroupByExpr::Expressions(exprs, _) = &select.group_by {
        for expr in exprs {
            if let Some((q, c)) = extract_column_ref(expr) {
                if let Some(table) = resolve_table_for_ref(q.as_deref(), outer_aliases, default_table) {
                    let entry = candidates
                        .entry(table.to_ascii_lowercase())
                        .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                    TableCandidates::push_unique(&mut entry.group_by, &c);
                }
            }
        }
    }
}

fn inspect_query(query: &Query, candidates: &mut BTreeMap<String, TableCandidates>) {
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            inspect_query(&cte.query, candidates);
        }
    }
    let mut aliases = HashMap::new();
    let mut tables_in_scope = Vec::new();
    match query.body.as_ref() {
        SetExpr::Select(select) => inspect_select(select, &mut aliases, &mut tables_in_scope, candidates),
        SetExpr::Query(inner) => inspect_query(inner, candidates),
        SetExpr::SetOperation { left, right, .. } => {
            if let SetExpr::Select(select) = left.as_ref() {
                inspect_select(select, &mut aliases, &mut tables_in_scope, candidates);
            }
            if let SetExpr::Select(select) = right.as_ref() {
                let mut right_aliases = HashMap::new();
                let mut right_tables = Vec::new();
                inspect_select(select, &mut right_aliases, &mut right_tables, candidates);
            }
        }
        _ => {}
    }

    let default_table = if tables_in_scope.len() == 1 {
        Some(tables_in_scope[0].as_str())
    } else {
        None
    };
    if let Some(order_by) = &query.order_by {
        if let OrderByKind::Expressions(exprs) = &order_by.kind {
            for ob in exprs {
                if let Some((q, c)) = extract_column_ref(&ob.expr) {
                    if let Some(table) = resolve_table_for_ref(q.as_deref(), &aliases, default_table) {
                        let entry = candidates
                            .entry(table.to_ascii_lowercase())
                            .or_insert_with(|| TableCandidates { display_name: table, ..Default::default() });
                        TableCandidates::push_unique(&mut entry.order_by, &c);
                    }
                }
            }
        }
    }
}

fn is_full_scan_node_for_table(summary: &ExplainPlanSummary, table_lower: &str) -> bool {
    let mut saw_table_node = false;
    for node in &summary.nodes {
        let relation_matches = node
            .relation
            .as_deref()
            .map(table_base_name)
            .is_some_and(|rel| rel.eq_ignore_ascii_case(table_lower));
        if !relation_matches {
            continue;
        }
        saw_table_node = true;
        let op = node.operation.to_ascii_lowercase();
        let access = node.access_type.as_deref().unwrap_or_default().to_ascii_lowercase();
        if node.index.is_none()
            && (op.contains("seq scan")
                || op.contains("table scan")
                || op.contains("full")
                || op == "scan"
                || access == "all")
        {
            return true;
        }
    }
    if !saw_table_node && summary.has_full_scan {
        return summary.tables.is_empty()
            || summary
                .tables
                .iter()
                .any(|t| table_base_name(t).eq_ignore_ascii_case(table_lower));
    }
    false
}

fn table_has_index_in_plan(summary: &ExplainPlanSummary, table_lower: &str) -> bool {
    for node in &summary.nodes {
        let relation_matches = node
            .relation
            .as_deref()
            .map(table_base_name)
            .is_some_and(|rel| rel.eq_ignore_ascii_case(table_lower));
        if relation_matches && node.index.is_some() {
            return true;
        }
    }
    summary.indexes.iter().any(|idx| idx.to_ascii_lowercase().contains(table_lower))
}

fn sanitize_index_ident_part(value: &str) -> String {
    value
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

/// Analyze a read-only SQL query alongside its estimated execution plan summary to
/// produce actionable `CREATE INDEX` recommendations and non-sargable predicate warnings.
pub fn analyze_query_for_indexes(
    sql: &str,
    db_type: DatabaseType,
    summary: &ExplainPlanSummary,
) -> IndexAdvisorResult {
    let dialect = dialect_for_db_type(db_type);
    let parsed = Parser::parse_sql(dialect.as_ref(), sql)
        .or_else(|_| Parser::parse_sql(&GenericDialect {}, sql));

    let statements = match parsed {
        Ok(stmts) if !stmts.is_empty() => stmts,
        Ok(_) => {
            return IndexAdvisorResult {
                parsed_ok: false,
                has_full_scan: summary.has_full_scan,
                analyzed_tables: summary.tables.clone(),
                recommendations: Vec::new(),
                notes: vec!["No SQL statement found to analyze.".to_string()],
            };
        }
        Err(err) => {
            return IndexAdvisorResult {
                parsed_ok: false,
                has_full_scan: summary.has_full_scan,
                analyzed_tables: summary.tables.clone(),
                recommendations: Vec::new(),
                notes: vec![format!(
                    "SQL AST parsing failed ({err}); review the estimated execution plan summary directly."
                )],
            };
        }
    };

    let mut candidates: BTreeMap<String, TableCandidates> = BTreeMap::new();
    for stmt in &statements {
        if let Statement::Query(query) = stmt {
            inspect_query(query, &mut candidates);
        }
    }

    let mut analyzed_tables_set: BTreeSet<String> = summary.tables.iter().cloned().collect();
    for entry in candidates.values() {
        analyzed_tables_set.insert(entry.display_name.clone());
    }

    let mut recommendations = Vec::new();
    let mut notes = Vec::new();

    for (table_lower, entry) in &candidates {
        for col in &entry.non_sargable_cols {
            notes.push(format!(
                "Non-sargable predicate detected on `{}.{}` (column wrapped in a function); a standard B-tree index may not be used unless an expression/functional index is created.",
                entry.display_name, col
            ));
        }

        // Order composite index columns by B-tree selectivity:
        // 1. WHERE equality / IN  2. JOIN ON keys  3. WHERE range / LIKE  4. GROUP BY  5. ORDER BY
        let mut ordered_cols: Vec<String> = Vec::new();
        let mut clauses: Vec<String> = Vec::new();

        if !entry.where_eq.is_empty() {
            clauses.push("WHERE (= / IN)".to_string());
            for c in &entry.where_eq {
                TableCandidates::push_unique(&mut ordered_cols, c);
            }
        }
        if !entry.join_keys.is_empty() {
            clauses.push("JOIN".to_string());
            for c in &entry.join_keys {
                TableCandidates::push_unique(&mut ordered_cols, c);
            }
        }
        if !entry.where_range.is_empty() {
            clauses.push("WHERE (range)".to_string());
            for c in &entry.where_range {
                TableCandidates::push_unique(&mut ordered_cols, c);
            }
        }
        if !entry.group_by.is_empty() {
            clauses.push("GROUP BY".to_string());
            for c in &entry.group_by {
                TableCandidates::push_unique(&mut ordered_cols, c);
            }
        }
        if !entry.order_by.is_empty() {
            clauses.push("ORDER BY".to_string());
            for c in &entry.order_by {
                TableCandidates::push_unique(&mut ordered_cols, c);
            }
        }

        // Keep composite index recommendations focused (max 4 leading columns).
        ordered_cols.truncate(4);
        if ordered_cols.is_empty() {
            continue;
        }

        let full_scan = is_full_scan_node_for_table(summary, table_lower);
        let has_plan_index = table_has_index_in_plan(summary, table_lower);
        let has_filter_or_join =
            !entry.where_eq.is_empty() || !entry.where_range.is_empty() || !entry.join_keys.is_empty();

        let (severity, reason) = if full_scan && has_filter_or_join {
            (
                "high",
                format!(
                    "Estimated plan shows a full scan on `{}` while filtering/joining on ({}).",
                    entry.display_name,
                    ordered_cols.join(", ")
                ),
            )
        } else if full_scan {
            (
                "medium",
                format!(
                    "Estimated plan shows a full scan on `{}` with sorting/grouping on ({}).",
                    entry.display_name,
                    ordered_cols.join(", ")
                ),
            )
        } else if !has_plan_index && has_filter_or_join {
            (
                "medium",
                format!(
                    "No index usage was reported for `{}` in the estimated plan for predicates on ({}).",
                    entry.display_name,
                    ordered_cols.join(", ")
                ),
            )
        } else {
            (
                "info",
                format!(
                    "Query already appears to use an index or avoids a full scan on `{}`; verify composite coverage for ({}).",
                    entry.display_name,
                    ordered_cols.join(", ")
                ),
            )
        };

        let idx_name = format!(
            "idx_{}_{}",
            sanitize_index_ident_part(&entry.display_name),
            ordered_cols.iter().map(|c| sanitize_index_ident_part(c)).collect::<Vec<_>>().join("_")
        );
        let ddl = format!(
            "CREATE INDEX {idx_name} ON {} ({});",
            entry.display_name,
            ordered_cols.join(", ")
        );

        recommendations.push(IndexAdvice {
            severity: severity.to_string(),
            table: entry.display_name.clone(),
            columns: ordered_cols,
            clauses,
            reason,
            suggested_ddl: Some(ddl),
        });
    }

    // Sort high -> medium -> info for deterministic presentation.
    recommendations.sort_by_key(|item| match item.severity.as_str() {
        "high" => 0,
        "medium" => 1,
        _ => 2,
    });

    if recommendations.is_empty() && notes.is_empty() {
        notes.push(if summary.has_full_scan {
            "Full table scan detected, but no filter, join, group, or sort columns were extracted from the SQL.".to_string()
        } else {
            "No missing-index candidates detected for this query.".to_string()
        });
    }

    IndexAdvisorResult {
        parsed_ok: true,
        has_full_scan: summary.has_full_scan,
        analyzed_tables: analyzed_tables_set.into_iter().collect(),
        recommendations,
        notes,
    }
}

pub fn format_index_advisor_markdown(
    advice: &IndexAdvisorResult,
    db_type: &str,
    database: &str,
    schema: Option<&str>,
    summary: &ExplainPlanSummary,
) -> String {
    let mut lines = vec![format!("# SQL Index Advisor ({db_type})")];
    if !database.is_empty() {
        match schema.map(str::trim).filter(|s| !s.is_empty()) {
            Some(schema) => lines.push(format!("Target: `database={database}`, `schema={schema}`")),
            None => lines.push(format!("Target: `database={database}`")),
        }
    }
    lines.push(format!(
        "Plan summary: full_scan=`{}`, tables=[{}], indexes=[{}]",
        if summary.has_full_scan { "yes" } else { "no" },
        summary.tables.join(", "),
        summary.indexes.join(", ")
    ));

    if !advice.recommendations.is_empty() {
        lines.push(String::new());
        lines.push("## Recommendations".to_string());
        for rec in &advice.recommendations {
            lines.push(format!(
                "- **[{}]** `{}` ({}) — {}",
                rec.severity.to_uppercase(),
                rec.table,
                rec.clauses.join(", "),
                rec.reason
            ));
            if let Some(ddl) = &rec.suggested_ddl {
                lines.push(format!("  ```sql\n  {ddl}\n  ```"));
            }
        }
    }

    if !advice.notes.is_empty() {
        lines.push(String::new());
        lines.push("## Notes".to_string());
        for note in &advice.notes {
            lines.push(format!("- {note}"));
        }
    }

    lines.join("\n")
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::explain::ExplainPlanNode;

    fn col(name: &str, data_type: &str, nullable: bool, pk: bool, default: Option<&str>) -> ColumnInfo {
        ColumnInfo {
            name: name.to_string(),
            data_type: data_type.to_string(),
            is_nullable: nullable,
            is_primary_key: pk,
            column_default: default.map(ToOwned::to_owned),
            ..Default::default()
        }
    }

    #[test]
    fn schema_diff_detects_added_removed_and_modified_tables_case_insensitively() {
        let source = vec![
            (
                "Users".to_string(),
                vec![
                    col("id", "bigint", false, true, None),
                    col("email", "varchar(120)", false, false, None),
                    col("legacy_flag", "boolean", true, false, Some("false")),
                ],
            ),
            (
                "obsolete_logs".to_string(),
                vec![col("id", "bigint", false, true, None)],
            ),
            (
                "settings".to_string(),
                vec![col("k", "text", false, true, None)],
            ),
        ];
        let target = vec![
            (
                "users".to_string(),
                vec![
                    col("ID", "BIGINT", false, true, None),
                    col("email", "varchar(255)", true, false, None),
                    col("created_at", "timestamp", false, false, Some("CURRENT_TIMESTAMP")),
                ],
            ),
            (
                "orders".to_string(),
                vec![
                    col("id", "bigint", false, true, None),
                    col("user_id", "bigint", false, false, None),
                ],
            ),
            (
                "SETTINGS".to_string(),
                vec![col("k", "TEXT", false, true, None)],
            ),
        ];

        let diff = compute_schema_diff(&source, &target);
        assert!(!diff.is_identical);
        assert_eq!(diff.unchanged_table_count, 1);
        assert_eq!(diff.added_tables.len(), 1);
        assert_eq!(diff.added_tables[0].table, "orders");
        assert_eq!(diff.removed_tables.len(), 1);
        assert_eq!(diff.removed_tables[0].table, "obsolete_logs");
        assert_eq!(diff.modified_tables.len(), 1);

        let users = &diff.modified_tables[0];
        assert_eq!(users.added_columns.len(), 1);
        assert_eq!(users.added_columns[0].name, "created_at");
        assert_eq!(users.removed_columns.len(), 1);
        assert_eq!(users.removed_columns[0].name, "legacy_flag");
        assert_eq!(users.changed_columns.len(), 1);
        assert_eq!(users.changed_columns[0].name, "email");
        assert!(users.changed_columns[0].data_type.is_some());
        assert!(users.changed_columns[0].nullable.is_some());

        assert!(diff.migration_preview_sql.contains("ALTER TABLE users ADD COLUMN created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP;"));
        assert!(diff.migration_preview_sql.contains("-- Review: ALTER TABLE Users DROP COLUMN legacy_flag;"));
        assert!(diff.migration_preview_sql.contains("-- Review: column users.email changed"));
    }

    #[test]
    fn schema_diff_identical_schemas_produce_no_changes() {
        let cols = vec![col("id", "int", false, true, None)];
        let diff = compute_schema_diff(&[("items".to_string(), cols.clone())], &[("ITEMS".to_string(), cols)]);
        assert!(diff.is_identical);
        assert_eq!(diff.unchanged_table_count, 1);
        assert!(diff.migration_preview_sql.contains("identical"));
    }

    #[test]
    fn erd_mermaid_sanitizes_types_and_infers_fks() {
        let tables = vec![
            (
                "categories".to_string(),
                vec![
                    col("id", "bigint", false, true, None),
                    col("name", "character varying(100)", false, false, None),
                ],
            ),
            (
                "products".to_string(),
                vec![
                    col("id", "bigint", false, true, None),
                    col("category_id", "bigint", false, false, None),
                    col("sku", "varchar(64)", false, false, None),
                ],
            ),
        ];

        let erd = render_erd_mermaid(&tables);
        assert!(erd.mermaid.starts_with("erDiagram\n"));
        assert!(erd.mermaid.contains("bigint id PK"));
        assert!(erd.mermaid.contains("character_varying_100 name"));
        assert!(erd.mermaid.contains("bigint category_id FK"));
        assert!(erd.mermaid.contains("products }|--|| categories : \"category_id\""));
        assert_eq!(erd.relationships.len(), 1);
        assert!(erd.relationships[0].inferred);
        assert_eq!(erd.relationships[0].from_table, "products");
        assert_eq!(erd.relationships[0].to_table, "categories");
    }

    #[test]
    fn index_advisor_recommends_composite_index_on_full_scan_where_and_order_by() {
        let sql = "SELECT id, total FROM orders WHERE customer_id = 42 AND created_at >= '2026-01-01' ORDER BY created_at DESC";
        let summary = ExplainPlanSummary {
            has_full_scan: true,
            tables: vec!["orders".to_string()],
            indexes: vec![],
            nodes: vec![ExplainPlanNode {
                operation: "Seq Scan".to_string(),
                relation: Some("orders".to_string()),
                ..Default::default()
            }],
            ..Default::default()
        };

        let result = analyze_query_for_indexes(sql, DatabaseType::Postgres, &summary);
        assert!(result.parsed_ok);
        assert_eq!(result.recommendations.len(), 1);
        let rec = &result.recommendations[0];
        assert_eq!(rec.severity, "high");
        assert_eq!(rec.table, "orders");
        assert_eq!(rec.columns, vec!["customer_id", "created_at"]);
        assert_eq!(
            rec.suggested_ddl.as_deref(),
            Some("CREATE INDEX idx_orders_customer_id_created_at ON orders (customer_id, created_at);")
        );
    }

    #[test]
    fn index_advisor_handles_join_aliases_and_non_sargable_predicates() {
        let sql = "SELECT o.id FROM orders o JOIN users u ON o.user_id = u.id WHERE LOWER(u.email) = 'a@b.com'";
        let summary = ExplainPlanSummary {
            has_full_scan: true,
            tables: vec!["orders".to_string(), "users".to_string()],
            indexes: vec![],
            nodes: vec![
                ExplainPlanNode {
                    operation: "Seq Scan".to_string(),
                    relation: Some("orders".to_string()),
                    ..Default::default()
                },
                ExplainPlanNode {
                    operation: "Index Scan".to_string(),
                    relation: Some("users".to_string()),
                    index: Some("users_pkey".to_string()),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let result = analyze_query_for_indexes(sql, DatabaseType::Postgres, &summary);
        assert!(result.parsed_ok);
        let orders_rec = result.recommendations.iter().find(|r| r.table == "orders").expect("orders advice");
        assert_eq!(orders_rec.severity, "high");
        assert_eq!(orders_rec.columns, vec!["user_id"]);
        assert!(result.notes.iter().any(|n| n.contains("Non-sargable") && n.contains("users.email")));
    }
}
