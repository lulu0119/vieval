import type { ComparisonRun } from '../../src/shared/compare'
import type { ExternalLogsResponse, JsonlPage, LogsResponse, RunEvent } from '../../src/shared/contract'
import type { StaticReport } from '../../src/shared/staticReport'

import { buildMatrix, compareAttempts, compareExperiments, compareRuns } from '../../src/shared/compare'
import { buildTaskNodes, createRunReducer } from '../../src/shared/reduce'
import { fileKey, projectionKey } from '../../src/shared/staticReport'
import { ApiError } from './apiError'

/**
 * Reads an exported website with the same API projections and comparison rules as the live viewer.
 *
 * Use when:
 * - index.html identifies a static export; every URL remains relative to its hosting subdirectory
 *
 * Expects:
 * - HTTP hosting of the unmodified export directory
 *
 * Returns:
 * - cached projections; run event logs load only when a comparison needs them
 */
export function createStaticReportReader(base: URL, fetchFile: typeof fetch = fetch) {
  const cache = new Map<string, Promise<unknown>>()
  let manifest: StaticReport | undefined
  async function json<T>(path: string): Promise<T> {
    let pending = cache.get(path)
    if (pending == null) {
      pending = fetchFile(new URL(path, base)).then(async (response) => {
        if (!response.ok)
          throw new ApiError(response.status, `Cannot read exported report file: ${path}`)
        return response.json()
      }).catch((error) => {
        cache.delete(path)
        throw error
      })
      cache.set(path, pending)
    }
    return await pending as T
  }
  async function load(): Promise<StaticReport> {
    manifest ??= await json<StaticReport>('report.json')
    if (manifest.schemaVersion !== 1)
      throw new ApiError(422, 'Unsupported static report format. Use the viewer assets included with the export.')
    return manifest
  }
  async function comparisonRuns(keys?: string[]): Promise<ComparisonRun[]> {
    const report = await load()
    const selected = keys == null
      ? report.runs
      : keys.map((key) => {
          const run = report.runs.find(run => run.item.runKey === key)
          if (run == null)
            throw new ApiError(404, `Run "${key}" was not included in this export.`)
          return run
        })
    return Promise.all(selected.map(async (run) => {
      const reduced = createRunReducer()
      for (const event of await json<RunEvent[]>(run.events))
        reduced.apply(event)
      return { item: run.item, reducer: () => reduced }
    }))
  }

  async function read<T>(path: string, query: Record<string, number | string | undefined> = {}): Promise<T> {
    const report = await load()
    if (path === 'runs')
      return report.runs.map(run => run.item) as T
    const runMatch = /^runs\/([^/]+)$/.exec(path)
    if (runMatch != null) {
      const run = report.runs.find(run => run.item.runKey === decodeURIComponent(runMatch[1]))
      if (run == null)
        throw new ApiError(404, 'Run was not included in this export.')
      return run.item as T
    }
    if (path === 'matrix' || path.startsWith('compare/')) {
      const runs = await comparisonRuns(path === 'compare/runs' ? String(query.runs ?? '').split(',').filter(Boolean) : undefined)
      const filter = { experiment: String(query.experiment ?? ''), project: String(query.project ?? ''), workspace: String(query.workspace ?? '') }
      if (path === 'compare/runs')
        return compareRuns(runs) as T
      if (path === 'compare/experiments')
        return compareExperiments(runs, filter) as T
      if (path === 'compare/attempts')
        return compareAttempts(runs, filter) as T
      return buildMatrix(runs.filter(run =>
        (!query.workspace || run.item.workspaceId === query.workspace)
        && (!query.project || run.item.projectSegment === query.project || run.item.projectIds.includes(String(query.project)))
        && (!query.experiment || run.item.experimentId === query.experiment))
        .map(run => ({ item: run.item, scoreDefinitions: run.reducer().scoreDefinitions, tasks: buildTaskNodes(run.reducer(), () => 0) }))) as T
    }
    if (path.endsWith('/preview'))
      throw new ApiError(415, 'Image placeholders are not included in this export.')
    const reference = report.responses[projectionKey(path, path.endsWith('/logs') ? {} : query)]
    if (reference == null)
      throw new ApiError(404, 'This view was not included in the exported report.')
    if (reference.status >= 400) {
      const value = await json<{ message?: string }>(reference.path)
      throw new ApiError(reference.status, value.message ?? 'This view was unavailable when the report was exported.')
    }
    if (/^runs\/[^/]+\/logs$/.test(path) || path.endsWith('/case/external-logs')) {
      const response = await json<ExternalLogsResponse | LogsResponse>(reference.path)
      const lines = 'correlation' in response
        ? response.lines
        : response.lines.filter(line =>
            (query.taskId == null || line.taskId === query.taskId)
            && (query.caseId == null || line.caseId === query.caseId)
            && (query.stream == null || line.stream === query.stream))
      const offset = Number(query.offset ?? 0)
      const limit = Number(query.limit ?? 500)
      const next = offset + limit
      return { ...response, lines: lines.slice(offset, next), nextOffset: next < lines.length ? next : null, total: lines.length } as T
    }
    return json<T>(reference.path)
  }

  /** Call after a projection loaded its manifest; file identities resolve to immutable copied bytes. */
  function rawUrl(runKey: string, path: string, linkId?: string): string {
    const file = manifest?.files[fileKey(runKey, path, linkId)]
    if (file == null)
      throw new ApiError(404, 'File was not included in this export.')
    return new URL(file.path, base).href
  }

  async function jsonl(runKey: string, path: string, linkId: string | undefined, offset: number, limit: number): Promise<JsonlPage> {
    await load()
    const response = await fetchFile(rawUrl(runKey, path, linkId))
    if (!response.ok)
      throw new ApiError(response.status, 'Cannot read exported JSONL file.')
    const text = await response.text()
    const lines = text.split('\n')
    const partialTail = lines.pop() !== ''
    const rows = lines.slice(offset, offset + limit).map((line) => {
      try {
        return JSON.parse(line) as unknown
      }
      catch {
        return { $error: 'Invalid JSON', $raw: line }
      }
    })
    return { limit, offset, partialTail, rows, totalLines: lines.length }
  }
  return { jsonl, rawUrl, read }
}
