import type { CaseDetail, ComparisonResponse, LogsResponse, MatrixResponse, RunListItem, RunSnapshot, ScoresResponse } from '../shared/contract'
import type { StaticReport } from '../shared/staticReport'

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createStaticReportReader } from '../../client/src/staticReport'
import { cleanupTemporaryDirectories, createEnvelopeFactory, createTemporaryDirectory } from '../../test/helpers'
import { createViewerApp } from './app'
import { createEvidenceService } from './evidence'
import { exportReport } from './export'
import { createRunStore } from './store'

const TASK = 'evals%2Fcoding::default::run=model%3Dtest::eval=default'
const CASE = '0:issue/#%2F?'

afterEach(cleanupTemporaryDirectories)

async function fixture() {
  const directory = await createTemporaryDirectory('vieval-export-test-')
  const reports = join(directory, 'reports')
  const client = join(directory, 'client')
  await mkdir(client)
  await writeFile(join(client, 'index.html'), '<!doctype html><html><head></head><body><div id="app"></div></body></html>')
  const request = '{"messages":[{"role":"user","content":"public coding evidence"}]}'
  const malicious = '<script>parent.postMessage("unsafe", "*")</script>'
  for (const [runKey, score] of [['run-before', 0], ['run-after', 1]] as const) {
    const run = join(reports, 'ws-a', 'demo', 'exp-a', 'attempt-a', runKey)
    await mkdir(join(run, 'artifacts'), { recursive: true })
    await writeFile(join(run, 'artifacts', 'request.json'), request)
    await writeFile(join(run, 'artifacts', 'unsafe.html'), malicious)
    await writeFile(join(run, 'artifacts', 'lines.jsonl'), '{"line":1}\n{"line":2}\npartial')
    const envelope = createEnvelopeFactory(runKey)
    const scope = { caseId: CASE, projectId: 'demo', taskId: TASK }
    const events = [
      envelope('run.started', {}),
      envelope('task.started', {}, { projectId: 'demo', taskId: TASK }),
      envelope('score.defined', { label: 'Summary task success', name: 'summary', primary: true }, { projectId: 'demo', taskId: TASK }),
      envelope('case.started', { index: 0, input: { instruction: 'Summarize this history.' }, name: 'coding', total: 1 }, scope),
      envelope('case.output', { content: 'first line\n', stream: 'stdout' }, scope),
      envelope('case.output', { content: 'second line\n', stream: 'stderr' }, scope),
      envelope('score.recorded', { name: 'summary', rationale: 'Recorded test rationale.', value: score }, scope),
      envelope('artifact.recorded', { contentType: 'application/json', name: 'request.json', path: 'request.json', size: request.length }, scope),
      envelope('artifact.recorded', { contentType: 'text/html', name: 'unsafe.html', path: 'unsafe.html', size: malicious.length }, scope),
      envelope('artifact.recorded', { contentType: 'application/jsonl', name: 'lines.jsonl', path: 'lines.jsonl', size: 37 }, scope),
      envelope('artifact.recorded', { contentType: 'text/plain', name: 'outside.txt', path: '../outside.txt', size: 7 }, scope),
      envelope('case.ended', { index: 0, name: 'coding', output: { summary: score ? 'A retrospective summary.' : 'Continuing the old task.' }, state: score ? 'passed' : 'failed', total: 1 }, scope),
      envelope('task.ended', { state: score ? 'passed' : 'failed' }, { projectId: 'demo', taskId: TASK }),
      envelope('run.ended', {}),
    ]
    await writeFile(join(run, 'outside.txt'), 'PRIVATE')
    await writeFile(join(run, 'events.jsonl'), `${events.map(event => JSON.stringify(event)).join('\n')}\n`)
  }
  return { client, directory, malicious, output: join(directory, 'site'), reports, request }
}

/**
 * @example
 * expect(await reader.read('runs')).toHaveLength(2)
 */
