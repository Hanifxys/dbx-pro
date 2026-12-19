<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { AlertTriangle, Check, Copy, Play, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyToClipboard } from "@/lib/common/clipboard";
import type { DatabaseType } from "@/types/database";
import { executeProReadOnlyQuery, fetchProExplainPlanText, type ProQueryRunOutcome } from "@/lib/pro/proQueryRunner";
import { buildLiveHealthQueries, parseExplainToBottlenecks, type ExplainBottleneckNode } from "@/lib/pro/explainVisualizer";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  sql: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  catalog?: string;
  connectionName?: string;
  dbType?: string;
}>();

const activeTab = ref<"health" | "explain">("health");
const loadingHealth = ref(false);
const sessionsOutcome = ref<ProQueryRunOutcome | null>(null);
const locksOutcome = ref<ProQueryRunOutcome | null>(null);

const loadingExplain = ref(false);
const explainError = ref<string | null>(null);
const rawPlanText = ref("");
const explainSqlUsed = ref("");
const copiedIndexKey = ref<string | null>(null);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const healthQueries = computed(() => buildLiveHealthQueries(props.dbType ?? ""));
const explainResult = computed(() => parseExplainToBottlenecks(rawPlanText.value));

const explainSummary = computed(() => {
  const nodes = explainResult.value.bottlenecks;
  if (nodes.length === 0) return null;
  const top = [...nodes].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0))[0];
  const costText = top.cost != null ? ` (cost ${top.cost.toLocaleString()})` : "";
  const relationText = top.relation ? ` on ${top.relation}` : "";
  const scanNote = top.isFullScan ? " · full scan" : "";
  const indexNote = top.suggestedIndexSql ? " — index suggestion available below" : "";
  return {
    headline: `Primary bottleneck: ${top.operation}${relationText}${costText}${scanNote}${indexNote}`,
    count: nodes.length,
    highSeverity: nodes.filter((n) => n.severity === "high").length,
  };
});

async function refreshHealth() {
  if (!props.connectionId || !healthQueries.value.supported) return;
  loadingHealth.value = true;
  try {
    const [sessionsRes, locksRes] = await Promise.all([
      executeProReadOnlyQuery({
        connectionId: props.connectionId,
        sql: healthQueries.value.sessionsSql,
        database: props.database,
        schema: props.schema,
        catalog: props.catalog,
        maxRows: 50,
        timeoutSecs: 15,
        enforceReadOnly: false,
      }),
      executeProReadOnlyQuery({
        connectionId: props.connectionId,
        sql: healthQueries.value.locksSql,
        database: props.database,
        schema: props.schema,
        catalog: props.catalog,
        maxRows: 50,
        timeoutSecs: 15,
        enforceReadOnly: false,
      }),
    ]);
    sessionsOutcome.value = sessionsRes;
    locksOutcome.value = locksRes;
  } finally {
    loadingHealth.value = false;
  }
}

async function runSafeExplain() {
  if (!props.connectionId || !props.sql.trim()) return;
  loadingExplain.value = true;
  explainError.value = null;
  try {
    const res = await fetchProExplainPlanText({
      connectionId: props.connectionId,
      sql: props.sql,
      database: props.database,
      schema: props.schema,
      catalog: props.catalog,
      databaseType: (props.dbType || undefined) as DatabaseType | undefined,
    });
    if (!res.ok) {
      explainError.value = res.error ?? "Failed to retrieve EXPLAIN plan.";
      return;
    }
    rawPlanText.value = res.rawPlan ?? "";
    explainSqlUsed.value = res.explainSql ?? "";
  } finally {
    loadingExplain.value = false;
  }
}

watch(open, (isOpen) => {
  if (!isOpen) return;
  if (activeTab.value === "health" && props.connectionId && healthQueries.value.supported) {
    void refreshHealth();
  } else if (activeTab.value === "explain" && props.connectionId && props.sql.trim()) {
    void runSafeExplain();
  }
});

watch(activeTab, (tab) => {
  if (!open.value || !props.connectionId) return;
  if (tab === "health" && !sessionsOutcome.value && healthQueries.value.supported) {
    void refreshHealth();
  } else if (tab === "explain" && !rawPlanText.value && props.sql.trim()) {
    void runSafeExplain();
  }
});

function barColorClass(node: ExplainBottleneckNode): string {
  switch (node.severity) {
    case "high":
      return "bg-red-500";
    case "medium":
      return "bg-amber-500";
    default:
      return "bg-muted-foreground/60";
  }
}

function severityTextClass(severity: ExplainBottleneckNode["severity"]): string {
  switch (severity) {
    case "high":
      return "text-red-600 dark:text-red-400";
    case "medium":
      return "text-amber-600 dark:text-amber-400";
    default:
      return "text-muted-foreground";
  }
}

