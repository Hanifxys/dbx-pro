<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, BookmarkPlus, Check, Copy, Download, FileCode2, FilePlus2, Plus, Settings2 } from "@lucide/vue";
import { copyToClipboard } from "@/lib/common/clipboard";
import DatabaseIcon from "@/components/icons/DatabaseIcon.vue";
import AppLogo from "@/components/icons/AppLogo.vue";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import TruncatedTextTooltip from "@/components/ui/TruncatedTextTooltip.vue";
import { connectionDriverLabel, connectionIconType, connectionRedactedNameLabel, connectionRedactedOptionSubtitle } from "@/lib/connection/connectionPresentation";
import { displayAppVersion } from "@/lib/app/promotedBuild";
import { resolveConnectionEnvTier } from "@/lib/pro/envFilter";
import { formatDbEngineTag } from "@/lib/pro/sidebarNaming";
import type { WelcomePageMode } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";

export interface WelcomeSavedSqlHistoryItem {
  id: string;
  name: string;
  connectionName: string;
  database?: string;
  folderName?: string;
  openCount?: number;
}

const props = defineProps<{
  connectionStats: { total: number; connected: number; types: number };
  recentConnections: ConnectionConfig[];
  savedSqlHistoryItems: WelcomeSavedSqlHistoryItem[];
  welcomePageMode: WelcomePageMode;
  appVersion: string;
  canNewQuery: boolean;
  /** SQL bodies already stored as snippets, so a saved recipe can render its saved state. */
  savedRecipeBodies?: string[];
}>();

const emit = defineEmits<{
  "open-connection-query": [connectionId: string];
  "open-saved-sql": [fileId: string];
  "new-connection": [];
  "new-query": [];
  "show-history": [];
  "import-config": [source: ImportSource];
  "open-github": [];
  "open-mcp-guide": [];
  "open-website": [];
  "open-settings": [];
  "save-recipe": [recipe: { title: string; prefix: string; body: string }];
}>();

type ImportSource = "dbx" | "navicat" | "dbeaver" | "datagrip" | "sqlark" | "rdm" | "another-redis";

const { t } = useI18n();

const importSourceItems = computed(() => [
  { value: "dbx", label: t("sidebar.importDbx") },
  { value: "navicat", label: t("sidebar.importNavicat") },
  { value: "dbeaver", label: t("sidebar.importDbeaver") },
  { value: "datagrip", label: t("sidebar.importDatagrip") },
  { value: "sqlark", label: t("sidebar.importSqlark"), tooltip: "SQLark" },
  { value: "rdm", label: t("sidebar.importRdm"), tooltip: "RedisDesktopManager" },
  { value: "another-redis", label: t("sidebar.importAnotherRedis"), tooltip: "Another Redis Desktop Manager" },
]);

function selectImportSource(source: string) {
  emit("import-config", source as ImportSource);
}

function welcomeConnectionSubtitle(connection: ConnectionConfig): string {
  return connectionRedactedOptionSubtitle(connection) || connectionDriverLabel(connection);
}

function connectionEnvTier(connection: ConnectionConfig): "prod" | "preprod" | null {
  const tier = resolveConnectionEnvTier(connection);
  return tier === "dev" ? null : tier;
}

