<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, Download, FileCode2, FilePlus2, Plus, Settings2 } from "@lucide/vue";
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

defineProps<{
  connectionStats: { total: number; connected: number; types: number };
  recentConnections: ConnectionConfig[];
  savedSqlHistoryItems: WelcomeSavedSqlHistoryItem[];
  welcomePageMode: WelcomePageMode;
  appVersion: string;
  canNewQuery: boolean;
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

    <div v-else class="mx-auto flex min-h-full w-full min-w-0 max-w-3xl flex-col justify-center px-8 py-12">
      <!-- Minimal Workspace Header -->
      <header class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex min-w-0 items-center gap-2.5">
          <AppLogo class="h-6 w-6 shrink-0 opacity-90" />
          <div class="flex min-w-0 items-baseline gap-2.5">
            <h1 class="text-[15px] font-medium tracking-[-0.02em] text-foreground">DBX</h1>
            <span class="truncate text-xs text-muted-foreground/70 tabular-nums"> {{ connectionStats.total }} connections · {{ connectionStats.connected }} active </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90" @click="emit('new-connection')">
            <Plus class="h-3.5 w-3.5" />
            <span>{{ t("toolbar.newConnection") }}</span>
          </button>
          <button v-if="canNewQuery" type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground" @click="emit('new-query')">
            <FilePlus2 class="h-3.5 w-3.5" />
            <span>{{ t("toolbar.newQuery") }}</span>
          </button>
          <LightDropdown
            model-value=""
            :items="importSourceItems"
            :aria-label="t('sidebar.import')"
            :trigger-title="t('sidebar.import')"
            :trigger-icon="Download"
            :trigger-label="t('sidebar.import')"
            trigger-class="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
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

      <!-- Connections Inset List -->
      <section class="mt-9">
        <h2 class="mb-2 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/70">
          {{ t("welcome.connections") }}
        </h2>
        <div class="divide-y divide-border/40 border-y border-border/50">
          <button v-for="connection in recentConnections" :key="connection.id" type="button" class="group flex w-full min-w-0 items-center gap-3 px-2.5 py-2.5 text-left transition-colors hover:bg-muted/35" @click="emit('open-connection-query', connection.id)">
            <DatabaseIcon :db-type="connectionIconType(connection)" class="h-4 w-4 shrink-0 opacity-85 transition-opacity group-hover:opacity-100" />
            <span v-if="connectionEnvTier(connection)" class="h-1.5 w-1.5 shrink-0 rounded-full" :class="connectionEnvTier(connection) === 'prod' ? 'bg-rose-400/85' : 'bg-amber-400/85'" />
            <TruncatedTextTooltip :text="connectionRedactedNameLabel(connection)" class="min-w-0 flex-1 truncate text-[13px] font-medium tracking-[-0.01em] text-foreground" />
            <span class="flex shrink-0 items-center gap-2.5">
              <TruncatedTextTooltip :text="welcomeConnectionSubtitle(connection)" class="max-w-[260px] truncate font-mono text-[11px] text-muted-foreground/65 tabular-nums" tooltip-class="max-w-[min(42rem,calc(100vw-2rem))] whitespace-pre-wrap break-all px-3 py-2 text-left leading-5" />
              <span v-if="formatDbEngineTag(connection.db_type)" class="rounded-[4px] bg-muted/50 dark:bg-white/[0.045] px-1.5 py-[1px] font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] leading-[15px] text-muted-foreground/75">
                {{ formatDbEngineTag(connection.db_type) }}
              </span>
              <span class="inline-flex items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                <span>Open SQL</span>
                <ArrowRight class="h-3.5 w-3.5" />
              </span>
            </span>
          </button>
          <div v-if="recentConnections.length === 0" class="px-2.5 py-4 text-xs text-muted-foreground/60">
            {{ t("sidebar.noConnections") }}
          </div>
        </div>
      </section>

      <!-- Recent SQL Section -->
      <section class="mt-8">
        <div class="mb-2 flex items-center justify-between gap-4">
          <h2 class="text-[11px] font-medium tracking-[0.02em] text-muted-foreground/70">
            {{ t("welcome.sqlHistory") }}
          </h2>
          <button type="button" class="text-[11px] text-muted-foreground/70 transition-colors hover:text-foreground" @click="emit('show-history')">View all history</button>
        </div>

        <div class="divide-y divide-border/40 border-y border-border/50">
          <button v-for="item in savedSqlHistoryItems" :key="item.id" type="button" class="group flex w-full min-w-0 items-center justify-between gap-3 px-2.5 py-2 text-left transition-colors hover:bg-muted/35" @click="emit('open-saved-sql', item.id)">
            <span class="flex min-w-0 items-center gap-2.5">
              <FileCode2 class="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
              <span class="truncate text-[13px] font-medium tracking-[-0.01em] text-foreground">{{ item.name }}</span>
            </span>
            <span class="flex shrink-0 items-center gap-2 text-xs text-muted-foreground/70">
              <span class="max-w-[240px] truncate">
                {{ item.connectionName }}<template v-if="item.database"> · {{ item.database }}</template
                ><template v-if="item.folderName"> · {{ item.folderName }}</template>
              </span>
              <span v-if="item.openCount" class="tabular-nums text-[11px] text-muted-foreground/55">{{ item.openCount }}×</span>
              <ArrowRight class="h-3.5 w-3.5 opacity-0 transition-opacity group-hover:opacity-100" />
            </span>
          </button>
          <div v-if="savedSqlHistoryItems.length === 0" class="px-2.5 py-4 text-xs text-muted-foreground/60">
            {{ t("welcome.sqlHistoryEmpty") }}
          </div>
        </div>
      </section>

      <!-- Minimal Keyboard Hint Footer -->
      <footer class="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-border/40 pt-4 text-[11px] text-muted-foreground/60">
        <div class="flex flex-wrap items-center gap-4">
          <span class="inline-flex items-center gap-1.5">
            <kbd class="rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground/80">Ctrl K</kbd>
            <span>Command Palette</span>
          </span>
          <span v-if="canNewQuery" class="inline-flex items-center gap-1.5">
            <kbd class="rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground/80">Ctrl N</kbd>
            <span>{{ t("toolbar.newQuery") }}</span>
          </span>
        </div>

        <div class="flex items-center gap-3">
          <span class="tabular-nums">DBX{{ appVersion ? " v" + displayAppVersion(appVersion) : "" }}</span>
          <span aria-hidden="true">·</span>
          <button type="button" class="inline-flex items-center gap-1 transition-colors hover:text-foreground" @click="emit('open-settings')">
            <Settings2 class="h-3 w-3" />
            <span>Settings</span>
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>
