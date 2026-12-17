// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { countConnectionsByEnvTier, ENV_FILTER_OPTIONS, filterSidebarTreeByEnvTier, resolveConnectionEnvTier } from "../envFilter";
import { buildCommandPaletteItems, formatConnectionEndpoint, scoreCommandPaletteMatch, searchCommandPaletteItems } from "../commandPalette";
import ProSqlGuardrailBar from "@/components/pro/ProSqlGuardrailBar.vue";
import ProCommandPalette from "@/components/pro/ProCommandPalette.vue";
import { useConnectionStore } from "@/stores/connectionStore";

function makeConn(overrides: Partial<ConnectionConfig> & Pick<ConnectionConfig, "id" | "name" | "db_type">): ConnectionConfig {
  return {
    host: "127.0.0.1",
    port: 5432,
    username: "dba",
    ...overrides,
  } as ConnectionConfig;
}

describe("envFilter", () => {
  const configs: Record<string, ConnectionConfig> = {
    "c-prod-pg": makeConn({ id: "c-prod-pg", name: "billing-prod-pg", db_type: "postgres", host: "10.0.1.10", port: 5432 }),
    "c-prod-ora": makeConn({ id: "c-prod-ora", name: "CoreBilling", db_type: "oracle", host: "10.0.1.20", port: 1521 }),
    "c-pre-ora": makeConn({ id: "c-pre-ora", name: "preprod-oracle", db_type: "oracle", host: "10.0.2.20", port: 1521 }),
    "c-stg-mysql": makeConn({ id: "c-stg-mysql", name: "orders-staging", db_type: "mysql", host: "10.0.2.30", port: 3306 }),
    "c-dev-local": makeConn({ id: "c-dev-local", name: "local-dev", db_type: "postgres", host: "localhost", port: 5432 }),
  };

  const tree: TreeNode[] = [
    {
      id: "group-core",
      label: "Core",
      type: "connection-group",
      isExpanded: true,
      children: [
        { id: "c-prod-pg", label: "billing-prod-pg", type: "connection", connectionId: "c-prod-pg" },
        { id: "c-pre-ora", label: "preprod-oracle", type: "connection", connectionId: "c-pre-ora" },
      ],
    },
    {
      id: "group-dev",
      label: "Sandbox",
      type: "connection-group",
      isExpanded: true,
      children: [{ id: "c-dev-local", label: "local-dev", type: "connection", connectionId: "c-dev-local" }],
    },
    { id: "c-prod-ora", label: "CoreBilling", type: "connection", connectionId: "c-prod-ora" },
    { id: "c-stg-mysql", label: "orders-staging", type: "connection", connectionId: "c-stg-mysql" },
  ];

  const getConfig = (id: string) => configs[id];

  it("exposes monochrome filter options in All · Prod · Pre · Dev order", () => {
    expect(ENV_FILTER_OPTIONS.map((o) => o.label)).toEqual(["All", "Prod", "Pre", "Dev"]);
    expect(ENV_FILTER_OPTIONS.map((o) => o.value)).toEqual(["all", "prod", "preprod", "dev"]);
  });

  it("counts connections accurately per tier", () => {
    expect(countConnectionsByEnvTier(Object.values(configs))).toEqual({
      all: 5,
      prod: 2,
      preprod: 2,
      dev: 1,
    });
  });

  it("resolves fallback label when connection config is absent", () => {
    expect(resolveConnectionEnvTier(undefined, "analytics-prod")).toBe("prod");
    expect(resolveConnectionEnvTier(undefined, "staging-pg")).toBe("preprod");
    expect(resolveConnectionEnvTier(undefined, "scratch")).toBe("dev");
  });

  it("returns original tree reference for 'all' and prunes empty groups for specific tiers", () => {
    expect(filterSidebarTreeByEnvTier(tree, "all", getConfig)).toBe(tree);

    const prodTree = filterSidebarTreeByEnvTier(tree, "prod", getConfig);
    expect(prodTree).toHaveLength(2);
    expect(prodTree[0]?.id).toBe("group-core");
    expect(prodTree[0]?.children?.map((c) => c.id)).toEqual(["c-prod-pg"]);
    expect(prodTree[1]?.id).toBe("c-prod-ora");

    const preTree = filterSidebarTreeByEnvTier(tree, "preprod", getConfig);
    expect(preTree).toHaveLength(2);
    expect(preTree[0]?.id).toBe("group-core");
    expect(preTree[0]?.children?.map((c) => c.id)).toEqual(["c-pre-ora"]);
    expect(preTree[1]?.id).toBe("c-stg-mysql");

    const devTree = filterSidebarTreeByEnvTier(tree, "dev", getConfig);
    expect(devTree).toHaveLength(1);
    expect(devTree[0]?.id).toBe("group-dev");
    expect(devTree[0]?.children?.map((c) => c.id)).toEqual(["c-dev-local"]);
  });
});

