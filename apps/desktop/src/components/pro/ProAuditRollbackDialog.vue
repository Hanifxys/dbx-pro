<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { AlertTriangle, Camera, Check, Copy, FileCode2, FileJson, History, Loader2, Play, RotateCcw, Save, ShieldAlert, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { copyToClipboard } from "@/lib/common/clipboard";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { useConnectionStore } from "@/stores/connectionStore";
import {
  analyzeWriteSql,
  buildBeforeSnapshotSql,
  buildTransactionSandboxSql,
  clearAuditEntries,
  deleteAuditEntry,
  formatAuditEvidenceJson,
  formatAuditEvidenceMarkdown,
  generateAuditRollbackSql,
  loadAuditEntries,
  markAuditEntryRolledBack,
  recordAuditEntry,
  type AuditBeforeSnapshot,
  type AuditEntry,
  type AuditRollbackStatus,
} from "@/lib/pro/auditRollback";
import { maskCellValue } from "@/lib/pro/piiMasking";
import { executeProReadOnlyQuery } from "@/lib/pro/proQueryRunner";
import { detectEnvTier, type EnvTier } from "@/lib/pro/sqlGuardrail";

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

const connectionStore = useConnectionStore();

const activeTab = ref<"capture" | "trail">("capture");
const editableSql = ref(props.sql);
const pkColumnInput = ref("");
const maskPii = ref(true);

const capturingSnapshot = ref(false);
const snapshotError = ref<string | null>(null);
const capturedSnapshot = ref<AuditBeforeSnapshot | null>(null);
const snapshotDurationMs = ref<number | null>(null);

const runningDryRun = ref(false);
const dryRunOutcome = ref<{
  ok: boolean;
  error?: string;
  rowCount: number;
  affectedRows: number;
  elapsedMs: number;
  sandboxSql: string;
} | null>(null);

const savedEntryId = ref<string | null>(null);
const copiedCaptureRollback = ref(false);

const auditEntries = ref<AuditEntry[]>([]);
const searchQuery = ref("");
const filterMode = ref<"all" | "prod" | "preprod" | "rolled_back">("all");
const selectedEntryId = ref<string | null>(null);
const confirmRollbackId = ref<string | null>(null);
const executingRollback = ref(false);
const rollbackOutcome = ref<{ ok: boolean; message: string; elapsedMs?: number } | null>(null);
const copiedDetailAction = ref<"rollback" | "md" | "json" | null>(null);

let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

function scheduleCopyReset(fn: () => void) {
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(fn, 1800);
}

const resolvedConfig = computed(() => (props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined));
const resolvedConnectionName = computed(() => props.connectionName || resolvedConfig.value?.name || "Active Connection");
const resolvedDbType = computed(() => props.dbType || resolvedConfig.value?.db_type || "");
const resolvedDatabase = computed(() => props.database ?? resolvedConfig.value?.database ?? "");
const resolvedSchema = computed(() => props.schema ?? resolvedConfig.value?.default_schema);

const envInfo = computed(() => detectEnvTier(resolvedConnectionName.value, resolvedDbType.value));
const analysis = computed(() => analyzeWriteSql(editableSql.value));
const beforeSnapshotSql = computed(() => buildBeforeSnapshotSql(editableSql.value, 500, resolvedDbType.value));
const generatedRollbackSql = computed(() => generateAuditRollbackSql(editableSql.value, capturedSnapshot.value ?? undefined, pkColumnInput.value.trim() || undefined));

const canCaptureSnapshot = computed(() => Boolean(props.connectionId) && Boolean(beforeSnapshotSql.value) && !capturingSnapshot.value);

const canDryRun = computed(() => Boolean(props.connectionId) && Boolean(editableSql.value.trim()) && !runningDryRun.value);

const canSaveAudit = computed(() => Boolean(editableSql.value.trim()));

const filteredEntries = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return auditEntries.value.filter((entry) => {
    if (filterMode.value === "prod" && entry.envTier !== "prod") return false;
    if (filterMode.value === "preprod" && entry.envTier !== "preprod") return false;
    if (filterMode.value === "rolled_back" && entry.status !== "rolled_back") return false;

    if (!q) return true;
    const haystack = [entry.targetTable ?? "", entry.connectionName, entry.database, entry.schema ?? "", entry.statementKind, entry.status, entry.sql].join(" ").toLowerCase();
    return haystack.includes(q);
  });
});

