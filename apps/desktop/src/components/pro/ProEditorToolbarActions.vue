<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref } from "vue";
import { Activity, Check, Columns2, History, RotateCcw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/common/clipboard";
import { detectEnvTier, generateQuickRollbackSql } from "@/lib/pro/sqlGuardrail";

const ProAuditRollbackDialog = defineAsyncComponent(() => import("./ProAuditRollbackDialog.vue"));
const ProSideBySideDialog = defineAsyncComponent(() => import("./ProSideBySideDialog.vue"));
const ProHealthExplainDrawer = defineAsyncComponent(() => import("./ProHealthExplainDrawer.vue"));

const props = defineProps<{
  sql: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  catalog?: string;
  connectionName?: string;
  dbType?: string;
  compact?: boolean;
}>();

const auditDialogOpen = ref(false);
const sideBySideOpen = ref(false);
const healthDrawerOpen = ref(false);
const copiedRollback = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const envInfo = computed(() => detectEnvTier(props.connectionName ?? "", props.dbType));
const rollbackSql = computed(() => generateQuickRollbackSql(props.sql));

const envDotClass = computed(() => {
  switch (envInfo.value.tier) {
    case "prod":
      return "bg-red-500";
    case "preprod":
      return "bg-amber-500";
    default:
      return "bg-muted-foreground/50";
  }
});

const envTextClass = computed(() => (envInfo.value.tier === "dev" ? "text-muted-foreground" : "text-foreground"));

async function copyRollback() {
  if (!rollbackSql.value) return;
  await copyToClipboard(rollbackSql.value);
  copiedRollback.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copiedRollback.value = false;
  }, 1800);
}
</script>

<template>
  <div data-pro-editor-toolbar-actions class="ml-1 flex shrink-0 items-center gap-0.5 border-l border-border/60 pl-1.5 text-[11px]">
    <span data-pro-env-indicator class="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-[11px] font-medium lowercase" :class="envTextClass" :title="connectionName ? `Environment detected from ${connectionName}` : 'Default environment tier'">
      <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="envDotClass" />
      <span>{{ envInfo.label.toLowerCase() }}</span>
    </span>

    <Button v-if="rollbackSql" variant="ghost" size="xs" class="h-6 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground" :title="rollbackSql" @click="copyRollback">
      <Check v-if="copiedRollback" class="h-3 w-3" />
      <RotateCcw v-else class="h-3 w-3" />
      <span v-if="!compact">{{ copiedRollback ? "Copied" : "Copy Rollback" }}</span>
    </Button>

    <Button variant="ghost" size="xs" class="h-6 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground" title="Multi-Env Side-by-Side Query Runner (Nonprod vs Preprod)" @click="sideBySideOpen = true">
      <Columns2 class="h-3 w-3" />
      <span v-if="!compact">Compare Env</span>
    </Button>

    <Button variant="ghost" size="xs" class="h-6 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground" title="Change Safety &amp; Audit Rollback" @click="auditDialogOpen = true">
      <History class="h-3 w-3" />
      <span v-if="!compact">Audit</span>
    </Button>

    <Button variant="ghost" size="xs" class="h-6 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground" title="Live DBA Health & Visual Explain Bottlenecks" @click="healthDrawerOpen = true">
      <Activity class="h-3 w-3" />
      <span v-if="!compact">DB Health</span>
    </Button>

    <ProAuditRollbackDialog v-if="auditDialogOpen" v-model:open="auditDialogOpen" :sql="sql" :connection-id="connectionId" :database="database" :schema="schema" :catalog="catalog" :connection-name="connectionName" :db-type="dbType" />

    <ProSideBySideDialog v-if="sideBySideOpen" v-model:open="sideBySideOpen" :sql="sql" :connection-id="connectionId" :database="database" :schema="schema" :catalog="catalog" />

    <ProHealthExplainDrawer v-if="healthDrawerOpen" v-model:open="healthDrawerOpen" :sql="sql" :connection-id="connectionId" :database="database" :schema="schema" :catalog="catalog" :connection-name="connectionName" :db-type="dbType" />
  </div>
</template>
