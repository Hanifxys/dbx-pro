import type { ConnectionConfig } from "@/types/database";
import { detectEnvTier, type EnvTierInfo } from "./sqlGuardrail";

export type CommandPaletteActionId = "new-query" | "compare-env" | "db-health" | "audit-rollback" | "open-settings" | "toggle-theme";

export interface CommandPaletteActionItem {
  id: string;
  kind: "action";
  actionId: CommandPaletteActionId;
  title: string;
  subtitle: string;
  shortcut?: string;
  keywords: string[];
}

export interface CommandPaletteConnectionItem {
  id: string;
  kind: "connection";
  connectionId: string;
  title: string;
  subtitle: string;
  dbType: string;
  env: EnvTierInfo;
  keywords: string[];
}

export type CommandPaletteItem = CommandPaletteActionItem | CommandPaletteConnectionItem;

export function formatConnectionEndpoint(connection: Pick<ConnectionConfig, "db_type" | "host" | "port" | "database" | "connection_string">): string {
  const host = connection.host?.trim();
  if (host) {
    return connection.port ? `${host}:${connection.port}` : host;
  }
  const database = connection.database?.trim();
  if (database) return database;
  const connStr = connection.connection_string?.trim();
  if (connStr) return connStr;
  return connection.db_type;
}

export function buildQuickActionItems(options?: { isDark?: boolean }): CommandPaletteActionItem[] {
  return [
    {
      id: "action:new-query",
      kind: "action",
      actionId: "new-query",
      title: "New Query Tab",
      subtitle: "Open a new SQL query tab",
      shortcut: "Ctrl+T",
      keywords: ["query", "sql", "tab", "new", "editor"],
    },
    {
      id: "action:compare-env",
      kind: "action",
      actionId: "compare-env",
      title: "Compare Env (Side-by-Side)",
      subtitle: "Run a read-only SELECT across two environments",
      keywords: ["compare", "env", "diff", "side", "nonprod", "preprod", "prod"],
    },
    {
      id: "action:db-health",
      kind: "action",
      actionId: "db-health",
      title: "DB Health & Locks",
      subtitle: "Inspect live sessions, blocking locks, and EXPLAIN bottlenecks",
      keywords: ["health", "locks", "sessions", "explain", "dba", "bottleneck"],
    },
    {
      id: "action:audit-rollback",
      kind: "action",
      actionId: "audit-rollback",
      title: "Audit & Rollback",
      subtitle: "Capture before-snapshot, dry-run sandbox, and rollback SQL",
      keywords: ["audit", "rollback", "snapshot", "sandbox", "safety", "undo", "change"],
    },
    {
      id: "action:open-settings",
      kind: "action",
      actionId: "open-settings",
      title: "Open Settings",
      subtitle: "Configure editor, connections, shortcuts, and appearance",
      shortcut: "Ctrl+,",
      keywords: ["settings", "preferences", "config", "options"],
    },
    {
      id: "action:toggle-theme",
      kind: "action",
      actionId: "toggle-theme",
      title: "Toggle Dark/Light Theme",
      subtitle: options?.isDark ? "Switch to Light mode" : "Switch to Dark mode",
      keywords: ["theme", "dark", "light", "appearance", "mode"],
    },
  ];
}

export function buildCommandPaletteItems(connections: readonly ConnectionConfig[], options?: { isDark?: boolean }): CommandPaletteItem[] {
  const connectionItems: CommandPaletteConnectionItem[] = connections.map((conn) => {
    const env = detectEnvTier(conn.name, conn.db_type);
    const subtitle = formatConnectionEndpoint(conn);
    return {
      id: `conn:${conn.id}`,
      kind: "connection",
      connectionId: conn.id,
      title: conn.name,
      subtitle,
      dbType: conn.db_type,
      env,
      keywords: [conn.name, conn.db_type, subtitle, env.label, conn.database ?? ""].filter(Boolean),
    };
  });

  return [...connectionItems, ...buildQuickActionItems(options)];
}

function fuzzySubsequenceScore(query: string, target: string): number {
  let qi = 0;
  let consecutive = 0;
  let score = 0;

  for (let ti = 0; ti < target.length && qi < query.length; ti += 1) {
    if (target[ti] === query[qi]) {
      consecutive += 1;
      score += 10 + consecutive * 6 - (ti === 0 ? 0 : 1);
      if (ti === 0 || target[ti - 1] === " " || target[ti - 1] === "-" || target[ti - 1] === "_" || target[ti - 1] === ".") {
        score += 12;
      }
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  return qi === query.length ? Math.max(1, score) : 0;
}

export function scoreCommandPaletteMatch(rawQuery: string, item: CommandPaletteItem): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return item.kind === "connection" ? 2 : 1;

  const title = item.title.toLowerCase();
  const subtitle = item.subtitle.toLowerCase();
  const dbType = item.kind === "connection" ? item.dbType.toLowerCase() : "";
  const envLabel = item.kind === "connection" ? item.env.label.toLowerCase() : "";

  if (title === query) return 1000;
  if (title.startsWith(query)) return 850 - title.length * 0.1;

  const wordBoundaryIdx = title.search(new RegExp(`(?:^|[\\s_./-])${escapeRegExp(query)}`));
  if (wordBoundaryIdx >= 0) return 750 - wordBoundaryIdx;

  const titleSubIdx = title.indexOf(query);
  if (titleSubIdx >= 0) return 650 - titleSubIdx;

  if (dbType.startsWith(query) || envLabel.startsWith(query)) return 520;
  if (subtitle.includes(query)) return 460 - subtitle.indexOf(query);

  for (const kw of item.keywords) {
    const lowerKw = kw.toLowerCase();
    if (lowerKw.includes(query)) return 380;
  }

  const fuzzyTitle = fuzzySubsequenceScore(query, title);
  if (fuzzyTitle > 0) return 200 + fuzzyTitle;

  const combined = `${title} ${subtitle} ${item.keywords.join(" ")}`.toLowerCase();
  const fuzzyCombined = fuzzySubsequenceScore(query, combined);
  if (fuzzyCombined > 0) return 100 + fuzzyCombined;

  return 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function searchCommandPaletteItems(items: readonly CommandPaletteItem[], query: string): CommandPaletteItem[] {
  const trimmed = query.trim();
  if (!trimmed) return [...items];

  const scored: Array<{ item: CommandPaletteItem; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const score = scoreCommandPaletteMatch(trimmed, item);
    if (score > 0) {
      scored.push({ item, score, index: i });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  return scored.map((entry) => entry.item);
}