const SQL_PRO_RECIPES = [
  {
    id: "pg-largest-tables",
    title: "Largest Tables & Size",
    tag: "PG",
    prefix: "pgsize",
    sql: `SELECT schemaname, tablename,\n       pg_size_pretty(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))) AS total_size\nFROM pg_tables\nWHERE schemaname NOT IN ('pg_catalog', 'information_schema')\nORDER BY pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename)) DESC\nLIMIT 20;`,
  },
  {
    id: "pg-active-locks",
    title: "Active Queries & Locks",
    tag: "PG",
    prefix: "pglocks",
    sql: `SELECT pid, usename, state, now() - query_start AS duration, left(query, 120) AS query\nFROM pg_stat_activity\nWHERE state <> 'idle'\nORDER BY duration DESC;`,
  },
  {
    id: "safe-tx-update",
    title: "Safe Update Template",
    tag: "ALL",
    prefix: "safetx",
    sql: `BEGIN;\n-- Step 1: verify rows first\nSELECT * FROM your_table WHERE id = 123;\n-- Step 2: run change\nUPDATE your_table SET status = 'new_value' WHERE id = 123;\n-- Step 3: inspect, then COMMIT or ROLLBACK\nROLLBACK;`,
  },
  {
    id: "cte-window-dedup",
    title: "Find Duplicates (CTE + Window)",
    tag: "ALL",
    prefix: "dupes",
    sql: `WITH ranked AS (\n  SELECT *, ROW_NUMBER() OVER (PARTITION BY email ORDER BY created_at DESC) AS rn\n  FROM your_table\n)\nSELECT * FROM ranked WHERE rn > 1;`,
  },
] as const;

const savedRecipeBodies = computed(() => new Set(props.savedRecipeBodies ?? []));

function isRecipeSaved(sql: string): boolean {
  return savedRecipeBodies.value.has(sql);
}

const copiedRecipeId = ref<string | null>(null);
let recipeResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (recipeResetTimer) clearTimeout(recipeResetTimer);
});

async function copyRecipe(id: string, sql: string) {
  await copyToClipboard(sql);
  copiedRecipeId.value = id;
  if (recipeResetTimer) clearTimeout(recipeResetTimer);
  recipeResetTimer = setTimeout(() => {
    copiedRecipeId.value = null;
  }, 1600);
}
</script>