describe("commandPalette search & ranking", () => {
  const connections: ConnectionConfig[] = [
    makeConn({ id: "1", name: "billing-prod-pg", db_type: "postgres", host: "10.20.1.5", port: 5432 }),
    makeConn({ id: "2", name: "preprod-core-ora", db_type: "oracle", host: "10.20.2.8", port: 1521 }),
    makeConn({ id: "3", name: "local-dev-sqlite", db_type: "sqlite", host: "", port: 0, database: "/tmp/dev.db" }),
  ];

  it("formats host:port and falls back cleanly for file-based databases", () => {
    expect(formatConnectionEndpoint(connections[0]!)).toBe("10.20.1.5:5432");
    expect(formatConnectionEndpoint(connections[2]!)).toBe("/tmp/dev.db");
  });

  it("builds items with connections and all 6 quick actions", () => {
    const items = buildCommandPaletteItems(connections, { isDark: true });
    expect(items.filter((i) => i.kind === "connection")).toHaveLength(3);
    const actions = items.filter((i) => i.kind === "action");
    expect(actions.map((a) => a.title)).toEqual(["New Query Tab", "Compare Env (Side-by-Side)", "DB Health & Locks", "Audit & Rollback", "Open Settings", "Toggle Dark/Light Theme"]);
    expect(actions.find((a) => a.actionId === "toggle-theme")?.subtitle).toBe("Switch to Light mode");
  });

  it("ranks exact and prefix matches above substring and fuzzy matches", () => {
    const items = buildCommandPaletteItems(connections);
    const exactResults = searchCommandPaletteItems(items, "billing-prod-pg");
    expect(exactResults[0]?.id).toBe("conn:1");

    const prefixScore = scoreCommandPaletteMatch("billing", items[0]!);
    const fuzzyScore = scoreCommandPaletteMatch("bpg", items[0]!);
    expect(prefixScore).toBeGreaterThan(fuzzyScore);
    expect(fuzzyScore).toBeGreaterThan(0);

    const fuzzyResults = searchCommandPaletteItems(items, "bpg");
    expect(fuzzyResults.some((i) => i.id === "conn:1")).toBe(true);
  });

  it("matches by host:port, db_type, and quick action keywords", () => {
    const items = buildCommandPaletteItems(connections);
    expect(searchCommandPaletteItems(items, "10.20.2.8")[0]?.id).toBe("conn:2");
    expect(searchCommandPaletteItems(items, "oracle").some((i) => i.id === "conn:2")).toBe(true);
    expect(searchCommandPaletteItems(items, "locks")[0]?.id).toBe("action:db-health");
    expect(searchCommandPaletteItems(items, "side")[0]?.id).toBe("action:compare-env");
    expect(searchCommandPaletteItems(items, "nonexistent-xyz-999")).toEqual([]);
  });
});

describe("ProSqlGuardrailBar collapsed empty state", () => {
  it("renders zero bar elements when SQL is clean and has no :param placeholders", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(ProSqlGuardrailBar, {
      sql: "SELECT id, name FROM users LIMIT 10;",
      connectionName: "local-dev",
      dbType: "postgres",
    });
    app.mount(host);
    await nextTick();

    expect(host.querySelector("[data-pro-sql-guardrail-bar]")).toBeNull();
    expect(host.querySelector("[data-pro-param-runbook-strip]")).toBeNull();
    expect(host.innerHTML).toBe("<!--v-if-->");

    app.unmount();
    host.remove();
  });

  it("renders warning strip when risky SQL is typed and param strip when :param exists", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(ProSqlGuardrailBar, {
      sql: "DELETE FROM users WHERE id = :user_id;",
      connectionName: "billing-prod-pg",
      dbType: "postgres",
    });
    app.mount(host);
    await nextTick();

    // Has rollback + param strip, no findings -> param strip renders, guardrail findings bar stays hidden
    expect(host.querySelector("[data-pro-param-runbook-strip]")).not.toBeNull();
    expect(host.querySelector("[data-pro-sql-guardrail-bar]")).toBeNull();

    app.unmount();
    host.remove();

    const host2 = document.createElement("div");
    document.body.appendChild(host2);
    const app2 = createApp(ProSqlGuardrailBar, {
      sql: "DELETE FROM users;",
      connectionName: "billing-prod-pg",
      dbType: "postgres",
    });
    app2.mount(host2);
    await nextTick();

    expect(host2.querySelector("[data-pro-sql-guardrail-bar]")).not.toBeNull();
    expect(host2.textContent).toContain("DELETE without WHERE clause");

    app2.unmount();
    host2.remove();
  });
});

describe("ProCommandPalette keyboard interaction", () => {
  it("filters connections/actions and navigates with ArrowDown + Enter", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const connectionStore = useConnectionStore();
    connectionStore.connections = [makeConn({ id: "c1", name: "billing-prod", db_type: "postgres", host: "10.0.0.1", port: 5432 }), makeConn({ id: "c2", name: "orders-dev", db_type: "mysql", host: "127.0.0.1", port: 3306 })];

    const onSelectConnection = vi.fn();
    const onRunAction = vi.fn();
    const onUpdateOpen = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(ProCommandPalette, {
      open: true,
      isDark: true,
      "onUpdate:open": onUpdateOpen,
      onSelectConnection,
      onRunAction,
    });
    app.use(pinia);
    app.mount(host);
    await nextTick();
    await nextTick();

    const input = document.body.querySelector<HTMLInputElement>("[data-command-palette-input]");
    expect(input).not.toBeNull();

    // Move from c1 -> c2 and press Enter
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await nextTick();
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await nextTick();

    expect(onSelectConnection).toHaveBeenCalledWith("c2");
    expect(onUpdateOpen).toHaveBeenCalledWith(false);

    app.unmount();
    host.remove();
  });
});
