import type { RunListItem } from './contract'

/** A frozen viewer website, served over ordinary HTTP without a Vieval server. */
export interface StaticReport {
  /** ISO timestamp at which the selected reports were frozen. */
  createdAt: string
  /** Copied artifact and evidence bytes, indexed by their original viewer identity. */
  files: Record<string, { path: string, size: number }>
  /** Files deliberately omitted or unavailable when the export was created. */
  omitted: { path: string, reason: string, runKey: string }[]
  /** Materialized viewer projections, indexed by route and case/task scope. */
  responses: Record<string, { path: string, status: number }>
  /** Exact runs included in this publication; events load only for comparisons. */
  runs: { events: string, item: RunListItem }[]
  /** Export format version; the accompanying viewer assets implement this format. */
  schemaVersion: 1
}

/** Identifies file bytes without putting encoded case IDs or workstation paths in output filenames. */
export function fileKey(runKey: string, path: string, linkId?: string): string {
  return JSON.stringify([runKey, linkId ?? '', path])
}

/**
 * Identifies a materialized projection independently of query parameter order.
 * Pagination is applied by the reader after loading the frozen projection.
 */
export function projectionKey(path: string, query: Record<string, number | string | undefined> = {}): string {
  return JSON.stringify([path, Object.entries(query)
    .filter(([key, value]) => ['caseId', 'taskId'].includes(key) && value != null && value !== '')
    .sort(([left], [right]) => left.localeCompare(right))])
}
