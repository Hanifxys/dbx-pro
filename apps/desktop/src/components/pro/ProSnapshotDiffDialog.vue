<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Check, Copy, Pin, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { copyToClipboard } from "@/lib/common/clipboard";
import { maskCellValue } from "@/lib/pro/piiMasking";
import {
  createResultSnapshot,
  diffSnapshots,
  exportJiraEvidenceMarkdown,
  type ResultSnapshot,
  type SnapshotDiffRow,
} from "@/lib/pro/snapshotDiff";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  before: ResultSnapshot | null;
  afterColumns: string[];
  afterRows: unknown[][];
  afterLabel?: string;
}>();

const emit = defineEmits<{
  repinCurrent: [];
  clearPin: [];
}>();

const maskPii = ref(true);
const changesOnly = ref(false);
const selectedKeyColumn = ref<string>("__positional__");
const copiedEvidence = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

function defaultKeyColumnFor(columns: readonly string[]): string {
  const idCol = columns.find((c) => c.toLowerCase() === "id");
  return idCol ?? "__positional__";
}

watch(open, (isOpen) => {
  if (isOpen) {
    copiedEvidence.value = false;
    selectedKeyColumn.value = defaultKeyColumnFor(props.afterColumns);
  }
});

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const afterSnapshot = computed(() =>
  createResultSnapshot(
    props.afterLabel?.trim() || "After (Current)",
    props.afterColumns,
    props.afterRows,
  ),
);

const availableKeyColumns = computed(() => {
  if (!props.before) return [];
  const beforeSet = new Set(props.before.columns);
  return props.afterColumns.filter((col) => beforeSet.has(col));
});

const diff = computed(() => {
  if (!props.before) return null;
  const keyIdx =
    selectedKeyColumn.value === "__positional__"
      ? undefined
      : props.before.columns.indexOf(selectedKeyColumn.value);
  return diffSnapshots(props.before, afterSnapshot.value, keyIdx !== undefined && keyIdx >= 0 ? keyIdx : undefined);
});

const displayedRows = computed<SnapshotDiffRow[]>(() => {
  if (!diff.value) return [];
  if (!changesOnly.value) return diff.value.rows;
  return diff.value.rows.filter((r) => r.kind !== "unchanged");
});

function onKeyColumnChange(value: unknown) {
  if (typeof value === "string" && value.length > 0) {
    selectedKeyColumn.value = value;
  }
}

