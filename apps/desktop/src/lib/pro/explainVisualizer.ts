export type ExplainSeverity = "high" | "medium" | "low";

export interface ExplainBottleneckNode {
  id: string;
  operation: string;
  relation: string | null;
  indexName: string | null;
  cost: number | null;
  selfCost: number | null;
  costPct: number;
  rows: number | null;
  isFullScan: boolean;
  severity: ExplainSeverity;
  filter: string | null;
  suggestedIndexSql: string | null;
}

export interface ExplainBottleneckResult {
  dialect: "postgres" | "mysql" | "oracle" | "unknown";
  totalCost: number | null;
  nodes: ExplainBottleneckNode[];
  bottlenecks: ExplainBottleneckNode[];
  suggestedIndexes: string[];
}

export interface LiveHealthQuerySet {
  dialect: "postgres" | "oracle" | "mysql" | "unsupported";
  supported: boolean;
  sessionsSql: string;
  locksSql: string;
}

interface RawPlanNode {
  id: string;
  operation: string;
  relation: string | null;
  indexName: string | null;
  totalCost: number | null;
  explicitSelfCost?: number | null;
  rows: number | null;
  isFullScan: boolean;
  filter: string | null;
  sortKey?: string | null;
  children: RawPlanNode[];
}

const RESERVED_FILTER_TOKENS = new Set([
  "and",
  "or",
  "not",
  "is",
  "null",
  "true",
  "false",
  "in",
  "like",
  "ilike",
  "between",
  "any",
  "all",
  "some",
  "case",
  "when",
  "then",
  "else",
  "end",
  "cast",
  "text",
  "int",
  "integer",
  "bigint",
  "numeric",
  "varchar",
  "boolean",
  "date",
  "timestamp",
  "timestamptz",
  "lower",
  "upper",
  "trim",
  "coalesce",
]);

