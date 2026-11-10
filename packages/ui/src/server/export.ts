import type { ExportReportOptions, ExportReportResult } from 'vieval/cli'

import type { ArtifactDescriptor, CaseDetail, EvidenceLink, ExternalLogsResponse, FileTreeResponse, TreeResponse } from '../shared/contract'
import type { StaticReport } from '../shared/staticReport'

import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fileKey, projectionKey } from '../shared/staticReport'
import { createViewerApp } from './app'
import { createEvidenceService } from './evidence'
import { isAllowedPath, isInside } from './files'
import { createRunStore, toRunListItem } from './store'
import { buildSnapshot, listArtifacts } from './views'

/**
 * Exports finished reports and the existing viewer as a portable, read-only website.
 *
 * Use when:
 * - reports must be browsed on an HTTP static host, including under a project subdirectory
 *
 * Expects:
 * - an output directory that does not exist and does not overlap the source roots
 * - the viewer's matching frontend build next to this module
 *
 * Returns:
 * - the publication directory, exact run keys, and unavailable/omitted file inventory
 */
export async function exportReport(options: ExportReportOptions): Promise<ExportReportResult> {
  const output = resolve(options.output)
  const reportRoots = options.reportRoots.map(root => resolve(root))
  const clientDirectory = options.clientDirectory ?? join(dirname(fileURLToPath(import.meta.url)), 'client')
  const roots = [...reportRoots, ...(options.evidenceRoots ?? []).map(root => resolve(root)), resolve(clientDirectory)]
  const destination = (await isAllowedPath([], output)).realPath
  const sourceRoots = await Promise.all(roots.map(async root => (await isAllowedPath([], root)).realPath))
  if (sourceRoots.some(root => isInside(root, destination) || isInside(destination, root)))
    throw new Error('Export output must not overlap report, evidence, or viewer source directories.')
  const html = await readFile(join(clientDirectory, 'index.html'), 'utf8')
  const at = Date.now()
  const store = createRunStore({ reportRoots })
  try {
    const available = await store.list()
    const selected = options.runKeys?.length
      ? [...new Set(options.runKeys)].map((key) => {
          const handle = available.find(run => run.runKey === key)
          if (handle == null)
            throw new Error(`Run "${key}" not found.`)
          if (['running', 'stale', 'unsupported'].includes(handle.state(at)))
            throw new Error(`Run "${key}" is not a supported finished report.`)
          return handle
        })
      : available.filter(handle => !['running', 'stale', 'unsupported'].includes(handle.state(at)))
    if (selected.length === 0)
      throw new Error('No supported finished reports to export.')

    // Freeze the registry: later API projections cannot discover another run or refresh a file mid-export.
    const frozenStore = { ...store, get: async (key: string) => selected.find(handle => handle.runKey === key), list: async () => selected }
    const evidence = createEvidenceService({ evidenceRoots: [...reportRoots.map(root => dirname(root)), ...(options.evidenceRoots ?? [])], logDirectories: options.includeEvidence ? reportRoots.map(root => join(dirname(root), 'logs')) : [] })
    if (options.includeEvidence) {
      for (const handle of selected) {
        for (const link of await evidence.links(handle.reducer(), {})) {
          if (!link.allowed || !link.exists)
            continue
          const source = await evidence.find(handle.reducer(), link.id)
          if (isInside(source.realPath, destination) || isInside(destination, source.realPath))
            throw new Error('Export output must not overlap linked evidence.')
        }
      }
    }
    const app = createViewerApp({ evidence, mode: 'static', now: () => at, store: frozenStore })
    const manifest: StaticReport = { createdAt: new Date(at).toISOString(), files: {}, omitted: [], responses: {}, runs: [], schemaVersion: 1 }
    // mkdir is deliberately exclusive: exporting never overwrites an existing publication or source directory.
    await mkdir(dirname(output), { recursive: true })
    await mkdir(output)
    await cp(clientDirectory, output, { recursive: true })
    await mkdir(join(output, 'data'))
    await mkdir(join(output, 'files'))

    async function saveJson(value: unknown): Promise<string> {
      const text = JSON.stringify(value)
      const path = `data/${createHash('sha256').update(text).digest('hex')}.json`
      await writeFile(join(output, path), text)
      return path
    }

    async function request(path: string, query: Record<string, number | string | undefined> = {}): Promise<Response> {
      const url = new URL(`http://export.local/api/${path}`)
      for (const [key, value] of Object.entries(query)) {
        if (value != null)
          url.searchParams.set(key, String(value))
      }
      return app.fetch(new Request(url))
    }

    // Static hosts do not provide the viewer's sandbox response headers. Active documents are downloadable bytes,
    // never same-origin HTML/SVG pages; the corresponding descriptors use the existing binary preview.
    function portableArtifact<T extends { contentType: string, previewKind?: string }>(entry: T): T {
      return entry.previewKind === 'html' || entry.contentType === 'image/svg+xml' ? { ...entry, previewKind: 'binary' } : entry
    }

    async function capture(path: string, query: Record<string, number | string | undefined> = {}): Promise<void> {
      const response = await request(path, query)
      if (response.status >= 500)
        throw new Error(`Cannot export ${path}: ${await response.text()}`)
      let value: unknown = await response.json()
      if (response.ok) {
        const runKey = decodeURIComponent(path.split('/')[1])
        const artifacts = (entries: ArtifactDescriptor[]) => entries.filter(entry => manifest.files[fileKey(runKey, entry.path)] != null).map(portableArtifact)
        const links = (entries: EvidenceLink[]) => entries.map(link => ({ ...link, allowed: Boolean(options.includeEvidence && link.allowed && link.exists), path: `evidence/${link.id}`, ...(!options.includeEvidence ? { reason: 'External evidence was not included in this export.' } : {}) }))
        if (path.endsWith('/case')) {
          const detail = value as CaseDetail
          value = { ...detail, artifacts: artifacts(detail.artifacts), evidence: links(detail.evidence) }
        }
        else if (path.endsWith('/artifacts')) {
          value = artifacts(value as ArtifactDescriptor[])
        }
        else if (path.endsWith('/evidence')) {
          value = links(value as EvidenceLink[])
        }
        else if (path.endsWith('/tree')) {
          const tree = value as FileTreeResponse
          value = { ...tree, entries: tree.entries.map(portableArtifact) }
        }
      }
      manifest.responses[projectionKey(path, query)] = { path: await saveJson(value), status: response.status }
    }

    async function copyFile(runKey: string, path: string, linkId?: string): Promise<void> {
      const key = fileKey(runKey, path, linkId)
      if (manifest.files[key] != null)
        return
      const route = `runs/${encodeURIComponent(runKey)}/${linkId == null ? 'artifacts' : `evidence/${encodeURIComponent(linkId)}`}/raw`
      const response = await request(route, { path })
      if (!response.ok) {
        manifest.omitted.push({ path, reason: `File unavailable (${response.status}).`, runKey })
        return
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      const extension = extname(path).toLowerCase()
      const safeExtension = ['.avif', '.csv', '.gif', '.jpeg', '.jpg', '.json', '.jsonl', '.md', '.mp3', '.mp4', '.ogg', '.pdf', '.png', '.toml', '.txt', '.wav', '.webm', '.webp', '.yaml', '.yml'].includes(extension) ? extension : '.bin'
      const target = `files/${createHash('sha256').update(bytes).digest('hex')}${safeExtension}`
      await writeFile(join(output, target), bytes)
      manifest.files[key] = { path: target, size: bytes.length }
    }

    for (const handle of selected) {
      const runKey = handle.runKey
      const prefix = `runs/${encodeURIComponent(runKey)}`
      const snapshot = buildSnapshot(handle, evidence, at)
      manifest.runs.push({ events: await saveJson(handle.reducer().events), item: { ...toRunListItem(handle, at), reportRoot: null } })
      for (const artifact of await listArtifacts(handle, {}))
        await copyFile(runKey, artifact.path)

      for (const suffix of ['snapshot', 'progress', 'scores', 'otel/traces', 'otel/logs', 'otel/metrics', 'otel/raw/traces', 'otel/raw/logs', 'otel/raw/metrics'])
        await capture(`${prefix}/${suffix}`)
      const logs = handle.reducer().logs
      manifest.responses[projectionKey(`${prefix}/logs`)] = { path: await saveJson({ lines: logs, nextOffset: null, total: logs.length }), status: 200 }

      const scopes: { caseId?: string, taskId?: string }[] = [{}, ...snapshot.tasks.map(task => ({ taskId: task.id }))]
      for (const task of snapshot.tasks) {
        await capture(`${prefix}/task`, { taskId: task.id })
        for (const node of task.cases) {
          const scope = { caseId: node.caseId, taskId: task.id }
          scopes.push(scope)
          await capture(`${prefix}/case`, scope)
          let logs: ExternalLogsResponse = { correlation: { keys: [], podNames: [], window: {} }, files: [], lines: [], nextOffset: null, total: 0 }
          if (options.includeEvidence) {
            let offset: null | number = 0
            while (offset != null) {
              const page = await (await request(`${prefix}/case/external-logs`, { ...scope, limit: 2000, offset })).json() as ExternalLogsResponse
              logs = { ...page, lines: [...logs.lines, ...page.lines], nextOffset: null }
              offset = page.nextOffset
            }
          }
          manifest.responses[projectionKey(`${prefix}/case/external-logs`, scope)] = { path: await saveJson(logs), status: 200 }
        }
      }
      for (const scope of scopes) {
        for (const suffix of ['metrics', 'timeline', 'artifacts', 'evidence'])
          await capture(`${prefix}/${suffix}`, scope)
      }
      // External evidence is explicit opt-in; only linked files inside the viewer's allowed roots are copied.
      const links = await evidence.links(handle.reducer(), {})
      for (const link of links) {
        if (!options.includeEvidence || !link.allowed || !link.exists) {
          manifest.omitted.push({ path: link.path, reason: !options.includeEvidence ? 'External evidence was not requested.' : link.reason ?? 'External evidence unavailable.', runKey })
          continue
        }
        const base = `${prefix}/evidence/${encodeURIComponent(link.id)}`
        await capture(`${base}/tree`)
        await capture(`${base}/timeline`)
        const tree = link.kind === 'file' ? { entries: [{ kind: 'file', path: '' }] } : await (await request(`${base}/tree`)).json() as FileTreeResponse
        for (const entry of tree.entries.filter(entry => entry.kind === 'file'))
          await copyFile(runKey, entry.path, link.id)
      }
    }

    const tree = await (await request('tree')).json() as TreeResponse
    tree.reportRoots = []
    const items = new Map(manifest.runs.map(run => [run.item.runKey, run.item]))
    for (const workspace of tree.workspaces) {
      for (const project of workspace.projects) {
        for (const experiment of project.experiments) {
          for (const attempt of experiment.attempts)
            attempt.runs = attempt.runs.map(run => items.get(run.runKey)!)
        }
      }
    }
    manifest.responses[projectionKey('tree')] = { path: await saveJson(tree), status: 200 }
    await writeFile(join(output, 'index.html'), html.replace(/<head(?:\s[^>]*)?>/i, '$&<meta name="vieval-report" content="static">'))
    // A manifest is published last, so a partial/failed export cannot be mistaken for a finished report.
    await writeFile(join(output, 'report.json'), JSON.stringify(manifest))
    return { omittedFiles: manifest.omitted.length, output, runKeys: selected.map(handle => handle.runKey) }
  }
  finally {
    store.close()
  }
}
