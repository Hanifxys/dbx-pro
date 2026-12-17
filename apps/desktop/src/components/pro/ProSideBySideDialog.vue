<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AlertTriangle, Loader2, Play } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useConnectionStore } from "@/stores/connectionStore";
import { maskCellValue } from "@/lib/pro/piiMasking";
import { executeProReadOnlyQuery, type ProQueryRunOutcome } from "@/lib/pro/proQueryRunner";
import {
  compareSideBySideResults,
  isReadOnlySelectSql,
  type MultiEnvAlignedRow,
  type MultiEnvCompareResult,
} from "@/lib/pro/multiEnvCompare";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  sql: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  catalog?: string;
}>();

const connectionStore = useConnectionStore();

const editableSql = ref(props.sql);
const leftConnectionId = ref("");
const rightConnectionId = ref("");
const maskPii = ref(true);
const diffsOnly = ref(false);
const running = ref(false);

const leftOutcome = ref<ProQueryRunOutcome | null>(null);
const rightOutcome = ref<ProQueryRunOutcome | null>(null);

const sqlConnections = computed(() =>
  connectionStore.connections.filter(
    (c) => !["redis", "etcd", "zookeeper", "consul", "kafka", "rabbitmq", "mqtt", "nacos"].includes(c.db_type),
  ),
);

function pickDefaultRightConnection(leftId: string): string {
  const candidates = sqlConnections.value.filter((c) => c.id !== leftId);
  if (candidates.length === 0) return leftId;
  const leftCfg = connectionStore.getConfig(leftId);
  if (leftCfg) {
    const baseName = leftCfg.name.toLowerCase().replace(/(?:pre|prod|nonprod|stg|staging|dev)/g, "");
    const peerByName = candidates.find(
      (c) =>
        c.db_type === leftCfg.db_type &&
        baseName.length >= 3 &&
        c.name.toLowerCase().includes(baseName),
    );
    if (peerByName) return peerByName.id;
    const peerByDialect = candidates.find((c) => c.db_type === leftCfg.db_type);
    if (peerByDialect) return peerByDialect.id;
  }
  return candidates[0].id;
}

watch(open, (isOpen) => {
  if (!isOpen) return;
  editableSql.value = props.sql;
  const fallbackLeft = props.connectionId || connectionStore.activeConnectionId || sqlConnections.value[0]?.id || "";
  leftConnectionId.value = fallbackLeft;
  if (!rightConnectionId.value || rightConnectionId.value === fallbackLeft) {
    rightConnectionId.value = pickDefaultRightConnection(fallbackLeft);
  }
  leftOutcome.value = null;
  rightOutcome.value = null;
});

function onLeftConnectionChange(value: unknown) {
  if (typeof value === "string" && value.length > 0) {
    leftConnectionId.value = value;
  }
}

function onRightConnectionChange(value: unknown) {
  if (typeof value === "string" && value.length > 0) {
    rightConnectionId.value = value;
  }
}

const isReadOnlyValid = computed(() => isReadOnlySelectSql(editableSql.value));
const canExecute = computed(
  () =>
    !running.value &&
    isReadOnlyValid.value &&
    Boolean(leftConnectionId.value) &&
    Boolean(rightConnectionId.value),
);

const leftConnLabel = computed(() => connectionStore.getConfig(leftConnectionId.value)?.name ?? "Left Env");
const rightConnLabel = computed(() => connectionStore.getConfig(rightConnectionId.value)?.name ?? "Right Env");

const comparison = computed<MultiEnvCompareResult | null>(() => {
  if (!leftOutcome.value?.ok || !leftOutcome.value.result || !rightOutcome.value?.ok || !rightOutcome.value.result) {
    return null;
  }
  return compareSideBySideResults(
    {
      columns: leftOutcome.value.result.columns,
      rows: leftOutcome.value.result.rows,
      executionTimeMs: leftOutcome.value.elapsedMs,
    },
    {
      columns: rightOutcome.value.result.columns,
      rows: rightOutcome.value.result.rows,
      executionTimeMs: rightOutcome.value.elapsedMs,
    },
  );
});

const visibleAlignedRows = computed<MultiEnvAlignedRow[]>(() => {
  if (!comparison.value) return [];
  if (!diffsOnly.value) return comparison.value.alignedRows;
  return comparison.value.alignedRows.filter((r) => r.status !== "match");
});

