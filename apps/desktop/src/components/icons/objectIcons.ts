import { Braces, Clock, Database, DatabasePlus, Eye, FileCode, FolderClosed, Layers, Link2, ListTree, Package, ScrollText, Table, Zap } from "@lucide/vue";

export const objectIcons = {
  DATABASE: { icon: Database, colorClass: "text-sky-600/80 dark:text-sky-400/75" },
  TABLE: { icon: Table, colorClass: "text-emerald-600/80 dark:text-emerald-400/75" },
  VIEW: { icon: Eye, colorClass: "text-indigo-600/80 dark:text-indigo-400/75" },
  MATERIALIZED_VIEW: { icon: Eye, colorClass: "text-indigo-500/75 dark:text-indigo-300/75" },
  PROCEDURE: { icon: ScrollText, colorClass: "text-blue-600/75 dark:text-blue-400/75" },
  FUNCTION: { icon: Braces, colorClass: "text-amber-600/75 dark:text-amber-400/75" },
  TRIGGER: { icon: Zap, colorClass: "text-orange-600/75 dark:text-orange-400/75" },
  SEQUENCE: { icon: ListTree, colorClass: "text-teal-600/75 dark:text-teal-400/75" },
  EVENT: { icon: Clock, colorClass: "text-amber-600/70 dark:text-amber-300/70" },
  PACKAGE: { icon: Package, colorClass: "text-cyan-600/75 dark:text-cyan-400/75" },
  PACKAGE_BODY: { icon: FileCode, colorClass: "text-cyan-600/65 dark:text-cyan-400/65" },
  SYNONYM: { icon: Link2, colorClass: "text-sky-600/70 dark:text-sky-400/70" },
  SCHEMA: { icon: FolderClosed, colorClass: "text-zinc-500 dark:text-zinc-400" },
  CATALOG: { icon: Layers, colorClass: "text-slate-500 dark:text-slate-400" },
  NEW_DATABASE: { icon: DatabasePlus, colorClass: "text-sky-600/80 dark:text-sky-400/75" },
} as const;

export type ObjectIconKind = keyof typeof objectIcons;