<template>
  <div data-welcome-screen class="min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-background">
    <div v-if="welcomePageMode !== 'workspace'" class="mx-auto flex min-h-full w-full min-w-0 max-w-lg flex-col justify-center px-8 py-12 text-center">
      <AppLogo class="mx-auto h-9 w-9 opacity-90" />
      <h1 class="mt-5 text-[18px] font-medium tracking-[-0.02em] text-foreground">{{ t("welcome.introTitle") }}</h1>
      <p class="mx-auto mt-2 max-w-md text-[13px] leading-relaxed text-muted-foreground">{{ t("welcome.introDescription") }}</p>

      <div class="mt-6 flex flex-wrap items-center justify-center gap-2">
        <button type="button" class="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3.5 text-xs font-medium text-background transition-opacity hover:opacity-90" @click="emit('new-connection')">
          <Plus class="h-3.5 w-3.5" />
          <span>{{ t("welcome.introNewConnection") }}</span>
        </button>
        <LightDropdown
          model-value=""
          :items="importSourceItems"
          :aria-label="t('welcome.introImport')"
          :trigger-title="t('welcome.introImport')"
          :trigger-icon="Download"
          :trigger-label="t('sidebar.import')"
          trigger-class="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/70 bg-transparent px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/50"
          trigger-icon-class="h-3.5 w-3.5 text-muted-foreground"
          item-icon-class="h-4 w-4"
          content-class="w-56"
          :show-trigger-label="true"
          :show-chevron="true"
          :highlight-selected="false"
          check-position="none"
          align="start"
          @update:model-value="selectImportSource"
        />
      </div>

      <div class="mt-8 flex flex-wrap items-center justify-center gap-3 text-[11px] text-muted-foreground/65">
        <button type="button" class="inline-flex items-center gap-1 transition-colors hover:text-foreground" @click="emit('open-settings')">
          <Settings2 class="h-3 w-3" />
          <span>Settings</span>
        </button>
        <span aria-hidden="true">·</span>
        <button type="button" class="transition-colors hover:text-foreground" @click="emit('show-history')">
          {{ t("history.title") }}
        </button>
        <template v-if="appVersion">
          <span aria-hidden="true">·</span>
          <span class="tabular-nums">DBX v{{ displayAppVersion(appVersion) }}</span>
        </template>
      </div>
    </div>

    <div v-else class="mx-auto flex min-h-full w-full min-w-0 max-w-3xl flex-col justify-center px-8 py-10">
      <!-- Workstation Header -->
      <header class="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-border/55">
        <div class="flex min-w-0 items-center gap-3">
          <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-[7px] border border-border/80 bg-[var(--dbx-chrome)]">
            <AppLogo class="h-5 w-5 opacity-95" />
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <h1 class="text-[15px] font-semibold tracking-[-0.02em] text-foreground leading-none">DBX</h1>
              <span v-if="appVersion" class="rounded-[4px] border border-border/70 bg-muted/40 px-1.5 py-[2px] font-mono text-[9.5px] font-medium leading-none tabular-nums text-muted-foreground">v{{ displayAppVersion(appVersion) }}</span>
            </div>
            <p class="mt-1 truncate text-[11.5px] leading-none text-muted-foreground/80 tabular-nums">
              {{ connectionStats.total }} connections · {{ connectionStats.connected }} active<template v-if="connectionStats.types > 0"> · {{ connectionStats.types }} engines</template>
            </p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-[5px] bg-foreground px-2.5 text-[12px] font-medium text-background transition-opacity hover:opacity-90" @click="emit('new-connection')">
            <Plus class="h-3.5 w-3.5" />
            <span>{{ t("toolbar.newConnection") }}</span>
          </button>
          <button v-if="canNewQuery" type="button" class="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-border/80 bg-[var(--dbx-chrome)] px-2.5 text-[12px] font-medium text-foreground/90 transition-colors hover:bg-accent/70 hover:text-foreground" @click="emit('new-query')">
            <FilePlus2 class="h-3.5 w-3.5 text-muted-foreground" />
            <span>{{ t("toolbar.newQuery") }}</span>
          </button>
          <LightDropdown
            model-value=""
            :items="importSourceItems"
            :aria-label="t('sidebar.import')"
            :trigger-title="t('sidebar.import')"
            :trigger-icon="Download"
            :trigger-label="t('sidebar.import')"
            trigger-class="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-transparent px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:border-border/60 hover:bg-accent/50 hover:text-foreground"
            trigger-icon-class="h-3.5 w-3.5"
            item-icon-class="h-4 w-4"
            content-class="w-56"
            :show-trigger-label="true"
            :show-chevron="true"
            :highlight-selected="false"
            check-position="none"
            align="end"
            @update:model-value="selectImportSource"
          />
        </div>
      </header>

      <!-- Connections Inset Table -->
      <section class="mt-7">
        <div class="mb-2 flex items-center justify-between gap-4">
          <h2 class="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            {{ t("welcome.connections") }}
          </h2>
          <span class="text-[11px] tabular-nums text-muted-foreground/65">{{ recentConnections.length }} recent</span>
        </div>
        <div class="overflow-hidden rounded-[6px] border border-border/70 bg-[var(--dbx-chrome)]/40 divide-y divide-border/50">
          <button v-for="connection in recentConnections" :key="connection.id" type="button" class="group flex w-full min-w-0 items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent/45" @click="emit('open-connection-query', connection.id)">
            <DatabaseIcon :db-type="connectionIconType(connection)" class="h-4 w-4 shrink-0 opacity-85 transition-opacity group-hover:opacity-100" />
            <span v-if="connectionEnvTier(connection)" class="h-1.5 w-1.5 shrink-0 rounded-full" :class="connectionEnvTier(connection) === 'prod' ? 'bg-rose-400/90' : 'bg-amber-400/90'" :title="connectionEnvTier(connection) === 'prod' ? 'Production' : 'Pre-production'" />
            <TruncatedTextTooltip :text="connectionRedactedNameLabel(connection)" class="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-[-0.01em] text-foreground" />
            <span class="flex shrink-0 items-center gap-2.5">
              <TruncatedTextTooltip :text="welcomeConnectionSubtitle(connection)" class="max-w-[260px] truncate font-mono text-[11px] text-muted-foreground/75 tabular-nums" tooltip-class="max-w-[min(42rem,calc(100vw-2rem))] whitespace-pre-wrap break-all px-3 py-2 text-left leading-5" />
              <span v-if="formatDbEngineTag(connection.db_type)" class="rounded-[4px] border border-border/60 bg-muted/35 dark:bg-white/[0.03] px-1.5 py-[1px] font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] leading-[14px] text-muted-foreground/85">
                {{ formatDbEngineTag(connection.db_type) }}
              </span>
              <span class="inline-flex w-[64px] justify-end items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                <span>Open</span>
                <ArrowRight class="h-3 w-3" />
              </span>
            </span>
          </button>
          <div v-if="recentConnections.length === 0" class="flex items-center justify-between gap-3 px-3.5 py-4 text-xs text-muted-foreground/70">
            <span>{{ t("sidebar.noConnections") }}</span>
            <button type="button" class="text-[11.5px] font-medium text-foreground/85 hover:text-foreground transition-colors" @click="emit('new-connection')">Add connection →</button>
          </div>
        </div>
      </section>

      <!-- Recent SQL Section -->
      <section class="mt-7">
        <div class="mb-2 flex items-center justify-between gap-4">
          <h2 class="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            {{ t("welcome.sqlHistory") }}
          </h2>
          <button type="button" class="text-[11px] text-muted-foreground/75 transition-colors hover:text-foreground" @click="emit('show-history')">View all history</button>
        </div>

        <div class="overflow-hidden rounded-[6px] border border-border/70 bg-[var(--dbx-chrome)]/40 divide-y divide-border/50">
          <button v-for="item in savedSqlHistoryItems" :key="item.id" type="button" class="group flex w-full min-w-0 items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-accent/45" @click="emit('open-saved-sql', item.id)">
            <span class="flex min-w-0 items-center gap-2.5">
              <FileCode2 class="h-3.5 w-3.5 shrink-0 text-muted-foreground/75" />
              <span class="truncate text-[12.5px] font-medium tracking-[-0.01em] text-foreground">{{ item.name }}</span>
            </span>
            <span class="flex shrink-0 items-center gap-2 text-[11.5px] text-muted-foreground/75">
              <span class="max-w-[240px] truncate">
                {{ item.connectionName }}<template v-if="item.database"> · {{ item.database }}</template
                ><template v-if="item.folderName"> · {{ item.folderName }}</template>
              </span>
              <span v-if="item.openCount" class="tabular-nums text-[10.5px] text-muted-foreground/60">{{ item.openCount }}×</span>
              <ArrowRight class="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
            </span>
          </button>
          <div v-if="savedSqlHistoryItems.length === 0" class="flex items-center justify-between gap-3 px-3.5 py-4 text-xs text-muted-foreground/70">
            <span class="inline-flex items-center gap-2">
              <FileCode2 class="h-3.5 w-3.5 text-muted-foreground/50" />
              <span>{{ t("welcome.sqlHistoryEmpty") }}</span>
            </span>
            <span v-if="canNewQuery" class="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-muted-foreground/65">
              <span>Press</span>
              <kbd class="rounded-[4px] border border-border/80 bg-muted/50 px-1.5 py-[1px] font-mono text-[9.5px] leading-[14px] text-muted-foreground">Ctrl N</kbd>
              <span>to start a query</span>
            </span>
          </div>
        </div>
      </section>

      <!-- Pro SQL Quick Recipes -->
      <section class="mt-7">
        <div class="mb-2 flex items-center justify-between gap-4">
          <h2 class="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">Pro SQL Quick Recipes</h2>
          <span class="text-[11px] text-muted-foreground/65">Click to copy · Save adds it to your Snippets playbook</span>
        </div>
        <div class="overflow-hidden rounded-[6px] border border-border/70 bg-[var(--dbx-chrome)]/40 divide-y divide-border/50">
          <div v-for="recipe in SQL_PRO_RECIPES" :key="recipe.id" class="group flex w-full min-w-0 items-center justify-between gap-3 px-3 py-2 transition-colors hover:bg-accent/45">
            <button type="button" class="flex min-w-0 flex-1 items-center gap-2.5 text-left" @click="copyRecipe(recipe.id, recipe.sql)">
              <FileCode2 class="h-3.5 w-3.5 shrink-0 text-muted-foreground/75" />
              <span class="truncate text-[12.5px] font-medium tracking-[-0.01em] text-foreground">{{ recipe.title }}</span>
            </button>
            <span class="flex shrink-0 items-center gap-2">
              <span class="rounded-[4px] border border-border/60 bg-muted/35 dark:bg-white/[0.03] px-1.5 py-[1px] font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] leading-[14px] text-muted-foreground/85">
                {{ recipe.tag }}
              </span>
              <span class="inline-flex w-[58px] items-center justify-end gap-1 text-[11px] text-muted-foreground">
                <Check v-if="copiedRecipeId === recipe.id" class="h-3 w-3 text-emerald-400" />
                <Copy v-else class="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
                <span :class="copiedRecipeId === recipe.id ? 'text-emerald-400' : 'opacity-0 transition-opacity group-hover:opacity-100'">
                  {{ copiedRecipeId === recipe.id ? "Copied" : "Copy" }}
                </span>
              </span>
              <button
                type="button"
                class="inline-flex h-6 w-[66px] shrink-0 items-center justify-center gap-1 rounded-[4px] border border-border/70 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:cursor-default disabled:border-transparent disabled:text-muted-foreground/70"
                :disabled="isRecipeSaved(recipe.sql)"
                :title="isRecipeSaved(recipe.sql) ? 'Already in your Snippets' : 'Save to Snippets'"
                @click="emit('save-recipe', { title: recipe.title, prefix: recipe.prefix, body: recipe.sql })"
              >
                <Check v-if="isRecipeSaved(recipe.sql)" class="h-3 w-3 text-emerald-400" />
                <BookmarkPlus v-else class="h-3 w-3" />
                <span>{{ isRecipeSaved(recipe.sql) ? "Saved" : "Save" }}</span>
              </button>
            </span>
          </div>
        </div>
      </section>

      <!-- Minimal Keyboard Hint Footer -->
      <footer class="mt-8 flex flex-wrap items-center justify-between gap-4 border-t border-border/45 pt-4 text-[11px] text-muted-foreground/70">
        <div class="flex flex-wrap items-center gap-4">
          <span class="inline-flex items-center gap-1.5">
            <kbd class="rounded-[4px] border border-border/80 bg-muted/50 px-1.5 py-[2px] font-mono text-[9.5px] leading-none text-muted-foreground">Ctrl K</kbd>
            <span>Command Palette</span>
          </span>
          <span v-if="canNewQuery" class="inline-flex items-center gap-1.5">
            <kbd class="rounded-[4px] border border-border/80 bg-muted/50 px-1.5 py-[2px] font-mono text-[9.5px] leading-none text-muted-foreground">Ctrl N</kbd>
            <span>{{ t("toolbar.newQuery") }}</span>
          </span>
          <span class="inline-flex items-center gap-1.5">
            <kbd class="rounded-[4px] border border-border/80 bg-muted/50 px-1.5 py-[2px] font-mono text-[9.5px] leading-none text-muted-foreground">Ctrl B</kbd>
            <span>Toggle Sidebar</span>
          </span>
        </div>

        <button type="button" class="inline-flex items-center gap-1.5 transition-colors hover:text-foreground" @click="emit('open-settings')">
          <Settings2 class="h-3 w-3" />
          <span>Settings</span>
        </button>
      </footer>
    </div>
  </div>
</template>