function formatCell(colName: string, value: unknown): string {
  if (maskPii.value) {
    return maskCellValue(colName, value);
  }
  if (value === null) return "NULL";
  if (value === undefined) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function cellHighlightClass(row: MultiEnvAlignedRow, colIdx: number, side: "left" | "right"): string {
  if (row.status === "only_left") {
    return side === "left"
      ? "bg-red-500/10 text-red-700 dark:text-red-300"
      : "bg-muted/20 text-muted-foreground/50";
  }
  if (row.status === "only_right") {
    return side === "right"
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : "bg-muted/20 text-muted-foreground/50";
  }
  if (row.status === "diff" && row.diffColIndexes.includes(colIdx)) {
    return "bg-amber-500/15 font-medium text-amber-800 dark:text-amber-200";
  }
  return "";
}

async function runBothConnections() {
  if (!canExecute.value) return;
  running.value = true;
  leftOutcome.value = null;
  rightOutcome.value = null;

  try {
    const leftCfg = connectionStore.getConfig(leftConnectionId.value);
    const rightCfg = connectionStore.getConfig(rightConnectionId.value);

    const [leftRes, rightRes] = await Promise.all([
      executeProReadOnlyQuery({
        connectionId: leftConnectionId.value,
        sql: editableSql.value,
        database: leftConnectionId.value === props.connectionId ? (props.database ?? leftCfg?.database) : leftCfg?.database,
        schema: leftConnectionId.value === props.connectionId ? (props.schema ?? leftCfg?.default_schema) : leftCfg?.default_schema,
        catalog: leftConnectionId.value === props.connectionId ? props.catalog : undefined,
        maxRows: 200,
        enforceReadOnly: true,
      }),
      executeProReadOnlyQuery({
        connectionId: rightConnectionId.value,
        sql: editableSql.value,
        database: rightConnectionId.value === props.connectionId ? (props.database ?? rightCfg?.database) : rightCfg?.database,
        schema: rightConnectionId.value === props.connectionId ? (props.schema ?? rightCfg?.default_schema) : rightCfg?.default_schema,
        catalog: rightConnectionId.value === props.connectionId ? props.catalog : undefined,
        maxRows: 200,
        enforceReadOnly: true,
      }),
    ]);

    leftOutcome.value = leftRes;
    rightOutcome.value = rightRes;
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-7xl">
      <DialogHeader>
        <DialogTitle>Multi-Env Side-by-Side Query Runner</DialogTitle>
        <DialogDescription>
          Execute a read-only SELECT across two environments in parallel and compare aligned rows cell-by-cell.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div class="space-y-1.5">
            <Label class="text-xs text-muted-foreground">Left Environment (Baseline)</Label>
            <Select :model-value="leftConnectionId" @update:model-value="onLeftConnectionChange">
              <SelectTrigger size="sm" class="h-8 w-full text-xs">
                <SelectValue placeholder="Select baseline connection" />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem v-for="conn in sqlConnections" :key="conn.id" :value="conn.id" class="text-xs">
                  {{ conn.name }} ({{ conn.db_type }})
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div class="space-y-1.5">
            <Label class="text-xs text-muted-foreground">Right Environment (Target)</Label>
            <Select :model-value="rightConnectionId" @update:model-value="onRightConnectionChange">
              <SelectTrigger size="sm" class="h-8 w-full text-xs">
                <SelectValue placeholder="Select target connection" />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem v-for="conn in sqlConnections" :key="conn.id" :value="conn.id" class="text-xs">
                  {{ conn.name }} ({{ conn.db_type }})
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Label for="pro-side-by-side-sql" class="text-xs text-muted-foreground">
              Read-Only Query (SELECT / WITH / SHOW / EXPLAIN)
            </Label>
            <div class="flex items-center gap-4">
              <div class="flex items-center gap-2">
                <Switch id="pro-side-by-side-mask-pii" v-model="maskPii" />
                <Label for="pro-side-by-side-mask-pii" class="text-xs text-muted-foreground">Mask PII</Label>
              </div>
              <Button size="sm" :disabled="!canExecute" @click="runBothConnections">
                <Loader2 v-if="running" class="h-3.5 w-3.5 animate-spin" />
                <Play v-else class="h-3.5 w-3.5" />
                {{ running ? "Running..." : "Run Both" }}
              </Button>
            </div>
          </div>

          <textarea
            id="pro-side-by-side-sql"
            v-model="editableSql"
            rows="3"
            spellcheck="false"
            class="dbx-data-grid-value-font w-full rounded-md border border-input bg-muted/30 p-2.5 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />

          <div
            v-if="editableSql.trim() && !isReadOnlyValid"
            class="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
            <span>Multi-Env Runner enforces read-only queries. Write statements (INSERT/UPDATE/DELETE/DDL) and multi-statement scripts are blocked.</span>
          </div>
        </div>

        <div v-if="leftOutcome?.error || rightOutcome?.error" class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div
            v-if="leftOutcome?.error"
            class="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            <strong>{{ leftConnLabel }}:</strong> {{ leftOutcome.error }}
          </div>
          <div
            v-if="rightOutcome?.error"
            class="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            <strong>{{ rightConnLabel }}:</strong> {{ rightOutcome.error }}
          </div>
        </div>

        <div v-if="comparison" class="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2 text-xs tabular-nums">
          <div class="flex flex-wrap items-center gap-3">
            <span class="text-muted-foreground">
              Left: <strong class="font-medium text-foreground">{{ comparison.leftRows }}</strong> ({{ leftOutcome?.elapsedMs }}ms)
            </span>
            <span class="text-muted-foreground">
              Right: <strong class="font-medium text-foreground">{{ comparison.rightRows }}</strong> ({{ rightOutcome?.elapsedMs }}ms)
            </span>
            <span class="text-amber-600 dark:text-amber-400">
              Diff cells: {{ comparison.diffCells }}
            </span>
            <span class="text-red-600 dark:text-red-400">
              Only left: {{ comparison.onlyLeft }}
            </span>
            <span class="text-emerald-600 dark:text-emerald-400">
              Only right: {{ comparison.onlyRight }}
            </span>
            <span class="text-muted-foreground">Aligned by {{ comparison.matchedBy }}</span>
          </div>

          <div class="flex items-center gap-2">
            <Switch id="pro-side-by-side-diffs-only" v-model="diffsOnly" />
            <Label for="pro-side-by-side-diffs-only" class="text-xs text-muted-foreground">Diffs only</Label>
          </div>
        </div>

        <div v-if="comparison" class="grid max-h-[40vh] grid-cols-1 gap-2 overflow-auto lg:grid-cols-2">
          <div class="overflow-auto rounded-md border border-border bg-background">
            <div class="sticky top-0 z-20 border-b border-border bg-muted/60 px-2.5 py-1.5 text-xs font-medium text-foreground">
              {{ leftConnLabel }}
            </div>
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-7 z-10 border-b border-border bg-muted/40">
                <tr class="text-[11px] font-medium text-muted-foreground">
                  <th class="dbx-data-grid-value-font border-r border-border px-2 py-1.5">Key</th>
                  <th v-for="col in comparison.columns" :key="`l:${col}`" class="dbx-data-grid-value-font border-r border-border/60 px-2 py-1.5 last:border-r-0">
                    {{ col }}
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border">
                <tr v-for="(row, idx) in visibleAlignedRows" :key="`lrow:${idx}:${row.key}`">
                  <td class="dbx-data-grid-value-font border-r border-border px-2 py-1 text-[11px] text-muted-foreground tabular-nums">{{ row.key }}</td>
                  <td
                    v-for="(col, cIdx) in comparison.columns"
                    :key="`lc:${idx}:${col}`"
                    class="dbx-data-grid-value-font max-w-48 truncate border-r border-border/50 px-2 py-1 text-xs tabular-nums last:border-r-0"
                    :class="cellHighlightClass(row, cIdx, 'left')"
                  >
                    {{ formatCell(col, row.leftCells[cIdx]) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="overflow-auto rounded-md border border-border bg-background">
            <div class="sticky top-0 z-20 border-b border-border bg-muted/60 px-2.5 py-1.5 text-xs font-medium text-foreground">
              {{ rightConnLabel }}
            </div>
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-7 z-10 border-b border-border bg-muted/40">
                <tr class="text-[11px] font-medium text-muted-foreground">
                  <th class="dbx-data-grid-value-font border-r border-border px-2 py-1.5">Key</th>
                  <th v-for="col in comparison.columns" :key="`r:${col}`" class="dbx-data-grid-value-font border-r border-border/60 px-2 py-1.5 last:border-r-0">
                    {{ col }}
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border">
                <tr v-for="(row, idx) in visibleAlignedRows" :key="`rrow:${idx}:${row.key}`">
                  <td class="dbx-data-grid-value-font border-r border-border px-2 py-1 text-[11px] text-muted-foreground tabular-nums">{{ row.key }}</td>
                  <td
                    v-for="(col, cIdx) in comparison.columns"
                    :key="`rc:${idx}:${col}`"
                    class="dbx-data-grid-value-font max-w-48 truncate border-r border-border/50 px-2 py-1 text-xs tabular-nums last:border-r-0"
                    :class="cellHighlightClass(row, cIdx, 'right')"
                  >
                    {{ formatCell(col, row.rightCells[cIdx]) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <DialogFooter>
        <Button @click="open = false">Close</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
