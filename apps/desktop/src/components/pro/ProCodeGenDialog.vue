<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Check, Copy } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyToClipboard } from "@/lib/common/clipboard";
import { generateCodeFromGrid, type CodeGenTarget } from "@/lib/pro/codeGenerator";

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  columns: string[];
  rows: unknown[][];
  defaultEntityName?: string;
}>();

const TARGET_TABS: ReadonlyArray<{ id: CodeGenTarget; label: string }> = [
  { id: "go", label: "Go Struct" },
  { id: "typescript", label: "TypeScript" },
  { id: "zod", label: "Zod" },
  { id: "ddl", label: "SQL DDL" },
];

const activeTarget = ref<CodeGenTarget>("go");
const entityName = ref(props.defaultEntityName?.trim() || "QueryResult");
const copied = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

watch(open, (isOpen) => {
  if (isOpen) {
    entityName.value = props.defaultEntityName?.trim() || "QueryResult";
    copied.value = false;
  }
});

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

const generatedCode = computed(() =>
  generateCodeFromGrid(activeTarget.value, entityName.value.trim() || "QueryResult", props.columns, props.rows),
);

const lineCount = computed(() => generatedCode.value.split("\n").length);

async function copyGeneratedCode() {
  await copyToClipboard(generatedCode.value);
  copied.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copied.value = false;
  }, 1800);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>Code Generator</DialogTitle>
        <DialogDescription>
          Generate typed models and DDL inferred from columns and sampled row nullability.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <Tabs v-model="activeTarget">
            <TabsList class="h-8">
              <TabsTrigger v-for="tab in TARGET_TABS" :key="tab.id" :value="tab.id" class="px-2.5 text-xs">
                {{ tab.label }}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div class="flex items-center gap-2">
            <Label for="pro-codegen-entity" class="shrink-0 text-xs text-muted-foreground">
              Struct / Table Name
            </Label>
            <Input
              id="pro-codegen-entity"
              v-model="entityName"
              placeholder="QueryResult"
              class="dbx-data-grid-value-font h-7 w-48 text-xs"
            />
          </div>
        </div>

        <div class="overflow-hidden rounded-md border border-border bg-muted/30">
          <div class="flex items-center justify-between border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            <span class="dbx-data-grid-value-font uppercase tracking-wide">{{ activeTarget }}</span>
            <span class="tabular-nums">{{ lineCount }} lines · {{ columns.length }} fields</span>
          </div>
          <pre class="dbx-data-grid-value-font max-h-[48vh] overflow-auto p-3 text-xs leading-relaxed text-foreground tabular-nums"><code>{{ generatedCode }}</code></pre>
        </div>
      </div>

      <DialogFooter class="items-center">
        <span class="mr-auto text-xs text-muted-foreground tabular-nums">
          Sampled {{ rows.length.toLocaleString() }} rows
        </span>
        <Button variant="outline" :disabled="columns.length === 0" @click="copyGeneratedCode">
          <Check v-if="copied" class="h-3.5 w-3.5" />
          <Copy v-else class="h-3.5 w-3.5" />
          {{ copied ? "Copied" : "Copy Code" }}
        </Button>
        <Button @click="open = false">Close</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
