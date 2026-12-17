<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { Activity, Columns2, CornerDownLeft, FilePlus2, History, Search, Settings, SunMoon } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useConnectionStore } from "@/stores/connectionStore";
import { buildCommandPaletteItems, searchCommandPaletteItems, type CommandPaletteActionId, type CommandPaletteItem } from "@/lib/pro/commandPalette";
import type { EnvTier } from "@/lib/pro/sqlGuardrail";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  isDark?: boolean;
}>();

const emit = defineEmits<{
  selectConnection: [connectionId: string];
  runAction: [actionId: CommandPaletteActionId];
}>();

const connectionStore = useConnectionStore();
const query = ref("");
const selectedIndex = ref(0);
const inputRef = ref<InstanceType<typeof Input> | null>(null);
const listRef = ref<HTMLElement | null>(null);

const allItems = computed(() => buildCommandPaletteItems(connectionStore.connections, { isDark: props.isDark }));

const filteredItems = computed(() => searchCommandPaletteItems(allItems.value, query.value));

watch(filteredItems, (items) => {
  if (items.length === 0) {
    selectedIndex.value = 0;
  } else if (selectedIndex.value >= items.length) {
    selectedIndex.value = items.length - 1;
  }
});

watch(open, (isOpen) => {
  if (!isOpen) return;
  query.value = "";
  selectedIndex.value = 0;
  void nextTick(() => {
    const el = inputRef.value?.$el as HTMLInputElement | undefined;
    el?.focus();
    el?.select();
  });
});

function envDotClass(tier: EnvTier): string {
  switch (tier) {
    case "prod":
      return "bg-red-500";
    case "preprod":
      return "bg-amber-500";
    default:
      return "bg-muted-foreground/60";
  }
}

function actionIcon(actionId: CommandPaletteActionId) {
  switch (actionId) {
    case "new-query":
      return FilePlus2;
    case "compare-env":
      return Columns2;
    case "db-health":
      return Activity;
    case "audit-rollback":
      return History;
    case "open-settings":
      return Settings;
    case "toggle-theme":
      return SunMoon;
  }
}

function scrollSelectedIntoView() {
  void nextTick(() => {
    const container = listRef.value;
    if (!container) return;
    const active = container.querySelector<HTMLElement>("[data-palette-selected='true']");
    active?.scrollIntoView({ block: "nearest" });
  });
}

function moveSelection(delta: -1 | 1) {
  const len = filteredItems.value.length;
  if (len === 0) return;
  selectedIndex.value = (selectedIndex.value + delta + len) % len;
  scrollSelectedIntoView();
}

function executeItem(item: CommandPaletteItem) {
  open.value = false;
  if (item.kind === "connection") {
    emit("selectConnection", item.connectionId);
  } else {
    emit("runAction", item.actionId);
  }
}

function onKeyDown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    moveSelection(1);
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    moveSelection(-1);
    return;
  }
  if (event.key === "Enter") {
    const target = filteredItems.value[selectedIndex.value];
    if (!target) return;
    event.preventDefault();
    executeItem(target);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    open.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent :show-close-button="false" portal-class="!place-items-start !justify-items-center pt-[12vh]" class="w-full max-w-xl gap-0 overflow-hidden border border-border bg-popover p-0 text-popover-foreground shadow-xl sm:max-w-xl" @keydown="onKeyDown">
      <DialogTitle class="sr-only">Command Palette</DialogTitle>
      <DialogDescription class="sr-only"> Search saved connections and quick workspace actions. </DialogDescription>
      <div class="flex items-center gap-2.5 border-b border-border px-3 py-2.5">
        <Search class="h-4 w-4 shrink-0 text-muted-foreground" />
        <Input ref="inputRef" v-model="query" data-command-palette-input placeholder="Search connections or actions..." aria-label="Search connections or actions" class="h-7 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent" />
        <kbd class="inline-flex h-5 shrink-0 items-center rounded border border-border bg-muted/60 px-1.5 font-mono text-[10px] font-medium text-muted-foreground"> Esc </kbd>
      </div>

      <div ref="listRef" role="listbox" aria-label="Command palette results" class="max-h-80 overflow-y-auto p-1.5">
        <div v-if="filteredItems.length === 0" class="px-3 py-8 text-center text-xs text-muted-foreground">No matching connections or actions.</div>

        <button
          v-for="(item, idx) in filteredItems"
          :key="item.id"
          type="button"
          role="option"
          :aria-selected="idx === selectedIndex"
          :data-palette-selected="idx === selectedIndex ? 'true' : undefined"
          :data-palette-item-id="item.id"
          class="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors outline-none"
          :class="idx === selectedIndex ? 'bg-accent text-accent-foreground' : 'text-foreground/90 hover:bg-accent/50'"
          @mouseenter="selectedIndex = idx"
          @click="executeItem(item)"
        >
          <template v-if="item.kind === 'connection'">
            <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="envDotClass(item.env.tier)" :title="item.env.label" />
            <span class="min-w-0 flex-1 truncate font-medium">{{ item.title }}</span>
            <span class="shrink-0 rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] uppercase leading-none text-muted-foreground">
              {{ item.dbType }}
            </span>
            <span class="max-w-44 shrink-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
              {{ item.subtitle }}
            </span>
          </template>

          <template v-else>
            <component :is="actionIcon(item.actionId)" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div class="min-w-0 flex-1">
              <div class="truncate font-medium">{{ item.title }}</div>
              <div class="truncate text-[11px] text-muted-foreground">{{ item.subtitle }}</div>
            </div>
            <kbd v-if="item.shortcut" class="shrink-0 rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground">
              {{ item.shortcut }}
            </kbd>
          </template>
        </button>
      </div>

      <div class="flex items-center justify-between border-t border-border bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
        <div class="flex items-center gap-3">
          <span class="inline-flex items-center gap-1">
            <kbd class="rounded border border-border/70 bg-background/70 px-1 font-mono text-[10px]">↑↓</kbd>
            Navigate
          </span>
          <span class="inline-flex items-center gap-1">
            <CornerDownLeft class="h-3 w-3" />
            Run / Open
          </span>
        </div>
        <span class="tabular-nums">{{ filteredItems.length }} item(s)</span>
      </div>
    </DialogContent>
  </Dialog>
</template>
