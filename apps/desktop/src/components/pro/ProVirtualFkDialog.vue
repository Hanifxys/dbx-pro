<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ArrowRight, Check, Copy, Loader2, Play } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { copyToClipboard } from "@/lib/common/clipboard";
import { maskCellValue } from "@/lib/pro/piiMasking";
import {
  executeProReadOnlyQuery,
  listAvailableTablesForConnection,
  type ProQueryRunOutcome,
} from "@/lib/pro/proQueryRunner";
import {
  buildVirtualFkPreviewQuery,
  detectVirtualFkColumns,
  type VirtualFkColumnMatch,
} from "@/lib/pro/virtualFk";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  columns: string[];
  activeRow: unknown[];
  preferredColumn?: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  catalog?: string;
  databaseType?: string;
}>();

const availableTables = ref<string[]>([]);
const loadingTables = ref(false);
const selectedColumn = ref("");
const targetTable = ref("");
const targetKeyColumn = ref("id");
const maskPii = ref(true);
const running = ref(false);
const outcome = ref<ProQueryRunOutcome | null>(null);
const copiedSql = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const fkMatches = computed<VirtualFkColumnMatch[]>(() =>
  detectVirtualFkColumns(props.columns, props.activeRow, availableTables.value, props.databaseType),
);

const activeMatch = computed<VirtualFkColumnMatch | null>(() => {
  if (fkMatches.value.length === 0) return null;
  return fkMatches.value.find((m) => m.columnName === selectedColumn.value) ?? fkMatches.value[0];
});

const previewSql = computed(() => {
  if (!activeMatch.value || !targetTable.value.trim()) return "";
  return buildVirtualFkPreviewQuery(
    targetTable.value.trim(),
    targetKeyColumn.value.trim() || "id",
    activeMatch.value.value,
    props.databaseType,
  );
});

async function runPreview() {
  if (!props.connectionId || !previewSql.value) return;
  running.value = true;
  outcome.value = null;
  try {
    outcome.value = await executeProReadOnlyQuery({
      connectionId: props.connectionId,
      sql: previewSql.value,
      database: props.database,
      schema: props.schema,
      catalog: props.catalog,
      maxRows: 5,
      enforceReadOnly: true,
    });
  } finally {
    running.value = false;
  }
}

function selectFkColumn(match: VirtualFkColumnMatch) {
  selectedColumn.value = match.columnName;
  targetTable.value = match.target?.tableName ?? "";
  targetKeyColumn.value = match.target?.targetColumn ?? "id";
  outcome.value = null;
  if (targetTable.value && props.connectionId) {
    void runPreview();
  }
}

watch(open, async (isOpen) => {
  if (!isOpen) return;
  outcome.value = null;
  copiedSql.value = false;

  if (props.connectionId) {
    loadingTables.value = true;
    try {
      availableTables.value = await listAvailableTablesForConnection(
        props.connectionId,
        props.database,
        props.schema,
        props.catalog,
      );
    } finally {
      loadingTables.value = false;
    }
  } else {
    availableTables.value = [];
  }

  const matches = fkMatches.value;
  if (matches.length === 0) {
    selectedColumn.value = "";
    targetTable.value = "";
    return;
  }

  const preferred =
    (props.preferredColumn ? matches.find((m) => m.columnName === props.preferredColumn) : undefined) ??
    matches.find((m) => m.target !== null) ??
    matches[0];

  selectFkColumn(preferred);
});