const selectedEntry = computed<AuditEntry | null>(() => {
  if (filteredEntries.value.length === 0) return null;
  if (selectedEntryId.value) {
    const match = filteredEntries.value.find((e) => e.id === selectedEntryId.value);
    if (match) return match;
  }
  return filteredEntries.value[0] ?? null;
});

watch(open, (isOpen) => {
  if (!isOpen) return;
  editableSql.value = props.sql;
  capturedSnapshot.value = null;
  snapshotError.value = null;
  snapshotDurationMs.value = null;
  dryRunOutcome.value = null;
  savedEntryId.value = null;
  confirmRollbackId.value = null;
  rollbackOutcome.value = null;
  auditEntries.value = loadAuditEntries();
  if (auditEntries.value.length > 0) {
    selectedEntryId.value = auditEntries.value[0]!.id;
  }
});

watch(editableSql, () => {
  savedEntryId.value = null;
  dryRunOutcome.value = null;
});

watch(selectedEntryId, () => {
  confirmRollbackId.value = null;
  rollbackOutcome.value = null;
});

function envDotClass(tier: EnvTier): string {
  switch (tier) {
    case "prod":
      return "bg-red-500";
    case "preprod":
      return "bg-amber-500";
    default:
      return "bg-muted-foreground/50";
  }
}

function statusBadgeClass(status: AuditRollbackStatus): string {
  switch (status) {
    case "rolled_back":
      return "border-border bg-muted text-foreground";
    case "failed":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "executed":
      return "border-border bg-background text-foreground";
    default:
      return "border-border/70 bg-muted/40 text-muted-foreground";
  }
}

function statusLabel(status: AuditRollbackStatus): string {
  switch (status) {
    case "rolled_back":
      return "rolled back";
    default:
      return status;
  }
}