describe('portable static reports', () => {
  /**
   * @example
   * expect(detail.input).toEqual({ instruction: 'Summarize this history.' })
   */
  it('keeps encoded cases, prompts, outputs, artifacts and scores usable after the originals move', async () => {
    const source = await fixture()
    const result = await exportReport({ clientDirectory: source.client, output: source.output, reportRoots: [source.reports] })
    const manifest = JSON.parse(await readFile(join(source.output, 'report.json'), 'utf8')) as StaticReport
    expect(result.runKeys).toEqual(['run-after', 'run-before'])
    expect(result.omittedFiles).toBe(2)
    expect(manifest.runs.every(run => run.item.reportRoot === null)).toBe(true)
    expect(await readFile(join(source.output, 'index.html'), 'utf8')).toContain('<meta name="vieval-report" content="static">')
    await rename(source.reports, join(source.directory, 'moved-reports'))

    const base = new URL('https://example.invalid/published/benchmark/')
    const requests: string[] = []
    const fetchFile: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      requests.push(url.href)
      expect(url.href.startsWith(base.href)).toBe(true)
      return new Response(await readFile(join(source.output, decodeURIComponent(url.pathname.slice(base.pathname.length)))))
    }
    const reader = createStaticReportReader(base, fetchFile)
    const runs = await reader.read<RunListItem[]>('runs')
    expect(runs.map(run => run.runKey)).toEqual(['run-after', 'run-before'])
    const scope = { caseId: CASE, taskId: TASK }
    const detail = await reader.read<CaseDetail>('runs/run-after/case', scope)
    expect(detail.input).toEqual({ instruction: 'Summarize this history.' })
    expect(detail.output).toEqual({ summary: 'A retrospective summary.' })
    expect(detail.scoreRecords[0].record.rationale).toBe('Recorded test rationale.')
    expect(detail.artifacts.map(artifact => artifact.name)).toEqual(['request.json', 'unsafe.html', 'lines.jsonl'])
    expect(detail.artifacts.find(artifact => artifact.name === 'unsafe.html')?.previewKind).toBe('binary')
    expect(reader.rawUrl('run-after', 'unsafe.html')).toMatch(/\/files\/[\da-f]+\.bin$/)
    expect(await (await fetchFile(reader.rawUrl('run-after', 'request.json'))).text()).toBe(source.request)
    expect(await (await fetchFile(reader.rawUrl('run-after', 'unsafe.html'))).text()).toBe(source.malicious)
    expect((await reader.jsonl('run-after', 'lines.jsonl', undefined, 1, 1)).rows).toEqual([{ line: 2 }])
    const scores = await reader.read<ScoresResponse>('runs/run-after/scores')
    expect(scores.overall.scores[0].mean).toBe(1)
    const logs = await reader.read<LogsResponse>('runs/run-after/logs', { ...scope, limit: 1, offset: 0 })
    expect(logs.lines).toHaveLength(1)
    expect(logs.nextOffset).toBe(1)
    const stderr = await reader.read<LogsResponse>('runs/run-after/logs', { limit: 10, offset: 0, stream: 'stderr' })
    expect(stderr.lines[0].text).toContain('second line')
    expect(requests.some(url => url.includes('/api/'))).toBe(false)
  })

  /**
   * @example
   * expect(comparison).toEqual(await originalApi('/api/compare/runs?runs=run-before,run-after'))
   */
  it('uses the same matrix and arbitrary selected-run comparison as the server', async () => {
    const source = await fixture()
    await exportReport({ clientDirectory: source.client, output: source.output, reportRoots: [source.reports] })
    const base = new URL('https://example.invalid/reports/')
    const reader = createStaticReportReader(base, async input => new Response(await readFile(join(source.output, new URL(String(input)).pathname.slice(base.pathname.length)))))
    const store = createRunStore({ reportRoots: [source.reports] })
    try {
      const app = createViewerApp({ evidence: createEvidenceService({ evidenceRoots: [], logDirectories: [] }), mode: 'static', store })
      const originalMatrix = await (await app.fetch(new Request('http://viewer.local/api/matrix?workspace=ws-a&project=demo'))).json()
      expect(await reader.read<MatrixResponse>('matrix', { project: 'demo', workspace: 'ws-a' })).toEqual(originalMatrix)
      const originalCompare = await (await app.fetch(new Request('http://viewer.local/api/compare/runs?runs=run-before,run-after'))).json()
      expect(await reader.read<ComparisonResponse>('compare/runs', { runs: 'run-before,run-after' })).toEqual(originalCompare)
      expect((await reader.read<RunSnapshot>('runs/run-before/snapshot')).state).toBe('ended')
    }
    finally {
      store.close()
    }
  })

  /**
   * @example
   * expect(await readFile(marker, 'utf8')).toBe('keep')
   */
  it('publishes only explicitly selected runs and refuses existing or overlapping destinations', async () => {
    const source = await fixture()
    await exportReport({ clientDirectory: source.client, output: source.output, reportRoots: [source.reports], runKeys: ['run-after'] })
    const manifest = JSON.parse(await readFile(join(source.output, 'report.json'), 'utf8')) as StaticReport
    expect(manifest.runs.map(run => run.item.runKey)).toEqual(['run-after'])
    await expect(exportReport({ clientDirectory: source.client, output: source.output, reportRoots: [source.reports] })).rejects.toThrow(/EEXIST/)
    await expect(exportReport({ clientDirectory: source.client, output: join(source.reports, 'site'), reportRoots: [source.reports] })).rejects.toThrow(/overlap/)
    await expect(exportReport({ clientDirectory: source.client, output: source.directory, reportRoots: [source.reports] })).rejects.toThrow(/overlap/)
    await expect(exportReport({ clientDirectory: source.client, output: join(source.directory, 'missing'), reportRoots: [source.reports], runKeys: ['not-a-run'] })).rejects.toThrow(/not found/)
  })
})