function formatCell(colName: string, value: unknown): string {
  if (maskPii.value) {
    return maskCellValue(colName, value);
  }
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

async function copyPreviewSql() {
  if (!previewSql.value) return;
  await copyToClipboard(previewSql.value);
  copiedSql.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copiedSql.value = false;
  }, 1800);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-4xl">
      <DialogHeader>
        <DialogTitle>Smart Virtual FK Lookup</DialogTitle>
        <DialogDescription>
          Auto-infer target tables for <code class="dbx-data-grid-value-font text-foreground">*_id</code> columns without physical foreign keys and preview referenced rows live.
        </DialogDescription>
      </DialogHeader>

      <div v-if="fkMatches.length === 0" class="rounded-md border border-border bg-muted/20 px-3 py-6 text-center text-xs text-muted-foreground">
        No <code class="dbx-data-grid-value-font">*_id</code> / <code class="dbx-data-grid-value-font">*Id</code> columns detected in the current result set.
      </div>

      <div v-else class="space-y-3">
        <div class="flex flex-wrap items-center gap-1.5 border-y border-border py-2">
          <span class="mr-1 text-xs text-muted-foreground">Detected columns:</span>
          <Button
            v-for="match in fkMatches"
            :key="match.columnName"
            :variant="activeMatch?.columnName === match.columnName ? 'secondary' : 'ghost'"
            size="xs"
            class="dbx-data-grid-value-font h-6 gap-1 text-xs"
            @click="selectFkColumn(match)"
          >
            <span>{{ match.columnName }}</span>
            <span class="text-muted-foreground">=</span>
            <span class="max-w-28 truncate text-muted-foreground">{{ match.value ?? "NULL" }}</span>
            <template v-if="match.target">
              <ArrowRight class="h-3 w-3 text-muted-foreground" />
              <span>{{ match.target.tableName }}</span>
            </template>
          </Button>
          <span v-if="loadingTables" class="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 class="h-3 w-3 animate-spin" />
            Scanning tables...
          </span>
        </div>

        <div class="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_10rem_auto]">
          <div class="space-y-1">
            <Label for="pro-virtual-fk-table" class="text-xs text-muted-foreground">Target Table</Label>
            <Input
              id="pro-virtual-fk-table"
              v-model="targetTable"
              list="dbx-pro-virtual-fk-tables"
              placeholder="e.g. orders, t_order, users"
              class="dbx-data-grid-value-font h-7 text-xs"
            />
            <datalist id="dbx-pro-virtual-fk-tables">
              <option v-for="tbl in activeMatch?.target?.candidates ?? availableTables" :key="tbl" :value="tbl" />
            </datalist>
          </div>

          <div class="space-y-1">
            <Label for="pro-virtual-fk-key" class="text-xs text-muted-foreground">Target Key Column</Label>
            <Input id="pro-virtual-fk-key" v-model="targetKeyColumn" placeholder="id" class="dbx-data-grid-value-font h-7 text-xs" />
          </div>

          <div class="flex items-end">
            <Button
              size="sm"
              :disabled="!connectionId || !previewSql || running"
              @click="runPreview"
            >
              <Loader2 v-if="running" class="h-3.5 w-3.5 animate-spin" />
              <Play v-else class="h-3.5 w-3.5" />
              Lookup
            </Button>
          </div>
        </div>

        <div v-if="previewSql" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
          <code class="dbx-data-grid-value-font min-w-0 flex-1 truncate text-xs text-foreground" :title="previewSql">{{ previewSql }}</code>
          <div class="flex shrink-0 items-center gap-3">
            <div class="flex items-center gap-1.5">
              <Switch id="pro-virtual-fk-mask-pii" v-model="maskPii" />
              <Label for="pro-virtual-fk-mask-pii" class="text-xs text-muted-foreground">Mask PII</Label>
            </div>
            <Button variant="outline" size="xs" @click="copyPreviewSql">
              <Check v-if="copiedSql" class="h-3 w-3" />
              <Copy v-else class="h-3 w-3" />
              {{ copiedSql ? "Copied" : "Copy SQL" }}
            </Button>
          </div>
        </div>

        <div v-if="outcome?.error" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {{ outcome.error }}
        </div>

        <div v-else-if="outcome?.ok && outcome.result" class="max-h-[42vh] overflow-auto rounded-md border border-border bg-background">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
              <tr class="text-[11px] font-medium text-muted-foreground">
                <th v-for="col in outcome.result.columns" :key="col" class="dbx-data-grid-value-font border-r border-border/60 px-2.5 py-1.5 last:border-r-0">
                  {{ col }}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-if="outcome.result.rows.length === 0">
                <td :colspan="Math.max(1, outcome.result.columns.length)" class="px-3 py-6 text-center text-xs text-muted-foreground">
                  No matching rows found in {{ targetTable }}.
                </td>
              </tr>
              <tr v-for="(row, rIdx) in outcome.result.rows" :key="rIdx" class="hover:bg-muted/30">
                <td
                  v-for="(col, cIdx) in outcome.result.columns"
                  :key="col"
                  class="dbx-data-grid-value-font max-w-56 truncate border-r border-border/50 px-2.5 py-1.5 text-xs tabular-nums last:border-r-0"
                  :title="formatCell(col, row[cIdx])"
                >
                  {{ formatCell(col, row[cIdx]) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <DialogFooter class="items-center">
        <span class="mr-auto text-xs text-muted-foreground tabular-nums">
          <template v-if="outcome?.ok && outcome.result">
            {{ outcome.result.rows.length }} row(s) in {{ outcome.elapsedMs }}ms
          </template>
          <template v-else>
            {{ availableTables.length }} cached table(s) available
          </template>
        </span>
        <Button @click="open = false">Close</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
