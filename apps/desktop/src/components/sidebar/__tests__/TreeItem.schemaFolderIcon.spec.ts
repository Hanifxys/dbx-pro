// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { parse } from "vue/compiler-sfc";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHost } from "@/lib/sidebar/sidebarTreeRuntime";
import { XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE } from "@/lib/sidebar/xuguPublicSynonyms";
import type { DatabaseType, TreeNode } from "@/types/database";

let databaseType: DatabaseType = "postgres";
let connectionName = "PG";
let defaultDatabase = false;
let defaultSchema = false;

const connectionStore = {
  activeConnectionId: "conn-1",
  connectedIds: new Set(["conn-1"]),
  connectingIds: new Set<string>(),
  connectionErrors: {},
  connectionMultiSelectActive: false,
  connections: [],
  sidebarLayout: { groups: [], order: [] },
  getConfig: vi.fn(() => ({ id: "conn-1", db_type: databaseType, name: connectionName })),
  getSidebarVisibleFilterSummary: () => null,
  isDefaultDatabase: () => defaultDatabase,
  isDefaultSchema: () => defaultSchema,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: () => false,
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarTableSearchQueries: {} as Record<string, string>,
  tableNameFilterForScope: () => null,
  treeNodes: [] as TreeNode[],
  treeSelectionAnchorId: null as string | null,
};

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => connectionStore }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }) }));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      shortcuts: { openDataInNewTab: "" },
      sidebarActivation: "double",
      sidebarAllowHorizontalScroll: false,
      sidebarHiddenTablePrefixes: [],
      sidebarObjectInfoMode: "none",
      sidebarShowGroupConnectionCounts: false,
    },
  }),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const mountedApps: App[] = [];

function runtimeHost(): SidebarTreeRuntimeHost {
  return {
    buildContextMenu: vi.fn(() => []),
    handleRowClick: vi.fn(),
    handleRowDoubleClick: vi.fn(),
    handleRowKeydown: vi.fn(),
    openPrimaryVisibleFilter: vi.fn(),
    openDataInNewTab: vi.fn(),
    requestPaste: vi.fn(() => false),
    toggleNode: vi.fn(),
  };
}

async function mountTreeItem(node: TreeNode, depth = 2) {
  const container = document.createElement("div");
  document.body.append(container);
  const runtime = createSidebarTreeRuntime();
  runtime.bindHost(runtimeHost());
  const app = createApp(defineComponent({ setup: () => () => h(TreeItem, { node, depth }) }));
  mountedApps.push(app);
  app.use(i18n);
  app.provide(sidebarTreeRuntimeKey, runtime);
  app.mount(container);
  await nextTick();
  return container;
}

function nodeIconSvg(container: HTMLElement): SVGSVGElement | null {
  const row = container.querySelector<HTMLElement>("[data-node-id]");
  const iconWrapper = row?.querySelector<HTMLElement>("span.relative.flex.shrink-0");
  return iconWrapper?.querySelector<SVGSVGElement>("svg") ?? null;
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.replaceChildren();
  databaseType = "postgres";
  connectionName = "PG";
  defaultDatabase = false;
  defaultSchema = false;
});

