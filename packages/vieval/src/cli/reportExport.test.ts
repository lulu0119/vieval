import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { parseReportExportArguments } from './reportExport'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { force: true, recursive: true })))
})

/** @example parseReportExportArguments(['export', '--output', 'site'], cwd) */
describe('static export CLI selection', () => {
  /** @example expect(options.runKeys).toEqual(['run-one', 'run-two']) */
  it('resolves roots, exact run selections, and opt-in evidence without starting evaluations', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'vieval-export-cli-'))
    directories.push(cwd)
    await mkdir(join(cwd, '.vieval', 'reports'), { recursive: true })
    const options = parseReportExportArguments(['export', '--output', 'site', '--run', 'run-one', '--run', 'run-two', '--include-evidence', '--evidence-root', 'evidence'], cwd)
    expect(options.reportRoots).toEqual([join(cwd, '.vieval', 'reports')])
    expect(options.output).toBe(join(cwd, 'site'))
    expect(options.runKeys).toEqual(['run-one', 'run-two'])
    expect(options.evidenceRoots).toEqual([join(cwd, 'evidence')])
    expect(options.includeEvidence).toBe(true)
    expect(() => parseReportExportArguments(['export'], cwd)).toThrow(/requires --output/)
    expect(() => parseReportExportArguments(['export', 'missing', '--output', 'site'], cwd)).toThrow(/does not exist/)
  })
})