function formatDisplayCell(colName: string, value: unknown): string {
  if (maskPii.value) {
    return maskCellValue(colName, value);
  }
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function rowClass(kind: SnapshotDiffRow["kind"]): string {
  switch (kind) {
    case "added":
      return "bg-emerald-500/8 hover:bg-emerald-500/12";
    case "removed":
      return "bg-red-500/8 hover:bg-red-500/12";
    case "modified":
      return "bg-amber-500/5 hover:bg-amber-500/10";
    default:
      return "hover:bg-muted/30";
  }
}

async function copyJiraEvidence() {
  if (!diff.value) return;
  const md = exportJiraEvidenceMarkdown(diff.value, diff.value.columns, maskPii.value);
  await copyToClipboard(md);
  copiedEvidence.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copiedEvidence.value = false;
  }, 1800);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-6xl">
      <DialogHeader>
        <div class="flex flex-wrap items-baseline justify-between gap-2 pr-6">
          <DialogTitle>Result Snapshot Diff</DialogTitle>
          <span v-if="before" class="dbx-data-grid-value-font text-[11px] text-muted-foreground tabular-nums">
            {{ before.label }} ({{ before.rows.length }}) → {{ afterSnapshot.label }} ({{ afterSnapshot.rows.length }})
          </span>
        </div>
        <DialogDescription>
          Cell-by-cell Before/After comparison with PII-safe Jira &amp; Confluence evidence export.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div v-if="diff" class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-3 text-xs tabular-nums">
            <span class="text-emerald-600 dark:text-emerald-400">+{{ diff.addedRows.length }} added</span>
            <span class="text-red-600 dark:text-red-400">-{{ diff.removedRows.length }} removed</span>
            <span class="text-amber-600 dark:text-amber-400">~{{ diff.changedCells.length }} changed</span>
            <span class="text-muted-foreground">{{ diff.unchangedCount }} unchanged</span>
          </div>

          <div class="flex flex-wrap items-center gap-4">
            <div class="flex items-center gap-2">
              <Label class="shrink-0 text-xs text-muted-foreground">Align by</Label>
              <Select :model-value="selectedKeyColumn" @update:model-value="onKeyColumnChange">
                <SelectTrigger size="sm" class="dbx-data-grid-value-font h-7 w-40 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" align="end">
                  <SelectItem value="__positional__" class="text-xs">Row Index (#)</SelectItem>
                  <SelectItem
                    v-for="col in availableKeyColumns"
                    :key="col"
                    :value="col"
                    class="dbx-data-grid-value-font text-xs"
                  >
                    {{ col }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="flex items-center gap-2">
              <Switch id="pro-snapshot-changes-only" v-model="changesOnly" />
              <Label for="pro-snapshot-changes-only" class="text-xs text-muted-foreground">Changes only</Label>
            </div>

            <div class="flex items-center gap-2">
              <Switch id="pro-snapshot-mask-pii" v-model="maskPii" />
              <Label for="pro-snapshot-mask-pii" class="text-xs text-muted-foreground">Mask PII</Label>
            </div>
          </div>
        </div>

        <div class="max-h-[54vh] overflow-auto rounded-md border border-border bg-background">
          <table v-if="diff" class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
              <tr class="text-[11px] font-medium text-muted-foreground">
                <th class="dbx-data-grid-value-font w-16 border-r border-border px-2.5 py-2">State</th>
                <th
                  v-for="col in diff.columns"
                  :key="col"
                  class="dbx-data-grid-value-font border-r border-border/60 px-2.5 py-2 last:border-r-0"
                >
                  {{ col }}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-if="displayedRows.length === 0">
                <td :colspan="Math.max(1, diff.columns.length + 1)" class="px-3 py-8 text-center text-xs text-muted-foreground">
                  No differences detected between snapshots.
                </td>
              </tr>
              <tr
                v-for="(row, rIdx) in displayedRows"
                :key="`${row.kind}:${row.key}:${rIdx}`"
                :class="rowClass(row.kind)"
              >
                <td class="dbx-data-grid-value-font border-r border-border px-2.5 py-1.5 text-[11px] font-medium tabular-nums">
                  <span v-if="row.kind === 'added'" class="text-emerald-600 dark:text-emerald-400">+ add</span>
                  <span v-else-if="row.kind === 'removed'" class="text-red-600 dark:text-red-400">- del</span>
                  <span v-else-if="row.kind === 'modified'" class="text-amber-600 dark:text-amber-400">~ mod</span>
                  <span v-else class="text-muted-foreground">{{ row.key }}</span>
                </td>
                <td
                  v-for="(col, cIdx) in diff.columns"
                  :key="col"
                  class="dbx-data-grid-value-font max-w-64 border-r border-border/50 px-2.5 py-1.5 text-xs tabular-nums last:border-r-0"
                >
                  <template v-if="row.kind === 'modified' && row.changedCols.includes(cIdx)">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-red-600/80 line-through dark:text-red-400/80">
                        {{ formatDisplayCell(col, row.beforeRow?.[cIdx]) }}
                      </span>
                      <span class="text-muted-foreground">→</span>
                      <span class="font-medium text-emerald-700 dark:text-emerald-400">
                        {{ formatDisplayCell(col, row.afterRow?.[cIdx]) }}
                      </span>
                    </div>
                  </template>
                  <template v-else-if="row.kind === 'removed'">
                    <span class="text-red-600 dark:text-red-400">
                      {{ formatDisplayCell(col, row.beforeRow?.[cIdx]) }}
                    </span>
                  </template>
                  <template v-else>
                    <span class="block truncate" :title="formatDisplayCell(col, (row.afterRow ?? row.beforeRow)?.[cIdx])">
                      {{ formatDisplayCell(col, (row.afterRow ?? row.beforeRow)?.[cIdx]) }}
                    </span>
                  </template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <DialogFooter class="items-center justify-between sm:justify-between">
        <div class="flex items-center gap-2">
          <Button variant="outline" @click="emit('repinCurrent')">
            <Pin class="h-3.5 w-3.5" />
            Re-pin Current as A
          </Button>
          <Button variant="ghost" class="text-muted-foreground hover:text-destructive" @click="emit('clearPin')">
            <Trash2 class="h-3.5 w-3.5" />
            Clear Pin
          </Button>
        </div>

        <div class="flex items-center gap-2">
          <Button variant="outline" :disabled="!diff" @click="copyJiraEvidence">
            <Check v-if="copiedEvidence" class="h-3.5 w-3.5" />
            <Copy v-else class="h-3.5 w-3.5" />
            {{ copiedEvidence ? "Copied Jira Markdown" : "Copy Jira Evidence" }}
          </Button>
          <Button @click="open = false">Close</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
