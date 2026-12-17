<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { Check, Copy, CornerDownLeft, SlidersHorizontal } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/common/clipboard";
import {
  bindSqlParams,
  extractSqlParams,
  loadParamHistory,
  saveParamHistory,
} from "@/lib/pro/sqlParams";

const props = defineProps<{
  sql: string;
}>();

const emit = defineEmits<{
  applySql: [boundSql: string];
}>();

const paramNames = computed(() => extractSqlParams(props.sql));
const paramValues = reactive<Record<string, string>>({});
const copiedBound = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

function hydrateFromHistory(names: string[]) {
  if (names.length === 0) return;
  const history = loadParamHistory();
  for (const name of names) {
    if (paramValues[name] === undefined && history[name] !== undefined) {
      paramValues[name] = history[name];
    } else if (paramValues[name] === undefined) {
      paramValues[name] = "";
    }
  }
}

watch(paramNames, (names) => {
  hydrateFromHistory(names);
}, { immediate: true });

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const boundSql = computed(() => bindSqlParams(props.sql, paramValues));

const hasAnyValue = computed(() =>
  paramNames.value.some((name) => (paramValues[name] ?? "").trim().length > 0),
);

function onParamInput(name: string, event: Event) {
  const value = (event.target as HTMLInputElement).value;
  paramValues[name] = value;
  saveParamHistory({ [name]: value });
}

async function copyBoundSql() {
  saveParamHistory(paramValues);
  await copyToClipboard(boundSql.value);
  copiedBound.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copiedBound.value = false;
  }, 1800);
}

function applyBoundSql() {
  saveParamHistory(paramValues);
  emit("applySql", boundSql.value);
}
</script>

<template>
  <div
    v-if="paramNames.length > 0"
    data-pro-param-runbook-strip
    class="flex min-h-7 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/10 px-2.5 py-1 text-[11px]"
  >
    <span class="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted-foreground">
      <SlidersHorizontal class="h-3 w-3" />
      Params
    </span>

    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <label
        v-for="name in paramNames"
        :key="name"
        class="inline-flex h-5 items-center gap-1 rounded bg-muted/40 px-1.5 transition-colors focus-within:bg-background focus-within:ring-1 focus-within:ring-ring"
      >
        <span class="dbx-data-grid-value-font text-[11px] text-muted-foreground">
          :{{ name }}
        </span>
        <input
          type="text"
          :value="paramValues[name] ?? ''"
          :placeholder="name"
          class="dbx-data-grid-value-font h-full w-24 bg-transparent text-[11px] text-foreground placeholder:text-muted-foreground/50 focus:outline-none"
          @input="onParamInput(name, $event)"
        />
      </label>
    </div>

    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      <Button
        variant="ghost"
        size="xs"
        class="h-5 gap-1 rounded px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        :disabled="!hasAnyValue"
        :title="boundSql"
        @click="copyBoundSql"
      >
        <Check v-if="copiedBound" class="h-3 w-3" />
        <Copy v-else class="h-3 w-3" />
        <span>{{ copiedBound ? "Copied" : "Copy Bound SQL" }}</span>
      </Button>

      <Button
        variant="ghost"
        size="xs"
        class="h-5 gap-1 rounded px-1.5 text-[11px] font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
        :disabled="!hasAnyValue"
        title="Replace editor placeholders with bound values (Ctrl+Z to undo)"
        @click="applyBoundSql"
      >
        <CornerDownLeft class="h-3 w-3" />
        <span>Apply to Editor</span>
      </Button>
    </div>
  </div>
</template>
