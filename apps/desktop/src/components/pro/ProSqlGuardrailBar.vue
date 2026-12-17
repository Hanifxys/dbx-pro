<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { AlertTriangle, Check, Info, RotateCcw, ShieldAlert } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/common/clipboard";
import {
  analyzeSqlRealtime,
  detectEnvTier,
  generateQuickRollbackSql,
  type SqlGuardrailFinding,
} from "@/lib/pro/sqlGuardrail";
import { extractSqlParams } from "@/lib/pro/sqlParams";
import ProParamRunbookStrip from "./ProParamRunbookStrip.vue";

const props = defineProps<{
  sql: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  catalog?: string;
  connectionName?: string;
  dbType?: string;
}>();

const emit = defineEmits<{
  applySql: [boundSql: string];
}>();

const copiedRollback = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const envInfo = computed(() => detectEnvTier(props.connectionName ?? "", props.dbType));
const findings = computed(() => analyzeSqlRealtime(props.sql, envInfo.value.tier));
const paramNames = computed(() => extractSqlParams(props.sql));
const rollbackSql = computed(() => generateQuickRollbackSql(props.sql));
const hasAnyStrip = computed(() => findings.value.length > 0 || paramNames.value.length > 0);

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

const envTextClass = computed(() =>
  envInfo.value.tier === "dev" ? "text-muted-foreground" : "text-foreground",
);

function findingTextClass(severity: SqlGuardrailFinding["severity"]): string {
  switch (severity) {
    case "critical":
      return "text-red-600 dark:text-red-400";
    case "warning":
      return "text-amber-600 dark:text-amber-400";
    default:
      return "text-muted-foreground";
  }
}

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
  <div v-if="hasAnyStrip" class="flex shrink-0 flex-col">
    <div
      v-if="findings.length > 0"
      data-pro-sql-guardrail-bar
      class="flex h-7 shrink-0 items-center gap-3 overflow-hidden border-b border-border/60 bg-background px-2.5 text-[11px]"
    >
      <span
        class="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium lowercase"
        :class="envTextClass"
        :title="connectionName ? `Environment detected from ${connectionName}` : 'Default environment tier'"
      >
        <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="envDotClass" />
        <span>{{ envInfo.label.toLowerCase() }}</span>
      </span>

      <div class="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto no-scrollbar">
        <span
          v-for="finding in findings"
          :key="`${finding.code}:${finding.message}`"
          class="inline-flex shrink-0 items-center gap-1 text-[11px]"
          :class="findingTextClass(finding.severity)"
          :title="finding.message"
        >
          <ShieldAlert v-if="finding.severity === 'critical'" class="h-3 w-3 shrink-0" />
          <AlertTriangle v-else-if="finding.severity === 'warning'" class="h-3 w-3 shrink-0" />
          <Info v-else class="h-3 w-3 shrink-0" />
          <span class="max-w-80 truncate">{{ finding.message }}</span>
        </span>
      </div>

      <div v-if="rollbackSql" class="ml-auto flex shrink-0 items-center gap-0.5">
        <Button
          variant="ghost"
          size="xs"
          class="h-5 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          :title="rollbackSql"
          @click="copyRollback"
        >
          <Check v-if="copiedRollback" class="h-3 w-3" />
          <RotateCcw v-else class="h-3 w-3" />
          <span>{{ copiedRollback ? "Copied" : "Copy Rollback" }}</span>
        </Button>
      </div>
    </div>

    <ProParamRunbookStrip :sql="sql" @apply-sql="emit('applySql', $event)" />
  </div>
</template>
