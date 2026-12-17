import type { TreeNode } from "@/types/database";
import { detectEnvTier, type EnvTier } from "./sqlGuardrail";

export type EnvFilterTier = "all" | EnvTier;

export interface EnvFilterOption {
  value: EnvFilterTier;
  label: string;
  dotClass?: string;
}

export const ENV_FILTER_OPTIONS: readonly EnvFilterOption[] = [
  { value: "all", label: "All" },
  { value: "prod", label: "Prod", dotClass: "bg-red-500" },
  { value: "preprod", label: "Pre", dotClass: "bg-amber-500" },
  { value: "dev", label: "Dev", dotClass: "bg-muted-foreground/60" },
];

export interface EnvConnectionLike {
  name: string;
  db_type?: string;
}

export function resolveConnectionEnvTier(connection: EnvConnectionLike | undefined, fallbackLabel = ""): EnvTier {
  const name = connection?.name ?? fallbackLabel;
  return detectEnvTier(name, connection?.db_type).tier;
}

export function countConnectionsByEnvTier(connections: readonly EnvConnectionLike[]): Record<EnvFilterTier, number> {
  const counts: Record<EnvFilterTier, number> = {
    all: connections.length,
    prod: 0,
    preprod: 0,
    dev: 0,
  };
  for (const conn of connections) {
    const tier = detectEnvTier(conn.name, conn.db_type).tier;
    counts[tier] += 1;
  }
  return counts;
}

/**
 * Filters a sidebar tree to connections matching the selected environment tier,
 * pruning empty connection groups while preserving each matching connection's subtree.
 */
export function filterSidebarTreeByEnvTier(
  nodes: readonly TreeNode[],
  filter: EnvFilterTier,
  getConfig: (connectionId: string) => EnvConnectionLike | undefined,
): TreeNode[] {
  if (filter === "all") return nodes as TreeNode[];

  let changed = false;
  const filtered: TreeNode[] = [];

  for (const node of nodes) {
    if (node.type === "connection") {
      const config = node.connectionId ? getConfig(node.connectionId) : undefined;
      const tier = resolveConnectionEnvTier(config, node.label);
      if (tier === filter) {
        filtered.push(node);
      } else {
        changed = true;
      }
      continue;
    }

    if (node.type !== "connection-group") {
      filtered.push(node);
      continue;
    }

    const children = filterSidebarTreeByEnvTier(node.children ?? [], filter, getConfig);
    if (children.length === 0) {
      changed = true;
      continue;
    }
    if (children !== node.children) {
      changed = true;
      filtered.push({ ...node, children });
    } else {
      filtered.push(node);
    }
  }

  return changed ? filtered : (nodes as TreeNode[]);
}
