import type { CliOptions } from './cli-api'
import { resolve } from 'pathe'
import { formatExplainReport } from '../explain/format'
import { createExplainReport } from '../explain/report'
import { prepareVitest, validateJsonOption, writeJsonFile } from './cli-api'

export async function explain(files: string[], options: CliOptions): Promise<void> {
  const { why, code, json, ...cliOptions } = options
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
    watch: false,
    run: true,
  })
  try {
    const report = await createExplainReport(
      ctx,
      files.map((file) => resolve(file)),
      { why, code },
    )
    if (typeof json === 'string') {
      writeJsonFile(json, report, options)
    } else {
      console.log(
        json ? JSON.stringify(report, null, 2) : formatExplainReport(report, ctx.config.root),
      )
    }
    if (report.files.some((file) => file.error || file.projects.some((project) => project.error))) {
      process.exitCode = 1
    }
  } finally {
    await ctx.close()
  }
}