function formatCell(colName: string, value: unknown): string {
  if (maskPii.value) {
    return maskCellValue(colName, value);
  }
  if (value === null) return "NULL";
  if (value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}d ago`;
}

function hasExecutableSql(sql: string): boolean {
  return sql.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("--");
  });
}

async function executeTransactionalSql(options: { connectionId: string; sql: string; database?: string; schema?: string; catalog?: string }): Promise<{
  ok: boolean;
  rowCount: number;
  affectedRows: number;
  elapsedMs: number;
  error?: string;
}> {
  const startedAt = performance.now();
  const config = connectionStore.getConfig(options.connectionId);
  const database = options.database ?? config?.database ?? "";
  const schema = options.schema ?? config?.default_schema;

  try {
    if (!connectionStore.connectedIds.has(options.connectionId)) {
      await connectionStore.ensureConnected(options.connectionId, {
        activate: false,
        verifyHealth: false,
      });
    }

    const result = await api.executeQuery(options.connectionId, database, options.sql, schema, undefined, {
      maxRows: 500,
      catalog: options.catalog,
      timeoutSecs: 30,
    });

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (isQueryExecutionErrorResult(result)) {
      const msg = result.error ? formatError(result.error) : String(result.rows[0]?.[0] ?? "SQL execution failed");
      return { ok: false, rowCount: 0, affectedRows: 0, elapsedMs, error: msg };
    }

    return {
      ok: true,
      rowCount: result.rows.length,
      affectedRows: result.affected_rows ?? result.rows.length,
      elapsedMs,
    };
  } catch (error) {
    return {
      ok: false,
      rowCount: 0,
      affectedRows: 0,
      elapsedMs: Math.round(performance.now() - startedAt),
      error: formatError(error),
    };
  }
}

async function captureBeforeSnapshot() {
  if (!props.connectionId || !beforeSnapshotSql.value) return;
  capturingSnapshot.value = true;
  snapshotError.value = null;

  try {
    const outcome = await executeProReadOnlyQuery({
      connectionId: props.connectionId,
      sql: beforeSnapshotSql.value,
      database: resolvedDatabase.value,
      schema: resolvedSchema.value,
      catalog: props.catalog,
      maxRows: 500,
      timeoutSecs: 30,
      enforceReadOnly: true,
    });

    if (!outcome.ok || !outcome.result) {
      snapshotError.value = outcome.error ?? "Failed to capture before-snapshot.";
      return;
    }

    capturedSnapshot.value = {
      columns: [...outcome.result.columns],
      rows: outcome.result.rows.map((r) => [...r]),
    };
    snapshotDurationMs.value = outcome.elapsedMs;
  } finally {
    capturingSnapshot.value = false;
  }
}

async function runDryRunSandbox() {
  if (!props.connectionId || !editableSql.value.trim()) return;
  const sandboxSql = buildTransactionSandboxSql(editableSql.value, "preview");
  if (!sandboxSql) return;

  runningDryRun.value = true;
  dryRunOutcome.value = null;
  try {
    const res = await executeTransactionalSql({
      connectionId: props.connectionId,
      sql: sandboxSql,
      database: resolvedDatabase.value,
      schema: resolvedSchema.value,
      catalog: props.catalog,
    });
    dryRunOutcome.value = {
      ...res,
      sandboxSql,
    };
  } finally {
    runningDryRun.value = false;
  }
}

function saveToAuditLog() {
  if (!editableSql.value.trim()) return;
  const entry = recordAuditEntry({
    connectionId: props.connectionId ?? "",
    connectionName: resolvedConnectionName.value,
    database: resolvedDatabase.value,
    schema: resolvedSchema.value,
    dbType: resolvedDbType.value || undefined,
    envTier: envInfo.value.tier,
    statementKind: analysis.value.statementKind,
    sql: editableSql.value,
    targetTable: analysis.value.targetTable,
    affectedRows: capturedSnapshot.value?.rows.length ?? dryRunOutcome.value?.affectedRows ?? 0,
    durationMs: dryRunOutcome.value?.elapsedMs ?? snapshotDurationMs.value ?? undefined,
    beforeSnapshot: capturedSnapshot.value ?? undefined,
    rollbackSql: generatedRollbackSql.value,
    status: "captured",
  });

  auditEntries.value = loadAuditEntries();
  selectedEntryId.value = entry.id;
  savedEntryId.value = entry.id;
}

async function copyCaptureRollbackSql() {
  if (!generatedRollbackSql.value) return;
  await copyToClipboard(generatedRollbackSql.value);
  copiedCaptureRollback.value = true;
  scheduleCopyReset(() => {
    copiedCaptureRollback.value = false;
  });
}

async function executeSelectedRollback(entry: AuditEntry) {
  if (!entry.connectionId || !hasExecutableSql(entry.rollbackSql)) return;
  executingRollback.value = true;
  rollbackOutcome.value = null;

  try {
    const res = await executeTransactionalSql({
      connectionId: entry.connectionId,
      sql: entry.rollbackSql,
      database: entry.database,
      schema: entry.schema,
    });

    if (res.ok) {
      markAuditEntryRolledBack(entry.id, "rolled_back");
      auditEntries.value = loadAuditEntries();
      confirmRollbackId.value = null;
      rollbackOutcome.value = {
        ok: true,
        message: `Rollback executed cleanly (${res.affectedRows} row(s) affected, ${res.elapsedMs}ms).`,
        elapsedMs: res.elapsedMs,
      };
    } else {
      markAuditEntryRolledBack(entry.id, "failed", res.error);
      auditEntries.value = loadAuditEntries();
      confirmRollbackId.value = null;
      rollbackOutcome.value = {
        ok: false,
        message: res.error ?? "Rollback execution failed.",
        elapsedMs: res.elapsedMs,
      };
    }
  } finally {
    executingRollback.value = false;
  }
}

async function copyDetailRollback(entry: AuditEntry) {
  await copyToClipboard(entry.rollbackSql);
  copiedDetailAction.value = "rollback";
  scheduleCopyReset(() => {
    copiedDetailAction.value = null;
  });
}

async function exportEntryMarkdown(entry: AuditEntry) {
  const md = formatAuditEvidenceMarkdown(entry, { maskPii: maskPii.value });
  await copyToClipboard(md);
  copiedDetailAction.value = "md";
  scheduleCopyReset(() => {
    copiedDetailAction.value = null;
  });
}

async function exportEntryJson(entry: AuditEntry) {
  const json = formatAuditEvidenceJson(entry, { maskPii: maskPii.value });
  await copyToClipboard(json);
  copiedDetailAction.value = "json";
  scheduleCopyReset(() => {
    copiedDetailAction.value = null;
  });
}

function removeEntry(id: string) {
  auditEntries.value = deleteAuditEntry(id);
  if (selectedEntryId.value === id) {
    selectedEntryId.value = auditEntries.value[0]?.id ?? null;
  }
}

function clearAllEntries() {
  clearAuditEntries();
  auditEntries.value = [];
  selectedEntryId.value = null;
  confirmRollbackId.value = null;
  rollbackOutcome.value = null;
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[88vh] w-full flex-col gap-3 overflow-hidden border border-border bg-popover p-4 text-popover-foreground sm:max-w-5xl">
      <DialogHeader class="shrink-0 pr-6">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <DialogTitle class="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <ShieldAlert class="h-4 w-4 text-muted-foreground" />
            <span>Change Safety &amp; Audit Rollback</span>
            <span class="inline-flex items-center gap-1.5 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-normal text-foreground">
              <span class="h-1.5 w-1.5 rounded-full" :class="envDotClass(envInfo.tier)" />
              <span class="lowercase">{{ envInfo.label }}</span>
            </span>
          </DialogTitle>
        </div>
        <DialogDescription class="text-xs text-muted-foreground"> Capture pre-change snapshots, verify DML in a rolled-back transaction sandbox, and generate inverse rollback SQL. </DialogDescription>
      </DialogHeader>

      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-y border-border py-2">
        <Tabs v-model="activeTab">
          <TabsList class="h-8">
            <TabsTrigger value="capture" class="px-2.5 text-xs"> Safe Capture &amp; Sandbox </TabsTrigger>
            <TabsTrigger value="trail" class="gap-1.5 px-2.5 text-xs">
              <span>Audit Trail &amp; Rollback</span>
              <span class="rounded border border-border/80 bg-background/80 px-1 py-0 font-mono text-[10px] leading-4 text-muted-foreground tabular-nums">
                {{ auditEntries.length }}
              </span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div class="flex items-center gap-2">
          <Switch id="audit-rollback-mask-pii" v-model="maskPii" />
          <Label for="audit-rollback-mask-pii" class="text-xs text-muted-foreground">Mask PII</Label>
        </div>
      </div>

      <div v-if="activeTab === 'capture'" class="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs">
          <div class="flex flex-wrap items-center gap-2">
            <span class="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
              {{ analysis.statementKind }}
            </span>
            <span v-if="analysis.targetTable" class="font-mono text-xs text-foreground">
              {{ analysis.targetTable }}
            </span>
            <span v-else class="text-muted-foreground">No target table detected</span>
            <span v-if="resolvedConnectionName" class="text-muted-foreground">
              · {{ resolvedConnectionName }}<template v-if="resolvedDatabase"> / {{ resolvedDatabase }}</template>
            </span>
          </div>

          <div class="flex items-center gap-2">
            <Label for="audit-pk-col" class="text-[11px] text-muted-foreground">Key Col</Label>
            <Input id="audit-pk-col" v-model="pkColumnInput" placeholder="id (auto)" class="h-6 w-28 font-mono text-[11px]" />
          </div>
        </div>

        <div v-if="analysis.isUnboundedWrite" class="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
          <span> Unbounded write detected ({{ analysis.statementKind === "DDL" ? "TRUNCATE" : "missing WHERE clause" }}). Capture a snapshot or narrow scope before executing. </span>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <Label for="audit-capture-sql" class="text-xs font-medium text-foreground">Target SQL</Label>
            <span v-if="!connectionId" class="text-[11px] text-muted-foreground"> Connect a database tab to run live capture &amp; dry-run </span>
          </div>
          <textarea
            id="audit-capture-sql"
            v-model="editableSql"
            rows="4"
            spellcheck="false"
            placeholder="Paste or edit UPDATE / DELETE / DDL statement..."
            class="dbx-data-grid-value-font w-full rounded-md border border-input bg-muted/20 p-2.5 font-mono text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        </div>

        <section class="space-y-2 rounded-md border border-border bg-background p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="space-y-0.5">
              <div class="flex items-center gap-2 text-xs font-medium text-foreground">
                <span>Step 1 · Before-Snapshot</span>
                <span v-if="capturedSnapshot" class="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-normal text-foreground tabular-nums">
                  {{ capturedSnapshot.rows.length }} row(s)
                  <template v-if="snapshotDurationMs !== null"> · {{ snapshotDurationMs }}ms</template>
                </span>
              </div>
              <p v-if="beforeSnapshotSql" class="truncate font-mono text-[11px] text-muted-foreground" :title="beforeSnapshotSql">
                {{ beforeSnapshotSql }}
              </p>
              <p v-else class="text-[11px] text-muted-foreground">Snapshot capture applies to UPDATE and DELETE statements with an identifiable table.</p>
            </div>

            <Button variant="outline" size="sm" :disabled="!canCaptureSnapshot" @click="captureBeforeSnapshot">
              <Loader2 v-if="capturingSnapshot" class="h-3.5 w-3.5 animate-spin" />
              <Camera v-else class="h-3.5 w-3.5" />
              {{ capturingSnapshot ? "Capturing..." : "Capture Before-Snapshot" }}
            </Button>
          </div>

          <div v-if="snapshotError" class="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {{ snapshotError }}
          </div>

          <div v-if="capturedSnapshot" class="max-h-44 overflow-auto rounded-md border border-border bg-background">
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-0 z-10 border-b border-border bg-muted/60">
                <tr class="text-[11px] font-medium text-muted-foreground">
                  <th class="border-r border-border/60 px-2 py-1 font-mono">#</th>
                  <th v-for="col in capturedSnapshot.columns" :key="col" class="border-r border-border/60 px-2 py-1 font-mono last:border-r-0">
                    {{ col }}
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border">
                <tr v-if="capturedSnapshot.rows.length === 0">
                  <td :colspan="Math.max(1, capturedSnapshot.columns.length + 1)" class="px-3 py-3 text-center text-xs text-muted-foreground">0 matching rows returned for before-snapshot.</td>
                </tr>
                <tr v-for="(row, rIdx) in capturedSnapshot.rows.slice(0, 10)" :key="rIdx" class="hover:bg-muted/30">
                  <td class="border-r border-border/50 px-2 py-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                    {{ rIdx + 1 }}
                  </td>
                  <td v-for="(col, cIdx) in capturedSnapshot.columns" :key="col" class="max-w-44 truncate border-r border-border/50 px-2 py-1 font-mono text-[11px] tabular-nums last:border-r-0" :title="formatCell(col, row[cIdx])">
                    {{ formatCell(col, row[cIdx]) }}
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="capturedSnapshot.rows.length > 10" class="border-t border-border bg-muted/20 px-2.5 py-1 text-[11px] text-muted-foreground tabular-nums">Previewing first 10 of {{ capturedSnapshot.rows.length }} captured rows.</div>
          </div>
        </section>

        <section class="space-y-2 rounded-md border border-border bg-background p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-xs font-medium text-foreground">
              <span>Step 2 · Generated Inverse Rollback SQL</span>
              <span class="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
                {{ capturedSnapshot ? `${capturedSnapshot.rows.length} row(s) inverse` : "template" }}
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
              <Button variant="outline" size="xs" :disabled="!generatedRollbackSql" @click="copyCaptureRollbackSql">
                <Check v-if="copiedCaptureRollback" class="h-3 w-3" />
                <Copy v-else class="h-3 w-3" />
                {{ copiedCaptureRollback ? "Copied" : "Copy Rollback SQL" }}
              </Button>
              <Button variant="outline" size="xs" :disabled="!canSaveAudit" @click="saveToAuditLog">
                <Check v-if="savedEntryId" class="h-3 w-3" />
                <Save v-else class="h-3 w-3" />
                {{ savedEntryId ? "Saved to Log" : "Save to Audit Log" }}
              </Button>
              <Button size="xs" :disabled="!canDryRun" @click="runDryRunSandbox">
                <Loader2 v-if="runningDryRun" class="h-3 w-3 animate-spin" />
                <Play v-else class="h-3 w-3" />
                {{ runningDryRun ? "Running..." : "Dry-Run (BEGIN…ROLLBACK)" }}
              </Button>
            </div>
          </div>

          <pre class="max-h-44 overflow-auto rounded-md border border-border bg-muted/20 p-2.5 font-mono text-xs leading-relaxed text-foreground">{{ generatedRollbackSql }}</pre>

          <div v-if="dryRunOutcome" class="rounded-md border px-3 py-2 text-xs" :class="dryRunOutcome.ok ? 'border-border bg-muted/30 text-foreground' : 'border-destructive/40 bg-destructive/10 text-destructive'">
            <div class="flex flex-wrap items-center justify-between gap-2 font-medium">
              <span>
                {{ dryRunOutcome.ok ? "Dry-Run passed and rolled back cleanly (zero rows committed)" : "Dry-Run failed (rolled back)" }}
              </span>
              <span class="font-mono text-[11px] tabular-nums"> {{ dryRunOutcome.affectedRows }} affected · {{ dryRunOutcome.elapsedMs }}ms </span>
            </div>
            <p v-if="dryRunOutcome.error" class="mt-1 font-mono text-[11px]">
              {{ dryRunOutcome.error }}
            </p>
          </div>
        </section>
      </div>

      <div v-else class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div class="flex flex-1 items-center gap-2">
            <Input v-model="searchQuery" placeholder="Search table, connection, SQL..." aria-label="Search audit entries" class="h-7 max-w-xs text-xs" />
            <div class="flex items-center gap-1 rounded-md border border-border bg-muted/30 p-0.5 text-[11px]">
              <button
                v-for="opt in [
                  { value: 'all', label: 'All' },
                  { value: 'prod', label: 'Prod' },
                  { value: 'preprod', label: 'Preprod' },
                  { value: 'rolled_back', label: 'Rolled Back' },
                ] as const"
                :key="opt.value"
                type="button"
                class="rounded px-2 py-0.5 transition-colors"
                :class="filterMode === opt.value ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
                @click="filterMode = opt.value"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <Button v-if="auditEntries.length > 0" variant="ghost" size="xs" class="text-muted-foreground hover:text-foreground" @click="clearAllEntries">
            <Trash2 class="h-3 w-3" />
            Clear All
          </Button>
        </div>

        <div v-if="filteredEntries.length === 0" class="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-md border border-border bg-muted/10 p-8 text-center text-xs text-muted-foreground">
          <History class="h-5 w-5 text-muted-foreground/70" />
          <p class="font-medium text-foreground">No audit entries match the current filter</p>
          <p>Capture a before-snapshot in Safe Capture &amp; Sandbox and save it to build your rollback trail.</p>
        </div>

        <div v-else class="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-[270px_minmax(0,1fr)]">
          <div class="min-h-0 overflow-y-auto rounded-md border border-border bg-background divide-y divide-border">
            <button
              v-for="entry in filteredEntries"
              :key="entry.id"
              type="button"
              class="flex w-full flex-col gap-1 px-2.5 py-2 text-left text-xs transition-colors outline-none"
              :class="selectedEntry?.id === entry.id ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/40'"
              @click="selectedEntryId = entry.id"
            >
              <div class="flex items-center justify-between gap-1.5">
                <div class="flex min-w-0 items-center gap-1.5">
                  <span class="shrink-0 rounded border border-border bg-background px-1 py-0 font-mono text-[10px] font-medium">
                    {{ entry.statementKind }}
                  </span>
                  <span class="truncate font-mono text-[11px] font-medium">
                    {{ entry.targetTable || entry.sql.slice(0, 32) }}
                  </span>
                </div>
                <span class="shrink-0 rounded border px-1 py-0 text-[10px]" :class="statusBadgeClass(entry.status)">
                  {{ statusLabel(entry.status) }}
                </span>
              </div>

              <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span class="inline-flex min-w-0 items-center gap-1.5 truncate">
                  <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="envDotClass(entry.envTier)" />
                  <span class="truncate">{{ entry.connectionName }}</span>
                </span>
                <span class="shrink-0 tabular-nums"> {{ entry.affectedRows }}r · {{ formatRelativeTime(entry.createdAt) }} </span>
              </div>
            </button>
          </div>

          <div v-if="selectedEntry" class="flex min-h-0 flex-col gap-2.5 overflow-y-auto rounded-md border border-border bg-background p-3">
            <div class="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-2">
              <div class="space-y-0.5 text-xs">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="h-1.5 w-1.5 rounded-full" :class="envDotClass(selectedEntry.envTier)" />
                  <span class="font-medium text-foreground">{{ selectedEntry.connectionName }}</span>
                  <span v-if="selectedEntry.database" class="font-mono text-[11px] text-muted-foreground">
                    {{ selectedEntry.database }}<template v-if="selectedEntry.schema">.{{ selectedEntry.schema }}</template>
                  </span>
                  <span class="rounded border px-1.5 py-0 text-[10px]" :class="statusBadgeClass(selectedEntry.status)">
                    {{ statusLabel(selectedEntry.status) }}
                  </span>
                </div>
                <div class="text-[11px] text-muted-foreground tabular-nums">
                  {{ new Date(selectedEntry.createdAt).toLocaleString() }} · {{ selectedEntry.affectedRows }} affected row(s)
                  <template v-if="selectedEntry.rollbackExecutedAt"> · Rolled back {{ formatRelativeTime(selectedEntry.rollbackExecutedAt) }} </template>
                </div>
              </div>

              <Button variant="ghost" size="icon-xs" title="Remove audit entry" @click="removeEntry(selectedEntry.id)">
                <Trash2 class="h-3.5 w-3.5 text-muted-foreground" />
              </Button>
            </div>

            <div class="space-y-1">
              <div class="text-[11px] font-medium text-muted-foreground">Original SQL</div>
              <pre class="max-h-28 overflow-auto rounded border border-border bg-muted/20 p-2 font-mono text-[11px] text-foreground">{{ selectedEntry.sql }}</pre>
            </div>

            <div class="space-y-1">
              <div class="text-[11px] font-medium text-muted-foreground">Generated Rollback SQL</div>
              <pre class="max-h-36 overflow-auto rounded border border-border bg-muted/20 p-2 font-mono text-[11px] text-foreground">{{ selectedEntry.rollbackSql }}</pre>
            </div>

            <div v-if="selectedEntry.beforeSnapshot && selectedEntry.beforeSnapshot.columns.length > 0" class="space-y-1">
              <div class="text-[11px] font-medium text-muted-foreground tabular-nums">Before-Snapshot ({{ selectedEntry.beforeSnapshot.rows.length }} row(s) · showing up to 10)</div>
              <div class="max-h-36 overflow-auto rounded border border-border">
                <table class="w-full border-collapse text-left text-[11px]">
                  <thead class="sticky top-0 border-b border-border bg-muted/60">
                    <tr class="font-medium text-muted-foreground">
                      <th v-for="col in selectedEntry.beforeSnapshot.columns" :key="col" class="border-r border-border/60 px-2 py-1 font-mono last:border-r-0">
                        {{ col }}
                      </th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    <tr v-for="(row, rIdx) in selectedEntry.beforeSnapshot.rows.slice(0, 10)" :key="rIdx">
                      <td v-for="(col, cIdx) in selectedEntry.beforeSnapshot.columns" :key="col" class="max-w-40 truncate border-r border-border/50 px-2 py-1 font-mono tabular-nums last:border-r-0" :title="formatCell(col, row[cIdx])">
                        {{ formatCell(col, row[cIdx]) }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div v-if="rollbackOutcome" class="rounded border px-2.5 py-1.5 text-xs" :class="rollbackOutcome.ok ? 'border-border bg-muted/30 text-foreground' : 'border-destructive/40 bg-destructive/10 text-destructive'">
              {{ rollbackOutcome.message }}
            </div>

            <div class="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
              <div class="flex flex-wrap items-center gap-1.5">
                <template v-if="confirmRollbackId === selectedEntry.id">
                  <Button variant="destructive" size="xs" :disabled="executingRollback" @click="executeSelectedRollback(selectedEntry)">
                    <Loader2 v-if="executingRollback" class="h-3 w-3 animate-spin" />
                    <RotateCcw v-else class="h-3 w-3" />
                    {{ executingRollback ? "Rolling back..." : "Confirm Rollback" }}
                  </Button>
                  <Button variant="ghost" size="xs" :disabled="executingRollback" @click="confirmRollbackId = null"> Cancel </Button>
                </template>
                <Button
                  v-else
                  variant="outline"
                  size="xs"
                  :disabled="!selectedEntry.connectionId || !hasExecutableSql(selectedEntry.rollbackSql)"
                  :title="!selectedEntry.connectionId ? 'No connection attached to this entry' : !hasExecutableSql(selectedEntry.rollbackSql) ? 'Rollback SQL is a comment-only template' : 'Execute rollback SQL against target connection'"
                  @click="confirmRollbackId = selectedEntry.id"
                >
                  <RotateCcw class="h-3 w-3" />
                  Execute Rollback
                </Button>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                <Button variant="outline" size="xs" @click="copyDetailRollback(selectedEntry)">
                  <Check v-if="copiedDetailAction === 'rollback'" class="h-3 w-3" />
                  <Copy v-else class="h-3 w-3" />
                  {{ copiedDetailAction === "rollback" ? "Copied" : "Copy Rollback" }}
                </Button>
                <Button variant="outline" size="xs" @click="exportEntryMarkdown(selectedEntry)">
                  <Check v-if="copiedDetailAction === 'md'" class="h-3 w-3" />
                  <FileCode2 v-else class="h-3 w-3" />
                  {{ copiedDetailAction === "md" ? "Copied MD" : "Export MD" }}
                </Button>
                <Button variant="outline" size="xs" @click="exportEntryJson(selectedEntry)">
                  <Check v-if="copiedDetailAction === 'json'" class="h-3 w-3" />
                  <FileJson v-else class="h-3 w-3" />
                  {{ copiedDetailAction === "json" ? "Copied JSON" : "Export JSON" }}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