function extractCandidateIndexColumns(
  relation: string | null,
  filter: string | null,
  sortKey?: string | null,
): string[] {
  const cols: string[] = [];
  const seen = new Set<string>();

  const pushCol = (raw: string) => {
    const cleaned = raw.trim();
    const parts = cleaned.split(".").map((p) => p.replace(/^[`"\x5b]|[`"\]]$/g, "").trim());
    const col = parts[parts.length - 1] ?? "";
    if (!col || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col)) return;
    const lower = col.toLowerCase();
    if (RESERVED_FILTER_TOKENS.has(lower)) return;
    if (relation && lower === relation.toLowerCase()) return;
    if (!seen.has(lower)) {
      seen.add(lower);
      cols.push(col);
    }
  };

  if (filter) {
    // Strip single-quoted string literals before scanning for column names
    const withoutStrings = filter.replace(/'(?:''|[^'])*'/g, " ");
    // Match qualified/quoted identifiers like `db`.`invoices`.`customer_id`, "STATUS", t.col, or col before comparison operators
    const identPart = `(?:` + "`[^`]+`|" + `"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)`;
    const comparisonRe = new RegExp(
      `(${identPart}(?:\\.${identPart})*)\\s*(?:=|!=|<>|>=|<=|>|<|\\bIN\\b|\\bIS\\b|\\bLIKE\\b|\\bILIKE\\b|\\bBETWEEN\\b)`,
      "gi",
    );
    let match: RegExpExecArray | null;
    while ((match = comparisonRe.exec(withoutStrings)) !== null) {
      pushCol(match[1] ?? "");
    }
  }

  if (cols.length === 0 && sortKey) {
    for (const part of sortKey.split(",")) {
      const token = part.trim().split(/\s+/)[0] ?? "";
      if (token) pushCol(token);
    }
  }

  return cols.slice(0, 3);
}

function buildSuggestedIndexSql(
  relation: string | null,
  isFullScan: boolean,
  filter: string | null,
  sortKey?: string | null,
): string | null {
  if (!isFullScan || !relation) return null;
  const cleanRel = relation.replace(/^[`"\x5b]|[`"\]]$/g, "").trim();
  if (!cleanRel) return null;
  const shortRel = cleanRel.split(".").pop() ?? cleanRel;
  const cols = extractCandidateIndexColumns(shortRel, filter, sortKey);
  if (cols.length === 0) {
    return `CREATE INDEX idx_${shortRel.toLowerCase()}_filter ON ${cleanRel} (<filter_column>);`;
  }
  const suffix = cols.map((c) => c.toLowerCase()).join("_");
  return `CREATE INDEX idx_${shortRel.toLowerCase()}_${suffix} ON ${cleanRel} (${cols.join(", ")});`;
}

function classifySeverity(costPct: number, isFullScan: boolean): ExplainSeverity {
  if ((isFullScan && costPct >= 25) || costPct >= 50) return "high";
  if (isFullScan || costPct >= 20) return "medium";
  return "low";
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(/,/g, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFullScanOperation(op: string): boolean {
  const lower = op.toLowerCase();
  return (
    lower.includes("seq scan") ||
    lower === "all" ||
    lower.includes("(all)") ||
    lower.includes("table scan") ||
    lower.includes("table access full") ||
    lower.includes("full table scan")
  );
}

function flattenAndScoreTree(
  roots: RawPlanNode[],
  dialect: ExplainBottleneckResult["dialect"],
): ExplainBottleneckResult {
  if (roots.length === 0) {
    return {
      dialect,
      totalCost: null,
      nodes: [],
      bottlenecks: [],
      suggestedIndexes: [],
    };
  }

  // Find root/max total cost across tree
  let maxCost = 0;
  let hasAnyCost = false;

  const computeSelfCosts = (node: RawPlanNode): number => {
    let childrenTotal = 0;
    for (const child of node.children) {
      childrenTotal += computeSelfCosts(child);
    }
    if (node.totalCost !== null) {
      hasAnyCost = true;
      if (node.totalCost > maxCost) maxCost = node.totalCost;
    }
    if (node.explicitSelfCost !== undefined && node.explicitSelfCost !== null) {
      return node.totalCost ?? node.explicitSelfCost;
    }
    if (node.totalCost !== null) {
      node.explicitSelfCost = node.children.length > 0 ? Math.max(0, node.totalCost - childrenTotal) : node.totalCost;
      return node.totalCost;
    }
    node.explicitSelfCost = null;
    return childrenTotal;
  };

  for (const root of roots) {
    computeSelfCosts(root);
  }

  // Sum self-costs if totalCost was per-node (e.g., MySQL/Oracle where parent doesn't strictly wrap sum)
  const flatRaw: RawPlanNode[] = [];
  const collect = (node: RawPlanNode) => {
    flatRaw.push(node);
    for (const child of node.children) collect(child);
  };
  for (const root of roots) collect(root);

  const totalSelfSum = flatRaw.reduce((sum, n) => sum + (n.explicitSelfCost ?? 0), 0);
  const denominator =
    dialect === "postgres"
      ? maxCost > 0
        ? maxCost
        : totalSelfSum
      : Math.max(maxCost, totalSelfSum);

  const nodes: ExplainBottleneckNode[] = flatRaw.map((raw) => {
    const self = raw.explicitSelfCost ?? raw.totalCost ?? 0;
    const costPct =
      hasAnyCost && denominator > 0
        ? Math.min(100, Math.max(0, Math.round((self / denominator) * 1000) / 10))
        : 0;
    const severity = classifySeverity(costPct, raw.isFullScan);
    const suggestedIndexSql = buildSuggestedIndexSql(
      raw.relation,
      raw.isFullScan,
      raw.filter,
      raw.sortKey,
    );

    return {
      id: raw.id,
      operation: raw.operation,
      relation: raw.relation,
      indexName: raw.indexName,
      cost: raw.totalCost,
      selfCost: raw.explicitSelfCost ?? null,
      costPct,
      rows: raw.rows,
      isFullScan: raw.isFullScan,
      severity,
      filter: raw.filter,
      suggestedIndexSql,
    };
  });

  const bottlenecks = [...nodes].sort((a, b) => {
    if (b.costPct !== a.costPct) return b.costPct - a.costPct;
    if (a.isFullScan !== b.isFullScan) return a.isFullScan ? -1 : 1;
    return (b.cost ?? 0) - (a.cost ?? 0);
  });

  const suggestedIndexes = [...new Set(bottlenecks.map((n) => n.suggestedIndexSql).filter((s): s is string => !!s))];

  return {
    dialect,
    totalCost: hasAnyCost ? Math.round(maxCost * 100) / 100 : null,
    nodes,
    bottlenecks,
    suggestedIndexes,
  };
}

function parsePostgresJsonNode(plan: Record<string, unknown>, id: string): RawPlanNode {
  const nodeType = asString(plan["Node Type"]) ?? "Plan";
  const operation = nodeType === "ModifyTable" ? (asString(plan.Operation) ?? nodeType) : nodeType;
  const relation = asString(plan["Relation Name"]);
  const indexName = asString(plan["Index Name"]);
  const totalCost = asNumber(plan["Total Cost"]);
  const rows = asNumber(plan["Plan Rows"]);
  const filter = asString(plan.Filter) ?? asString(plan["Index Cond"]) ?? asString(plan["Hash Cond"]);
  const sortKeyRaw = Array.isArray(plan["Sort Key"]) ? plan["Sort Key"].map(String).join(", ") : null;

  const childPlans = Array.isArray(plan.Plans) ? plan.Plans : [];
  const children = childPlans
    .filter(isObject)
    .map((child, idx) => parsePostgresJsonNode(child, `${id}.${idx}`));

  return {
    id,
    operation,
    relation,
    indexName,
    totalCost,
    rows,
    isFullScan: isFullScanOperation(operation),
    filter,
    sortKey: sortKeyRaw,
    children,
  };
}

function parseMysqlJsonNode(node: Record<string, unknown>, id: string, fallbackOp: string): RawPlanNode {
  const table = isObject(node.table) ? node.table : null;
  if (table) {
    const relation = asString(table.table_name);
    const accessType = asString(table.access_type) ?? "table";
    const costInfo = isObject(table.cost_info) ? table.cost_info : null;
    const cost =
      asNumber(costInfo?.query_cost) ??
      asNumber(costInfo?.read_cost) ??
      asNumber(costInfo?.eval_cost);
    const rows = asNumber(table.rows_examined_per_scan) ?? asNumber(table.rows_produced_per_join);
    const filter = asString(table.attached_condition);
    const indexName = asString(table.key);
    const op = accessType.toUpperCase() === "ALL" ? "Full Table Scan (ALL)" : `${accessType} scan`;

    return {
      id,
      operation: op,
      relation,
      indexName,
      totalCost: cost,
      explicitSelfCost: cost,
      rows,
      isFullScan: accessType.toUpperCase() === "ALL",
      filter,
      children: [],
    };
  }

  const costInfo = isObject(node.cost_info) ? node.cost_info : null;
  const cost = asNumber(costInfo?.query_cost);
  const children: RawPlanNode[] = [];

  if (Array.isArray(node.nested_loop)) {
    node.nested_loop.forEach((entry, idx) => {
      if (isObject(entry)) {
        children.push(parseMysqlJsonNode(entry, `${id}.${idx}`, "nested_loop"));
      }
    });
  }

  for (const key of ["ordering_operation", "grouping_operation", "duplicates_removal", "union_result", "materialized_from_subquery"]) {
    const sub = node[key];
    if (isObject(sub)) {
      children.push(parseMysqlJsonNode(sub, `${id}.${children.length}`, key));
    }
  }

  return {
    id,
    operation: fallbackOp,
    relation: null,
    indexName: null,
    totalCost: cost,
    explicitSelfCost: children.length === 0 ? cost : 0,
    rows: null,
    isFullScan: false,
    filter: null,
    children,
  };
}

function parsePostgresTextPlan(rawPlan: string): ExplainBottleneckResult {
  const lines = rawPlan.split(/\r?\n/);
  const roots: RawPlanNode[] = [];
  const stack: Array<{ indent: number; node: RawPlanNode }> = [];
  let seq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Detail lines belonging to the most recent node
    if (/^(?:Filter|Index Cond|Hash Cond|Merge Cond|Join Filter|Sort Key|Recheck Cond):/i.test(trimmed)) {
      const last = stack[stack.length - 1]?.node;
      if (last) {
        if (/^Sort Key:/i.test(trimmed)) {
          last.sortKey = trimmed.replace(/^Sort Key:\s*/i, "").trim();
        } else {
          const expr = trimmed.replace(/^[^:]+:\s*/i, "").trim();
          last.filter = last.filter ? `${last.filter}; ${expr}` : expr;
        }
      }
      continue;
    }

    const costMatch = line.match(/^(\s*)(?:->\s*)?(.+?)\s+\(cost=([\d.]+)\.\.([\d.]+)\s+rows=(\d+)(?:\s+width=\d+)?\)/);
    if (!costMatch) continue;

    const indent = costMatch[1].length + (line.includes("->") ? 2 : 0);
    const header = costMatch[2].trim();
    const totalCost = asNumber(costMatch[4]);
    const rows = asNumber(costMatch[5]);

    let operation = header;
    let relation: string | null = null;
    let indexName: string | null = null;

    const usingOnMatch = header.match(/^(.+?)\s+using\s+([^\s]+)\s+on\s+([^\s]+)(?:\s+.*)?$/i);
    const onMatch = header.match(/^(.+?)\s+on\s+([^\s]+)(?:\s+.*)?$/i);
    if (usingOnMatch) {
      operation = usingOnMatch[1].trim();
      indexName = usingOnMatch[2].trim();
      relation = usingOnMatch[3].trim();
    } else if (onMatch) {
      operation = onMatch[1].trim();
      relation = onMatch[2].trim();
    }

    seq += 1;
    const node: RawPlanNode = {
      id: `pg_${seq}`,
      operation,
      relation,
      indexName,
      totalCost,
      rows,
      isFullScan: isFullScanOperation(operation),
      filter: null,
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }
    stack.push({ indent, node });
  }

  return flattenAndScoreTree(roots, "postgres");
}

function parseMysqlTreeTextPlan(rawPlan: string): ExplainBottleneckResult {
  const lines = rawPlan.split(/\r?\n/);
  const roots: RawPlanNode[] = [];
  const stack: Array<{ indent: number; node: RawPlanNode }> = [];
  let seq = 0;

  for (const line of lines) {
    const match = line.match(/^(\s*)->\s*(.+?)\s+\(cost=([\d.]+)(?:\s+rows=([\d.]+))?\)/i);
    if (!match) continue;
    const indent = match[1].length;
    const desc = match[2].trim();
    const cost = asNumber(match[3]);
    const rows = asNumber(match[4]);

    let operation = desc;
    let relation: string | null = null;
    const onMatch = desc.match(/^(.+?)\s+on\s+([^\s(]+)/i);
    if (onMatch) {
      operation = onMatch[1].trim();
      relation = onMatch[2].trim();
    }

    seq += 1;
    const node: RawPlanNode = {
      id: `my_${seq}`,
      operation,
      relation,
      indexName: null,
      totalCost: cost,
      explicitSelfCost: cost,
      rows,
      isFullScan: isFullScanOperation(operation),
      filter: null,
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }
    stack.push({ indent, node });
  }

  return flattenAndScoreTree(roots, "mysql");
}

function parseOracleTextPlan(rawPlan: string): ExplainBottleneckResult {
  const lines = rawPlan.split(/\r?\n/);
  const predicatesById = new Map<string, string>();

  for (const line of lines) {
    const predMatch = line.match(/^\s*(\d+)\s*-\s*(?:filter|access)\((.+)\)\s*$/i);
    if (predMatch) {
      const id = predMatch[1];
      const existing = predicatesById.get(id);
      predicatesById.set(id, existing ? `${existing}; ${predMatch[2]}` : predMatch[2]);
    }
  }

  const rows: Array<{
    id: string;
    depth: number;
    operation: string;
    relation: string | null;
    rows: number | null;
    cost: number | null;
  }> = [];

  for (const line of lines) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1);
    if (cells.length < 5) continue;
    const idRaw = cells[0].trim().replace(/^\*+/, "").trim();
    if (!/^\d+$/.test(idRaw)) continue;

    const opRaw = cells[1];
    const depth = opRaw.length - opRaw.trimStart().length;
    const operation = opRaw.trim();
    const name = cells[2]?.trim() || null;
    const estRows = asNumber(cells[3]?.trim());
    // Cost cell often looks like `450   (2)`
    const costCell = cells[5] ?? cells[4] ?? "";
    const costMatch = costCell.trim().match(/^(\d+(?:\.\d+)?)/);
    const cost = costMatch ? asNumber(costMatch[1]) : null;

    rows.push({
      id: idRaw,
      depth,
      operation,
      relation: name,
      rows: estRows,
      cost,
    });
  }

  const roots: RawPlanNode[] = [];
  const stack: Array<{ depth: number; node: RawPlanNode }> = [];

  for (const r of rows) {
    const isIndex = r.operation.toUpperCase().includes("INDEX");
    const node: RawPlanNode = {
      id: r.id,
      operation: r.operation,
      relation: isIndex ? null : r.relation,
      indexName: isIndex ? r.relation : null,
      totalCost: r.cost,
      rows: r.rows,
      isFullScan: isFullScanOperation(r.operation),
      filter: predicatesById.get(r.id) ?? null,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1].depth >= r.depth) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }
    stack.push({ depth: r.depth, node });
  }

  // Oracle costs are cumulative at parent, similar to Postgres
  return flattenAndScoreTree(roots, "oracle");
}

export function parseExplainToBottlenecks(rawPlan: string): ExplainBottleneckResult {
  const trimmed = rawPlan.trim();
  if (!trimmed) {
    return {
      dialect: "unknown",
      totalCost: null,
      nodes: [],
      bottlenecks: [],
      suggestedIndexes: [],
    };
  }

  // 1. Try JSON explain formats (PostgreSQL & MySQL)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;

      // PostgreSQL JSON array: [ { "Plan": { ... } } ]
      if (Array.isArray(parsed)) {
        const pgRoots = parsed
          .filter(isObject)
          .map((item, idx) => {
            const plan = isObject(item.Plan) ? item.Plan : item;
            return parsePostgresJsonNode(plan, String(idx));
          });
        if (pgRoots.some((n) => n.operation !== "Plan" || n.totalCost !== null)) {
          return flattenAndScoreTree(pgRoots, "postgres");
        }
      }

      if (isObject(parsed)) {
        if (isObject(parsed.query_block)) {
          const root = parseMysqlJsonNode(parsed.query_block, "0", "query_block");
          return flattenAndScoreTree([root], "mysql");
        }
        if (isObject(parsed.Plan) || "Node Type" in parsed) {
          const plan = isObject(parsed.Plan) ? parsed.Plan : parsed;
          const root = parsePostgresJsonNode(plan, "0");
          return flattenAndScoreTree([root], "postgres");
        }
      }
    } catch {
      // Fall through to text parsers
    }
  }

  // 2. Oracle DBMS_XPLAN / EXPLAIN PLAN table
  if (/\|\s*Id\s*\|\s*Operation\s*\|/i.test(trimmed) || /\bTABLE ACCESS FULL\b/i.test(trimmed)) {
    const oracleResult = parseOracleTextPlan(trimmed);
    if (oracleResult.nodes.length > 0) return oracleResult;
  }

  // 3. MySQL EXPLAIN FORMAT=TREE (`-> Table scan on ... (cost=...)`)
  if (/^\s*->\s*.+\(cost=[\d.]+(?:\s+rows=[\d.]+)?\)/m.test(trimmed) && !/cost=[\d.]+\.\.[\d.]+/.test(trimmed)) {
    const mysqlTree = parseMysqlTreeTextPlan(trimmed);
    if (mysqlTree.nodes.length > 0) return mysqlTree;
  }

  // 4. PostgreSQL text EXPLAIN
  const pgText = parsePostgresTextPlan(trimmed);
  if (pgText.nodes.length > 0) return pgText;

  return {
    dialect: "unknown",
    totalCost: null,
    nodes: [],
    bottlenecks: [],
    suggestedIndexes: [],
  };
}