describe("TreeItem schema folder icon state", () => {
  it("renders the muted emerald table icon for ordinary tables", async () => {
    const container = await mountTreeItem({ id: "conn-1:app:public:orders", label: "orders", type: "table", connectionId: "conn-1", database: "app", schema: "public", isExpanded: false, children: [] });
    expect(nodeIconSvg(container)?.classList.contains("lucide-table")).toBe(true);
    expect(nodeIconSvg(container)?.classList.contains("text-emerald-600/80")).toBe(true);
  });

  it.each(["postgres", "opengauss", "gaussdb", "sqlserver", "oracle", "duckdb"] as const)("renders FolderClosed while collapsed and toggles to FolderOpen when expanded for %s schemas", async (dbType) => {
    databaseType = dbType;
    const schemaNode = reactive<TreeNode>({
      id: `conn-1:app:public`,
      label: "public",
      type: "schema",
      connectionId: "conn-1",
      database: "app",
      schema: "public",
      isExpanded: false,
      children: [],
    });

    const container = await mountTreeItem(schemaNode);
    const collapsedIcon = nodeIconSvg(container);
    expect(collapsedIcon?.classList.contains("lucide-folder-closed")).toBe(true);
    expect(collapsedIcon?.classList.contains("lucide-folder-open")).toBe(false);
    expect(collapsedIcon?.classList.contains("text-zinc-500")).toBe(true);

    schemaNode.isExpanded = true;
    await nextTick();
    const expandedIcon = nodeIconSvg(container);
    expect(expandedIcon?.classList.contains("lucide-folder-open")).toBe(true);
    expect(expandedIcon?.classList.contains("lucide-folder-closed")).toBe(false);
    expect(expandedIcon?.classList.contains("text-zinc-500")).toBe(true);

    schemaNode.isExpanded = false;
    await nextTick();
    const recollapsedIcon = nodeIconSvg(container);
    expect(recollapsedIcon?.classList.contains("lucide-folder-closed")).toBe(true);
    expect(recollapsedIcon?.classList.contains("lucide-folder-open")).toBe(false);
  });

  it("toggles linked-server-schema icon between FolderClosed and FolderOpen", async () => {
    databaseType = "sqlserver";
    const linkedSchema = reactive<TreeNode>({
      id: "conn-1:master:linked:dbo",
      label: "dbo",
      type: "linked-server-schema",
      connectionId: "conn-1",
      database: "master",
      schema: "linked:dbo",
      isExpanded: false,
      children: [],
    });

    const container = await mountTreeItem(linkedSchema, 3);
    expect(nodeIconSvg(container)?.classList.contains("lucide-folder-closed")).toBe(true);
    expect(nodeIconSvg(container)?.classList.contains("text-sky-400")).toBe(true);

    linkedSchema.isExpanded = true;
    await nextTick();
    expect(nodeIconSvg(container)?.classList.contains("lucide-folder-open")).toBe(true);
    expect(nodeIconSvg(container)?.classList.contains("text-sky-400")).toBe(true);
  });

  it("keeps dedicated Xugu synthetic schema icons while toggling regular Xugu schemas", async () => {
    databaseType = "xugu";
    const regularSchema = reactive<TreeNode>({
      id: "conn-1:db:SYSTEM",
      label: "SYSTEM",
      type: "schema",
      connectionId: "conn-1",
      database: "db",
      schema: "SYSTEM",
      isExpanded: false,
      children: [],
    });
    const publicSynonym = reactive<TreeNode>({
      id: `conn-1:db:${XUGU_PUBLIC_SYNONYM_SCOPE}`,
      label: "Public Synonyms",
      type: "schema",
      connectionId: "conn-1",
      database: "db",
      schema: XUGU_PUBLIC_SYNONYM_SCOPE,
      isExpanded: false,
      children: [],
    });
    const schedulerJobs = reactive<TreeNode>({
      id: `conn-1:db:${XUGU_SCHEDULER_JOB_SCOPE}`,
      label: "Scheduler Jobs",
      type: "schema",
      connectionId: "conn-1",
      database: "db",
      schema: XUGU_SCHEDULER_JOB_SCOPE,
      isExpanded: false,
      children: [],
    });

    const regularContainer = await mountTreeItem(regularSchema);
    expect(nodeIconSvg(regularContainer)?.classList.contains("lucide-folder-closed")).toBe(true);
    regularSchema.isExpanded = true;
    await nextTick();
    expect(nodeIconSvg(regularContainer)?.classList.contains("lucide-folder-open")).toBe(true);

    const synonymContainer = await mountTreeItem(publicSynonym);
    expect(nodeIconSvg(synonymContainer)?.classList.contains("lucide-link-2")).toBe(true);

    const jobContainer = await mountTreeItem(schedulerJobs);
    expect(nodeIconSvg(jobContainer)?.classList.contains("lucide-calendar-clock")).toBe(true);
  });
});