function formatCell(value: unknown): string {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

async function copyIndexDdl(ddl: string, key: string) {
  await copyToClipboard(ddl);
  copiedIndexKey.value = key;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copiedIndexKey.value = null;
  }, 1800);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent portal-class="!place-items-stretch !justify-items-end !p-0" class="flex h-full max-h-screen w-full max-w-2xl flex-col gap-3 rounded-none border-y-0 border-r-0 border-l border-border p-4 sm:max-w-2xl">
      <DialogHeader class="shrink-0 pr-6">
        <DialogTitle>
          DBA Health &amp; Visual Explain
          <span v-if="connectionName" class="font-normal text-muted-foreground"> — {{ connectionName }}</span>
        </DialogTitle>
        <DialogDescription> Inspect live sessions &amp; blocking locks or analyze non-destructive EXPLAIN plan bottlenecks. </DialogDescription>
      </DialogHeader>

      <div class="flex shrink-0 items-center justify-between gap-2 border-y border-border py-2">
        <Tabs v-model="activeTab">
          <TabsList class="h-8">
            <TabsTrigger value="health" class="px-2.5 text-xs">Live Sessions &amp; Locks</TabsTrigger>
            <TabsTrigger value="explain" class="px-2.5 text-xs">Visual Explain</TabsTrigger>
          </TabsList>
        </Tabs>

        <Button v-if="activeTab === 'health'" variant="outline" size="sm" :disabled="!connectionId || !healthQueries.supported || loadingHealth" @click="refreshHealth">
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loadingHealth }" />
          Refresh
        </Button>

        <Button v-else variant="outline" size="sm" :disabled="!connectionId || !sql.trim() || loadingExplain" @click="runSafeExplain">
          <Play class="h-3.5 w-3.5" />
          {{ loadingExplain ? "Explaining..." : "Run Safe EXPLAIN" }}
        </Button>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        <template v-if="activeTab === 'health'">
          <div v-if="!connectionId" class="rounded-md border border-border bg-muted/20 p-4 text-center text-xs text-muted-foreground">Select or connect to a database to inspect live sessions and locks.</div>

          <div v-else-if="!healthQueries.supported" class="rounded-md border border-border bg-muted/20 p-4 text-center text-xs text-muted-foreground">Live DBA Health queries currently support PostgreSQL, Oracle, and MySQL-compatible connections.</div>

          <template v-else>
            <section class="space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium text-foreground">Active &amp; Recent Sessions</span>
                <span v-if="sessionsOutcome?.ok && sessionsOutcome.result" class="text-xs text-muted-foreground tabular-nums"> {{ sessionsOutcome.result.rows.length }} session(s) · {{ sessionsOutcome.elapsedMs }}ms </span>
              </div>

              <div v-if="sessionsOutcome?.error" class="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                {{ sessionsOutcome.error }}
              </div>

              <div v-else-if="sessionsOutcome?.ok && sessionsOutcome.result" class="max-h-60 overflow-auto rounded-md border border-border bg-background">
                <table class="w-full border-collapse text-left text-xs">
                  <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
                    <tr class="text-[11px] font-medium text-muted-foreground">
                      <th v-for="col in sessionsOutcome.result.columns" :key="col" class="dbx-data-grid-value-font border-r border-border/60 px-2 py-1.5 last:border-r-0">
                        {{ col }}
                      </th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    <tr v-if="sessionsOutcome.result.rows.length === 0">
                      <td :colspan="Math.max(1, sessionsOutcome.result.columns.length)" class="px-3 py-4 text-center text-xs text-muted-foreground">No active user sessions found.</td>
                    </tr>
                    <tr v-for="(row, rIdx) in sessionsOutcome.result.rows" :key="rIdx" class="hover:bg-muted/30">
                      <td v-for="(col, cIdx) in sessionsOutcome.result.columns" :key="col" class="dbx-data-grid-value-font max-w-52 truncate border-r border-border/50 px-2 py-1 text-xs tabular-nums last:border-r-0" :title="formatCell(row[cIdx])">
                        {{ formatCell(row[cIdx]) }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            <section class="space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium text-foreground">Blocking Locks</span>
                <span v-if="locksOutcome?.ok && locksOutcome.result" class="text-xs text-muted-foreground tabular-nums"> {{ locksOutcome.result.rows.length }} lock wait(s) </span>
              </div>

              <div v-if="locksOutcome?.error" class="rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
                {{ locksOutcome.error }}
              </div>

              <div v-else-if="locksOutcome?.ok && locksOutcome.result" class="max-h-52 overflow-auto rounded-md border border-border bg-background">
                <table class="w-full border-collapse text-left text-xs">
                  <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
                    <tr class="text-[11px] font-medium text-muted-foreground">
                      <th v-for="col in locksOutcome.result.columns" :key="col" class="dbx-data-grid-value-font border-r border-border/60 px-2 py-1.5 last:border-r-0">
                        {{ col }}
                      </th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    <tr v-if="locksOutcome.result.rows.length === 0">
                      <td :colspan="Math.max(1, locksOutcome.result.columns.length)" class="px-3 py-4 text-center text-xs text-muted-foreground">No blocking locks detected.</td>
                    </tr>
                    <tr v-for="(row, rIdx) in locksOutcome.result.rows" :key="rIdx" class="bg-red-500/5 hover:bg-red-500/10">
                      <td v-for="(col, cIdx) in locksOutcome.result.columns" :key="col" class="dbx-data-grid-value-font max-w-52 truncate border-r border-border/50 px-2 py-1 text-xs tabular-nums last:border-r-0" :title="formatCell(row[cIdx])">
                        {{ formatCell(row[cIdx]) }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>
          </template>
        </template>

        <template v-else>
          <div v-if="explainError" class="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{{ explainError }}</span>
          </div>

          <div v-if="explainSqlUsed" class="dbx-data-grid-value-font truncate rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground" :title="explainSqlUsed">
            {{ explainSqlUsed }}
          </div>

          <div v-if="explainSummary" class="rounded-md border border-border bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-foreground">
            <div class="font-medium">{{ explainSummary.headline }}</div>
            <div class="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {{ explainSummary.count }} hotspot(s) detected<span v-if="explainSummary.highSeverity > 0"> · {{ explainSummary.highSeverity }} high priority</span>
            </div>
          </div>

          <div v-if="explainResult.bottlenecks.length > 0" class="space-y-2">
            <div class="flex items-center justify-between text-xs tabular-nums">
              <span class="font-medium text-foreground"> Plan Bottlenecks ({{ explainResult.dialect.toUpperCase() }}) </span>
              <span v-if="explainResult.totalCost !== null" class="text-xs text-muted-foreground">
                Total Cost: <strong class="font-medium text-foreground">{{ explainResult.totalCost.toLocaleString() }}</strong>
              </span>
            </div>

            <div v-for="node in explainResult.bottlenecks" :key="node.id" class="space-y-1.5 rounded-md border border-border bg-background p-2.5">
              <div class="flex items-center justify-between gap-2 text-xs">
                <div class="flex min-w-0 items-center gap-2">
                  <span class="dbx-data-grid-value-font font-medium text-foreground">{{ node.operation }}</span>
                  <span v-if="node.relation" class="dbx-data-grid-value-font truncate text-muted-foreground">
                    on <strong class="font-medium text-foreground">{{ node.relation }}</strong>
                  </span>
                  <span v-if="node.isFullScan" class="shrink-0 text-[11px] font-medium text-red-600 dark:text-red-400"> Full Scan </span>
                </div>

                <span class="dbx-data-grid-value-font shrink-0 text-xs font-medium tabular-nums" :class="severityTextClass(node.severity)"> {{ node.costPct.toFixed(1) }}% cost </span>
              </div>

              <div class="h-1 w-full overflow-hidden rounded-full bg-muted">
                <div class="h-full transition-all" :class="barColorClass(node)" :style="{ width: `${Math.max(2, Math.min(100, node.costPct))}%` }" />
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                <span>
                  <template v-if="node.rows !== null">Est. Rows: {{ node.rows.toLocaleString() }}</template>
                  <template v-if="node.cost !== null"> · Cost: {{ node.cost.toLocaleString() }}</template>
                  <template v-if="node.indexName">
                    · Index: <code class="dbx-data-grid-value-font text-foreground">{{ node.indexName }}</code></template
                  >
                </span>
              </div>

              <div v-if="node.filter" class="dbx-data-grid-value-font truncate text-[11px] text-muted-foreground" :title="node.filter">Filter: {{ node.filter }}</div>

              <div v-if="node.suggestedIndexSql" class="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                <code class="dbx-data-grid-value-font min-w-0 flex-1 truncate text-xs text-foreground" :title="node.suggestedIndexSql">
                  {{ node.suggestedIndexSql }}
                </code>
                <Button variant="outline" size="xs" class="shrink-0" @click="copyIndexDdl(node.suggestedIndexSql!, node.id)">
                  <Check v-if="copiedIndexKey === node.id" class="h-3 w-3" />
                  <Copy v-else class="h-3 w-3" />
                  {{ copiedIndexKey === node.id ? "Copied" : "Copy CREATE INDEX" }}
                </Button>
              </div>
            </div>
          </div>

          <div class="space-y-1.5">
            <span class="text-xs text-muted-foreground">Raw EXPLAIN Plan (auto-fetched or paste manually)</span>
            <textarea
              v-model="rawPlanText"
              rows="5"
              spellcheck="false"
              placeholder="Run Safe EXPLAIN or paste PostgreSQL / MySQL / Oracle EXPLAIN output here..."
              class="dbx-data-grid-value-font w-full rounded-md border border-input bg-muted/30 p-2.5 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          </div>
        </template>
      </div>
    </DialogContent>
  </Dialog>
</template>
