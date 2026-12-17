import { reactive } from "vue";
import type { ResultSnapshot } from "./snapshotDiff";

const pinnedSnapshots = reactive(new Map<string, ResultSnapshot>());

export function resolveSnapshotScopeKey(tabId?: string, cacheKey?: string): string {
  return tabId?.trim() || cacheKey?.trim() || "default";
}

export function getPinnedSnapshot(scopeKey: string): ResultSnapshot | null {
  return pinnedSnapshots.get(scopeKey) ?? null;
}

export function setPinnedSnapshot(scopeKey: string, snapshot: ResultSnapshot): void {
  pinnedSnapshots.set(scopeKey, snapshot);
}

export function clearPinnedSnapshot(scopeKey: string): void {
  pinnedSnapshots.delete(scopeKey);
}