describe("TreeItem modern naming & hierarchy", () => {
  it("renders subtle vertical indent guides only when depth >= 1", async () => {
    const rootContainer = await mountTreeItem({ id: "conn-1", label: "local-pg", type: "connection", connectionId: "conn-1" }, 0);
    expect(rootContainer.querySelectorAll(".tree-indent-guide")).toHaveLength(0);

    const nestedContainer = await mountTreeItem({ id: "conn-1:app:public:orders", label: "orders", type: "table", connectionId: "conn-1", database: "app", schema: "public" }, 3);
    const guides = [...nestedContainer.querySelectorAll<HTMLElement>(".tree-indent-guide")];
    expect(guides).toHaveLength(3);
    expect(guides.map((el) => el.style.left)).toEqual(["14px", "30px", "46px"]);
  });

  it("renders monochrome engine tag and env indicator dot on connection rows", async () => {
    databaseType = "postgres";
    connectionName = "billing-prod-pg";
    const prodContainer = await mountTreeItem({ id: "conn-1", label: "billing-prod-pg", type: "connection", connectionId: "conn-1" }, 0);
    expect(prodContainer.querySelector<HTMLElement>("[data-connection-engine-tag]")?.dataset.engineTag).toBe("PG");
    const prodDot = prodContainer.querySelector<HTMLElement>("[data-connection-env-dot]");
    expect(prodDot?.classList.contains("bg-rose-400/80")).toBe(true);

    databaseType = "mysql";
    connectionName = "orders-staging";
    const preprodContainer = await mountTreeItem({ id: "conn-1", label: "orders-staging", type: "connection", connectionId: "conn-1" }, 0);
    expect(preprodContainer.querySelector<HTMLElement>("[data-connection-engine-tag]")?.dataset.engineTag).toBe("MY");
    const preprodDot = preprodContainer.querySelector<HTMLElement>("[data-connection-env-dot]");
    expect(preprodDot?.classList.contains("bg-amber-400/80")).toBe(true);

    databaseType = "sqlite";
    connectionName = "local-dev";
    const devContainer = await mountTreeItem({ id: "conn-1", label: "local-dev", type: "connection", connectionId: "conn-1" }, 0);
    expect(devContainer.querySelector<HTMLElement>("[data-connection-engine-tag]")?.dataset.engineTag).toBe("SQLITE");
    expect(devContainer.querySelector("[data-connection-env-dot]")).toBeNull();
  });

  it("renders sleek default micro-tags and dims system schemas without dimming user schemas", async () => {
    defaultDatabase = true;
    const dbContainer = await mountTreeItem({ id: "conn-1:app", label: "app", type: "database", connectionId: "conn-1", database: "app" }, 1);
    expect(dbContainer.querySelector(".tree-database-label")?.classList.contains("text-sidebar-foreground")).toBe(true);
    expect(dbContainer.querySelector("[data-default-badge]")?.textContent?.trim()).toBe(i18n.global.t("editor.defaultDatabase"));

    defaultDatabase = false;
    defaultSchema = true;
    const userSchemaContainer = await mountTreeItem({ id: "conn-1:app:public", label: "public", type: "schema", connectionId: "conn-1", database: "app", schema: "public" }, 2);
    expect(userSchemaContainer.querySelector<HTMLElement>("[data-node-id]")?.classList.contains("opacity-55")).toBe(false);
    expect(userSchemaContainer.querySelector("[data-default-badge]")?.textContent?.trim()).toBe(i18n.global.t("editor.defaultSchema"));

    defaultSchema = false;
    const sysSchemaContainer = await mountTreeItem({ id: "conn-1:app:pg_catalog", label: "pg_catalog", type: "schema", connectionId: "conn-1", database: "app", schema: "pg_catalog" }, 2);
    expect(sysSchemaContainer.querySelector<HTMLElement>("[data-node-id]")?.classList.contains("opacity-55")).toBe(true);
  });

  it("keeps connection tint and search backdrop pseudo-elements behind display: contents wrappers", () => {
    const { descriptor } = parse(readFileSync(resolve(process.cwd(), "apps/desktop/src/components/sidebar/TreeItem.vue"), "utf8"));
    const styleText = descriptor.styles.map((style) => style.content).join("\n");

    const tintRule = styleText.match(/\.tree-item-connection-tint\s*\{([^}]*)\}/)?.[1] ?? "";
    const tintBeforeRule = styleText.match(/\.tree-item-connection-tint::before\s*\{([^}]*)\}/)?.[1] ?? "";
    const searchRule = styleText.match(/\.tree-table-search-control\s*\{([^}]*)\}/)?.[1] ?? "";
    const searchBeforeRule = styleText.match(/\.tree-table-search-control::before\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(tintRule).toMatch(/\bisolation\s*:\s*isolate\b/);
    expect(tintBeforeRule).toMatch(/\bz-index\s*:\s*-1\b/);
    expect(tintBeforeRule).not.toMatch(/\bz-index\s*:\s*0\b/);

    expect(searchRule).toMatch(/\bisolation\s*:\s*isolate\b/);
    expect(searchBeforeRule).toMatch(/\bz-index\s*:\s*-1\b/);
    expect(searchBeforeRule).not.toMatch(/\bz-index\s*:\s*0\b/);
  });
});