export function buildLiveHealthQueries(dbType: string): LiveHealthQuerySet {
  const normalized = dbType.trim().toLowerCase();

  if (
    normalized === "postgres" ||
    normalized === "postgresql" ||
    normalized === "opengauss" ||
    normalized === "kingbase" ||
    normalized === "gaussdb" ||
    normalized === "cockroachdb"
  ) {
    return {
      dialect: "postgres",
      supported: true,
      sessionsSql:
        "SELECT pid, usename, datname, state, wait_event_type, wait_event, ROUND(EXTRACT(EPOCH FROM (now() - query_start))::numeric, 2) AS duration_sec, LEFT(query, 240) AS query FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state IS NOT NULL ORDER BY (state = 'active') DESC, duration_sec DESC NULLS LAST LIMIT 50;",
      locksSql:
        "SELECT blocked.pid AS blocked_pid, blocked.usename AS blocked_user, LEFT(blocked.query, 160) AS blocked_query, blocking.pid AS blocking_pid, blocking.usename AS blocking_user, LEFT(blocking.query, 160) AS blocking_query FROM pg_locks blocked_locks JOIN pg_stat_activity blocked ON blocked.pid = blocked_locks.pid JOIN pg_locks blocking_locks ON blocking_locks.locktype = blocked_locks.locktype AND blocking_locks.database IS NOT DISTINCT FROM blocked_locks.database AND blocking_locks.relation IS NOT DISTINCT FROM blocked_locks.relation AND blocking_locks.page IS NOT DISTINCT FROM blocked_locks.page AND blocking_locks.tuple IS NOT DISTINCT FROM blocked_locks.tuple AND blocking_locks.virtualxid IS NOT DISTINCT FROM blocked_locks.virtualxid AND blocking_locks.transactionid IS NOT DISTINCT FROM blocked_locks.transactionid AND blocking_locks.classid IS NOT DISTINCT FROM blocked_locks.classid AND blocking_locks.objid IS NOT DISTINCT FROM blocked_locks.objid AND blocking_locks.objsubid IS NOT DISTINCT FROM blocked_locks.objsubid AND blocking_locks.pid <> blocked_locks.pid JOIN pg_stat_activity blocking ON blocking.pid = blocking_locks.pid WHERE NOT blocked_locks.granted LIMIT 50;",
    };
  }

  if (normalized === "oracle" || normalized === "oceanbase-oracle" || normalized === "dameng") {
    return {
      dialect: "oracle",
      supported: true,
      sessionsSql:
        "SELECT * FROM (SELECT sid, serial#, username, status, sql_id, event, last_call_et AS elapsed_sec, machine, program FROM v$session WHERE type = 'USER' ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, last_call_et DESC) WHERE ROWNUM <= 50",
      locksSql:
        "SELECT * FROM (SELECT s1.sid AS waiting_sid, s1.username AS waiting_user, s1.event AS wait_event, s1.seconds_in_wait, s2.sid AS blocking_sid, s2.username AS blocking_user, s2.status AS blocking_status FROM v$session s1 JOIN v$session s2 ON s1.blocking_session = s2.sid WHERE s1.blocking_session IS NOT NULL ORDER BY s1.seconds_in_wait DESC) WHERE ROWNUM <= 50",
    };
  }

  if (
    normalized === "mysql" ||
    normalized === "mariadb" ||
    normalized === "tidb" ||
    normalized === "doris" ||
    normalized === "starrocks"
  ) {
    return {
      dialect: "mysql",
      supported: true,
      sessionsSql:
        "SELECT id, user, host, db, command, time AS duration_sec, state, LEFT(info, 240) AS query FROM information_schema.processlist ORDER BY time DESC LIMIT 50;",
      locksSql:
        "SELECT r.trx_mysql_thread_id AS waiting_thread, r.trx_state AS waiting_state, LEFT(r.trx_query, 160) AS waiting_query, b.trx_mysql_thread_id AS blocking_thread, LEFT(b.trx_query, 160) AS blocking_query FROM information_schema.innodb_lock_waits w JOIN information_schema.innodb_trx b ON b.trx_id = w.blocking_trx_id JOIN information_schema.innodb_trx r ON r.trx_id = w.requesting_trx_id LIMIT 50;",
    };
  }

  return {
    dialect: "unsupported",
    supported: false,
    sessionsSql: "",
    locksSql: "",
  };
}
