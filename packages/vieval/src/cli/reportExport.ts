import type { ExportReportOptions } from './viewer-host'

import process from 'node:process'

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import meow from 'meow'

import { errorMessageFrom } from '@moeru/std'

import { importViewer } from './viewer-host'

const help = `
  Export saved reports as a read-only static website.

  Usage
    $ vieval report export [reportRoot...] --output <directory> [options]

  Options
    --output            New website directory (required; never overwritten)
    --config, -c        Resolve the default .vieval/reports next to this config
    --run               Exact run key to publish; repeatable (default: all finished runs)
    --include-evidence  Include linked external evidence, in addition to run artifacts
    --evidence-root     Extra allowed evidence directory; repeatable

  Examples
    $ vieval report export .vieval/reports --output report-site
    $ vieval report export .vieval/reports --run run-example --output report-site

  Serve the output with any HTTP static host, including under a subdirectory.
  Review the exported data and report.json omission inventory before publishing.
`

/**
 * Parses the website export destination and frozen run selection.
 *
 * Use when:
 * - the report CLI exports already recorded evidence, without running evaluations
 *
 * Expects:
 * - argv includes the report subcommand `export`
 *
 * Returns:
 * - absolute input/output directories and exact run keys
 */
export function parseReportExportArguments(argv: readonly string[], cwd = process.cwd()): ExportReportOptions {
  const cli = meow(help, {
    allowUnknownFlags: false,
    argv: [...argv].slice(1),
    autoHelp: false,
    autoVersion: false,
    flags: {
      config: { shortFlag: 'c', type: 'string' },
      evidenceRoot: { isMultiple: true, type: 'string' },
      includeEvidence: { default: false, type: 'boolean' },
      output: { type: 'string' },
      run: { isMultiple: true, type: 'string' },
    },
    importMeta: import.meta,
  })
  if (!cli.flags.output)
    throw new Error('Static export requires --output <directory>.')
  const base = cli.flags.config == null ? cwd : dirname(resolve(cwd, cli.flags.config))
  const reportRoots = cli.input.length ? cli.input.map(root => resolve(cwd, root)) : [join(base, '.vieval', 'reports')]
  for (const root of reportRoots) {
    if (!existsSync(root))
      throw new Error(`Report root "${root}" does not exist.`)
  }
  return { evidenceRoots: (cli.flags.evidenceRoot ?? []).map(root => resolve(cwd, root)), includeEvidence: cli.flags.includeEvidence, output: resolve(cwd, cli.flags.output), reportRoots, runKeys: cli.flags.run ?? [] }
}

/**
 * Exports a portable report website through the optional viewer package.
 *
 * Call stack:
 *
 * runTopLevelCli (`./index`)
 *   -> {@link runReportExportCli}
 *     -> {@link importViewer}
 *       -> `exportReport` of `@vieval/ui`
 */
export async function runReportExportCli(argv: readonly string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${help.trim()}\n`)
    return
  }
  try {
    const options = parseReportExportArguments(argv)
    const viewer = await importViewer(process.cwd())
    if (viewer.exportReport == null)
      throw new Error('Install a version of @vieval/ui that supports static report export.')
    const result = await viewer.exportReport(options)
    process.stdout.write(`Exported ${result.runKeys.length} run(s) to ${result.output}\nOmitted files: ${result.omittedFiles} (see report.json)\n`)
  }
  catch (error) {
    process.stderr.write(`[vieval] ${errorMessageFrom(error) ?? 'Static export failed.'}\n`)
    process.exitCode = 1
  }
}
