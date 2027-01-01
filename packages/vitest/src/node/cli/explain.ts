import type { CliOptions } from './cli-api'
import { toArray } from '@vitest/utils/helpers'
import { resolve } from 'pathe'
import { formatExplainReport } from '../explain/format'
import { createExplainReport } from '../explain/report'
import { prepareVitest, validateJsonOption, writeJsonFile } from './cli-api'

export async function explain(files: string[], options: CliOptions): Promise<void> {
  const { why, code, json, measure, test, ...cliOptions } = options
  const testFiles = test ? toArray(test).map((file) => resolve(file)) : undefined
  const isMeasured = measure || !!testFiles
  validateJsonOption(json, 'explain')
  if (!files.length) {
    console.error('Provide at least one file to explain: vitest explain <...files>')
    process.exitCode = 1
    return
  }

  const ctx = await prepareVitest({
    ...cliOptions,
    // coverage providers instrument the transformed code
    coverage: { ...cliOptions.coverage, enabled: false },
    ...(isMeasured && {
      importDurations: {
        ...cliOptions.importDurations,
        // the time of every module is needed to sum them
        limit: Number.MAX_SAFE_INTEGER,
      },
    }),
    watch: false,
    run: true,
  })
  try {
    const report = await createExplainReport(
      ctx,
      files.map((file) => resolve(file)),
      { why, code, measure: isMeasured, testFiles },
    )
    if (typeof json === 'string') {
      writeJsonFile(json, report, options)
    } else {
      console.log(
        json ? JSON.stringify(report, null, 2) : formatExplainReport(report, ctx.config.root),
      )
    }
    if (
      report.files.some(
        (file) => file.error || file.projects.some((project) => project.error || project.timeError),
      )
    ) {
      process.exitCode = 1
    }
  } finally {
    await ctx.close()
  }
}
