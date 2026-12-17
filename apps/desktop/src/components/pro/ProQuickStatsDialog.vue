<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Check, Copy, Search, ShieldAlert } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { copyToClipboard } from "@/lib/common/clipboard";
import { isSensitiveColumn } from "@/lib/pro/piiMasking";
import { profileResultSet, type ColumnProfileStats } from "@/lib/pro/gridProfiler";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  columns: string[];
  rows: unknown[][];
  title?: string;
}>();

const searchQuery = ref("");
const copied = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

watch(open, (isOpen) => {
  if (isOpen) {
    searchQuery.value = "";
    copied.value = false;
  }
});

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const stats = computed(() => profileResultSet(props.columns, props.rows));

const filteredStats = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return stats.value;
  return stats.value.filter(
    (s) => s.column.toLowerCase().includes(q) || s.inferredType.toLowerCase().includes(q),
  );
});

const totalRows = computed(() => props.rows.length);
const totalNullCells = computed(() => stats.value.reduce((acc, s) => acc + s.nullCount, 0));

function formatMetric(value: number | null): string {
  if (value === null) return "—";
  if (Number.isInteger(value)) return value.toLocaleString();
  return value.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function formatNumericTriplet(stat: ColumnProfileStats): string {
  if (stat.min === null && stat.max === null && stat.avg === null) return "—";
  return `${formatMetric(stat.min)} / ${formatMetric(stat.max)} / ${formatMetric(stat.avg)}`;
}

function buildMarkdownSummary(): string {
  const heading = props.title ? `### Quick Stats: ${props.title}` : "### Quick Stats";
  const meta = `- **Rows**: ${totalRows.value} | **Columns**: ${props.columns.length} | **Null Cells**: ${totalNullCells.value}`;
  const header = "| Column | Type | Null % | Distinct | Min / Max / Avg | Top Values |";
  const sep = "| --- | --- | ---: | ---: | --- | --- |";
  const body = filteredStats.value.map((s) => {
    const top = s.topValues.length
      ? s.topValues.map((tv) => `\`${tv.value.replace(/\|/g, "\\|")}\` (${tv.count})`).join(", ")
      : "—";
    return `| \`${s.column.replace(/\|/g, "\\|")}\` | ${s.inferredType} | ${s.nullPct.toFixed(1)}% (${s.nullCount}) | ${s.distinctCount} | ${formatNumericTriplet(s)} | ${top} |`;
  });
  return [heading, meta, "", header, sep, ...body].join("\n");
}

async function copyMarkdownSummary() {
  await copyToClipboard(buildMarkdownSummary());
  copied.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copied.value = false;
  }, 1800);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-5xl">
      <DialogHeader>
        <DialogTitle>
          Quick Stats<span v-if="title" class="font-normal text-muted-foreground"> — {{ title }}</span>
        </DialogTitle>
        <DialogDescription>
          In-memory column profiling across the loaded result set.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
            <span><strong class="font-medium text-foreground">{{ totalRows.toLocaleString() }}</strong> rows</span>
            <span>·</span>
            <span><strong class="font-medium text-foreground">{{ columns.length.toLocaleString() }}</strong> columns</span>
            <span>·</span>
            <span><strong class="font-medium text-foreground">{{ totalNullCells.toLocaleString() }}</strong> nulls</span>
          </div>

          <div class="relative w-56">
            <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              v-model="searchQuery"
              placeholder="Filter column or type..."
              class="h-7 pl-8 text-xs"
            />
          </div>
        </div>

        <div class="max-h-[54vh] overflow-auto rounded-md border border-border bg-background">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
              <tr class="text-[11px] font-medium text-muted-foreground">
                <th class="px-2.5 py-2">Column</th>
                <th class="px-2.5 py-2">Type</th>
                <th class="px-2.5 py-2 text-right">Null %</th>
                <th class="px-2.5 py-2 text-right">Distinct</th>
                <th class="px-2.5 py-2 text-right">Min / Max / Avg</th>
                <th class="px-2.5 py-2">Top Values</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-if="filteredStats.length === 0">
                <td colspan="6" class="px-3 py-8 text-center text-xs text-muted-foreground">
                  No matching columns in the current result set.
                </td>
              </tr>
              <tr
                v-for="stat in filteredStats"
                :key="`${stat.index}:${stat.column}`"
                class="transition-colors hover:bg-muted/30"
              >
                <td class="dbx-data-grid-value-font px-2.5 py-1.5 font-medium text-foreground">
                  <div class="flex items-center gap-1.5">
                    <span class="max-w-44 truncate" :title="stat.column">{{ stat.column }}</span>
                    <ShieldAlert
                      v-if="isSensitiveColumn(stat.column)"
                      class="h-3 w-3 shrink-0 text-amber-500"
                      title="Potential PII / sensitive column"
                    />
                  </div>
                </td>
                <td class="dbx-data-grid-value-font px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  {{ stat.inferredType }}
                </td>
                <td class="px-2.5 py-1.5 text-right tabular-nums">
                  <span :class="stat.nullPct > 0 ? 'text-foreground' : 'text-muted-foreground'">
                    {{ stat.nullPct.toFixed(1) }}%
                  </span>
                  <span class="ml-1 text-[11px] text-muted-foreground">({{ stat.nullCount }})</span>
                </td>
                <td class="px-2.5 py-1.5 text-right tabular-nums text-foreground">
                  {{ stat.distinctCount.toLocaleString() }}
                </td>
                <td class="dbx-data-grid-value-font px-2.5 py-1.5 text-right tabular-nums text-muted-foreground">
                  {{ formatNumericTriplet(stat) }}
                </td>
                <td class="px-2.5 py-1.5">
                  <div v-if="stat.topValues.length" class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums">
                    <span
                      v-for="tv in stat.topValues"
                      :key="tv.value"
                      class="inline-flex max-w-40 items-center gap-1"
                      :title="`${tv.value} (${tv.count})`"
                    >
                      <span class="dbx-data-grid-value-font truncate text-foreground">{{ tv.value }}</span>
                      <span class="shrink-0 text-muted-foreground">×{{ tv.count }}</span>
                    </span>
                  </div>
                  <span v-else class="text-muted-foreground">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <DialogFooter class="items-center">
        <span class="mr-auto text-xs text-muted-foreground tabular-nums">
          Showing {{ filteredStats.length }} of {{ stats.length }} columns
        </span>
        <Button variant="outline" :disabled="filteredStats.length === 0" @click="copyMarkdownSummary">
          <Check v-if="copied" class="h-3.5 w-3.5" />
          <Copy v-else class="h-3.5 w-3.5" />
          {{ copied ? "Copied" : "Copy Markdown Summary" }}
        </Button>
        <Button @click="open = false">Close</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
