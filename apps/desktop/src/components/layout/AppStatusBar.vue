<script setup lang="ts">
import { computed } from "vue";
import { Loader2, Settings2 } from "@lucide/vue";
import { displayAppVersion } from "@/lib/app/promotedBuild";
import { isMacOS } from "@/lib/backend/platform";
import { connectionRedactedNameLabel } from "@/lib/connection/connectionPresentation";
import { resolveConnectionEnvTier } from "@/lib/pro/envFilter";
import type { ConnectionConfig, QueryTab } from "@/types/database";

const props = defineProps<{
  activeConnection?: ConnectionConfig;
  activeTab?: QueryTab;
  isConnected: boolean;
  connectedCount: number;
  totalConnections: number;
  appVersion: string;
}>();

const emit = defineEmits<{
  "open-command-palette": [];
  "open-settings": [];
}>();

const isMac = isMacOS();

const envTier = computed<"prod" | "preprod" | null>(() => {
  if (!props.activeConnection) return null;
  const tier = resolveConnectionEnvTier(props.activeConnection);
  return tier === "dev" ? null : tier;
});

const connectionLabel = computed(() => {
  if (!props.activeConnection) return `${props.connectedCount}/${props.totalConnections} connected`;
  return connectionRedactedNameLabel(props.activeConnection);
});

const contextLabel = computed(() => {
  const parts: string[] = [];
  if (props.activeTab?.database) parts.push(props.activeTab.database);
  if (props.activeTab?.schema && props.activeTab.schema !== props.activeTab.database) {
    parts.push(props.activeTab.schema);
  }
  return parts.join(" · ");
});

const executionState = computed<{ kind: "running" | "error" | "ok" | "idle"; text: string } | null>(() => {
  const tab = props.activeTab;
  if (!tab || tab.mode !== "query") return null;
  if (tab.isExecuting) return { kind: "running", text: "Executing…" };
  if (tab.result?.error) return { kind: "error", text: "Error" };
  const result = tab.result as { rows?: unknown[]; row_count?: number; execution_time_ms?: number } | undefined;
  if (result) {
    const count = typeof result.row_count === "number" ? result.row_count : Array.isArray(result.rows) ? result.rows.length : null;
    const ms = typeof result.execution_time_ms === "number" ? `${result.execution_time_ms} ms` : null;
    const parts: string[] = [];
    if (count !== null) parts.push(`${count.toLocaleString()} row${count === 1 ? "" : "s"}`);
    if (ms) parts.push(ms);
    if (parts.length > 0) return { kind: "ok", text: parts.join(" · ") };
  }
  return { kind: "idle", text: "Ready" };
});
</script>

<template>
  <footer data-app-status-bar class="app-status-bar flex h-6 shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-[var(--dbx-chrome)] px-2.5 text-[11px] leading-none text-muted-foreground select-none">
    <!-- Left: Connection, DB/Schema context, Execution status -->
    <div class="flex min-w-0 items-center gap-2">
      <span class="inline-flex min-w-0 items-center gap-1.5">
        <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="isConnected ? 'bg-emerald-400' : envTier === 'prod' ? 'bg-rose-400/80' : envTier === 'preprod' ? 'bg-amber-400/80' : 'bg-muted-foreground/45'" aria-hidden="true" />
        <span class="truncate font-medium text-foreground/85">{{ connectionLabel }}</span>
        <span v-if="envTier" class="rounded-[3px] px-1 py-[1px] font-mono text-[9px] font-semibold uppercase tracking-[0.04em]" :class="envTier === 'prod' ? 'bg-rose-500/12 text-rose-400' : 'bg-amber-500/12 text-amber-400'">
          {{ envTier === "prod" ? "PROD" : "PRE" }}
        </span>
      </span>

      <template v-if="contextLabel">
        <span class="h-3 w-px shrink-0 bg-border/70" aria-hidden="true" />
        <span class="truncate font-mono text-[10.5px] text-muted-foreground/85">{{ contextLabel }}</span>
      </template>

      <template v-if="executionState">
        <span class="h-3 w-px shrink-0 bg-border/70" aria-hidden="true" />
        <span class="inline-flex shrink-0 items-center gap-1.5 tabular-nums" :class="executionState.kind === 'error' ? 'text-destructive' : executionState.kind === 'ok' ? 'text-foreground/80' : 'text-muted-foreground/80'">
          <Loader2 v-if="executionState.kind === 'running'" class="h-3 w-3 animate-spin" />
          <span v-else-if="executionState.kind === 'error'" class="h-1.5 w-1.5 rounded-full bg-destructive" aria-hidden="true" />
          <span>{{ executionState.text }}</span>
        </span>
      </template>
    </div>

    <!-- Right: Shortcuts, Version, Settings -->
    <div class="flex shrink-0 items-center gap-2.5">
      <button type="button" class="hidden sm:inline-flex items-center gap-1 text-muted-foreground/75 transition-colors hover:text-foreground" @click="emit('open-command-palette')">
        <kbd class="font-mono text-[10px] text-muted-foreground/90">{{ isMac ? "⌘K" : "Ctrl K" }}</kbd>
        <span>Palette</span>
      </button>
      <span v-if="activeTab?.mode === 'query'" class="hidden md:inline-flex items-center gap-1 text-muted-foreground/75">
        <kbd class="font-mono text-[10px] text-muted-foreground/90">{{ isMac ? "⌘↵" : "Ctrl ↵" }}</kbd>
        <span>Run</span>
      </span>
      <span class="hidden sm:inline h-3 w-px shrink-0 bg-border/70" aria-hidden="true" />
      <span v-if="appVersion" class="font-mono text-[10px] tabular-nums text-muted-foreground/70">DBX v{{ displayAppVersion(appVersion) }}</span>
      <button type="button" class="inline-flex h-4 w-4 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground" title="Settings" aria-label="Settings" @click="emit('open-settings')">
        <Settings2 class="h-3 w-3" />
      </button>
    </div>
  </footer>
</template>
