import type { SerializedError } from '@vitest/utils'
import type { TestAnnotation } from '../../runtime/runner/types'
import type { Vitest } from '../core'
import type { TestProject } from '../project'
import type { Reporter } from '../types/reporter'
import type { TestCase, TestModule } from './reported-tasks'
import { writeFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { deepMerge } from '@vitest/utils/helpers'
import { relative } from 'pathe'
import { getFullName, getTasks } from '../../utils/tasks'
import { getShownError, groupTaskErrors } from './renderers/failures'
import {
  formatSeedDetails,
  getExampleDetails,
  getReplaySeed,
  getRunSeeds,
  getSeedDetails,
  getTestSeedBlocks,
} from './renderers/seeds'
import { noun } from './renderers/utils'

export interface GithubActionsReporterOptions {
  onWritePath?: (path: string) => string
  /**
   * @default true
   */
  displayAnnotations?: boolean
  /**
   * Configuration for the GitHub Actions Job Summary.
   *
   * When enabled, a markdown summary of test results is written to the path specified by `outputPath`.
   */
  jobSummary?: Partial<JobSummaryOptions>
}

interface JobSummaryOptions {
  /**
   * Title of the summary.
   *
   * @default 'Vitest Test Report'
   */
  title: string
  /**
   * Whether to generate the summary.
   *
   * @default true
   */
  enabled: boolean
  /**
   * File path to write the summary to.
   *
   * @default process.env.GITHUB_STEP_SUMMARY
   */
  outputPath: string | undefined
  /**
   * Configuration for generating permalink URLs to source files in the GitHub repository.
   *
   * When all three values are available (either from this config or the defaults picked from environment variables), test names in the summary will link to the relevant source lines.
   */
  fileLinks: {
    /**
     * The GitHub repository in `owner/repo` format.
     *
     * @default process.env.GITHUB_REPOSITORY
     */
    repository?: string | undefined
    /**
     * The commit SHA to use in permalink URLs.
     *
     * @default process.env.GITHUB_SHA
     */
    commitHash?: string | undefined
    /**
     * The absolute path to the root of the repository on disk.
     *
     * This value is used to compute relative file paths for the permalink URLs.
     *
     * @default process.env.GITHUB_WORKSPACE
     */
    workspacePath?: string | undefined
  }
}

type ResolvedOptions = Required<GithubActionsReporterOptions>

// we prepend `test.name` to the default title when set, custom titles don't follow this logic
// we need to know when the user provides a custom one, so this is handled outside `defaultOptions`
const DEFAULT_TITLE = 'Vitest Test Report'

const defaultOptions: ResolvedOptions = {
  onWritePath: defaultOnWritePath,
  displayAnnotations: true,
  jobSummary: {
    enabled: true,
    outputPath: process.env.GITHUB_STEP_SUMMARY,
    fileLinks: {
      repository: process.env.GITHUB_REPOSITORY,
      commitHash: process.env.GITHUB_SHA,
      workspacePath: process.env.GITHUB_WORKSPACE,
    },
  },
}

export class GithubActionsReporter implements Reporter {
  ctx: Vitest = undefined!
  options: ResolvedOptions

  constructor(options: GithubActionsReporterOptions = {}) {
    this.options = deepMerge(Object.create(null), defaultOptions, options)
  }

  onInit(ctx: Vitest): void {
    this.ctx = ctx
  }

  onTestCaseAnnotate(testCase: TestCase, annotation: TestAnnotation): void {
    if (!annotation.location || this.options.displayAnnotations === false) {
      return
    }

    const type = getTitle(annotation.type)
    const formatted = formatMessage({
      command: getType(annotation.type),
      properties: {
        file: annotation.location.file,
        line: String(annotation.location.line),
        column: String(annotation.location.column),
        ...(type && { title: type }),
      },
      message: stripVTControlCharacters(annotation.message),
    })
    this.ctx.logger.log(`\n${formatted}`)
  }

  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
  ): void {
    const files = testModules.map((testModule) => testModule.task)
    const errors = [...unhandledErrors]

    // collect all errors and associate them with projects
    const projectErrors = new Array<{
      project: TestProject
      title: string
      error: unknown
      seedDetails?: string
    }>()
    for (const error of errors) {
      projectErrors.push({
        project: this.ctx.getRootProject(),
        title: 'Unhandled error',
        error,
      })
    }
    for (const file of files) {
      const tasks = getTasks(file)
      const project = this.ctx.getProjectByName(file.projectName || '')
      for (const task of tasks) {
        if (task.result?.state !== 'fail') {
          continue
        }

        const title = getFullName(task, ' > ')
        // identical errors, and seeds that fail at the same place, share a single annotation
        for (const group of groupTaskErrors([task])) {
          const attempts = group.sources.map(({ attempt }) => attempt)
          const replaySeed = task.type === 'test' ? getReplaySeed(task, attempts) : undefined
          const seedDetails =
            task.type !== 'test'
              ? []
              : replaySeed
                ? getSeedDetails(this.ctx, task, attempts, replaySeed)
                : getExampleDetails(this.ctx, task, attempts)
          projectErrors.push({
            project,
            title: project.name ? `[${project.name}] ${title}` : title,
            error: getShownError(group, replaySeed),
            seedDetails: formatSeedDetails(seedDetails),
          })
        }
      }
    }

    // format errors via `printError`
    for (const { project, title, error, seedDetails } of projectErrors) {
      const result = this.ctx.logger.formatError(error, { project })
      const stack = result?.nearest
      if (!stack) {
        continue
      }
      const formatted = formatMessage({
        command: 'error',
        properties: {
          file: this.options.onWritePath(stack.file),
          title,
          line: String(stack.line),
          column: String(stack.column),
        },
        message: stripVTControlCharacters(
          seedDetails ? `${result.output.trimEnd()}\n\n${seedDetails}` : result.output,
        ),
      })
      this.ctx.logger.log(`\n${formatted}`)
    }

    if (this.options.jobSummary.enabled === true && this.options.jobSummary.outputPath) {
      const summary = renderSummary(
        collectSummaryData(testModules, this.ctx),
        this.options.jobSummary.title,
        this.options.jobSummary.fileLinks,
      )

      try {
        writeFileSync(this.options.jobSummary.outputPath, summary, { flag: 'a' })
      } catch (error) {
        this.ctx.logger.warn('Could not write summary to `options.summary.outputPath`', error)
      }
    }
  }
}

const BUILT_IN_TYPES = ['notice', 'error', 'warning']

function getTitle(type: string) {
  if (BUILT_IN_TYPES.includes(type)) {
    return undefined
  }
  return type
}

function getType(type: string) {
  if (BUILT_IN_TYPES.includes(type)) {
    return type
  }
  return 'notice'
}

function defaultOnWritePath(path: string): string {
  return path
}

// workflow command formatting based on
// https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#setting-an-error-message
// https://github.com/actions/toolkit/blob/f1d9b4b985e6f0f728b4b766db73498403fd5ca3/packages/core/src/command.ts#L80-L85
function formatMessage({
  command,
  properties,
  message,
}: {
  command: string
  properties: Record<string, string>
  message: string
}): string {
  let result = `::${command}`
  Object.entries(properties).forEach(([k, v], i) => {
    result += i === 0 ? ' ' : ','
    result += `${k}=${escapeProperty(v)}`
  })
  result += `::${escapeData(message)}`
  return result
}

function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function escapeProperty(s: string): string {
  return s
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C')
}

type SummaryTestsStats = Record<'failed' | 'passed' | 'expectedFail' | 'skipped' | 'todo', number>

interface SummaryData {
  name: string | null
  fileStats: Pick<SummaryTestsStats, 'failed' | 'passed'>
  testsStats: SummaryTestsStats
  seeds: string[]
  flakyTests: Array<{
    path: {
      relative: string
      absolute: string
    }
    tests: Array<{
      testName: string
      line: number | undefined
      retries: {
        allowed: number
        count: number
        ratio: number
      }
    }>
  }>
  failedSeeds: Array<{
    path: string
    testName: string
    line: number | undefined
    error: string | undefined
    notReproduced: boolean
    command: string
    note: string | undefined
  }>
}

function collectSummaryData(testModules: ReadonlyArray<TestModule>, vitest: Vitest): SummaryData {
  const summaryData: SummaryData = {
    name: vitest.config.name || null,
    fileStats: {
      failed: 0,
      passed: 0,
    },
    testsStats: {
      failed: 0,
      passed: 0,
      expectedFail: 0,
      skipped: 0,
      todo: 0,
    },
    seeds: getRunSeeds(vitest),
    flakyTests: [],
    failedSeeds: [],
  }

  for (const module of testModules) {
    const flakyTests: SummaryData['flakyTests'][number] = {
      path: { relative: module.relativeModuleId, absolute: module.moduleId },
      tests: [],
    }

    switch (module.task.result?.state) {
      case 'fail': {
        summaryData.fileStats.failed += 1
        break
      }
      case 'pass': {
        summaryData.fileStats.passed += 1
        break
      }
    }

    for (const test of module.children.allTests()) {
      switch (test.task.mode) {
        case 'skip': {
          summaryData.testsStats.skipped += 1
          break
        }
        case 'todo': {
          summaryData.testsStats.todo += 1
          break
        }
        default: {
          switch (test.task.result?.state) {
            case 'fail': {
              summaryData.testsStats.failed += 1
              break
            }
            case 'pass': {
              if (test.task.fails) {
                summaryData.testsStats.expectedFail += 1
              } else {
                summaryData.testsStats.passed += 1
              }

              break
            }
          }
        }
      }

      // one entry for each place where the test failed, with a link to the place
      const blocks = test.task.result?.state === 'fail' ? getTestSeedBlocks(vitest, test.task) : []
      for (const { errorIndex, details } of blocks) {
        const replay = details.find(({ key }) => key === 'Replay')
        if (!replay) {
          continue
        }
        // the value of a long tape has a note after the command
        const command = replay.copy ?? replay.value
        const error = test.task.result?.errors?.[errorIndex]
        const frame = error?.stacks?.[0]
        summaryData.failedSeeds.push({
          path: frame?.file ?? module.moduleId,
          testName: `${module.relativeModuleId} > ${test.task.fullTestName}`,
          line: frame ? frame.line : test.task.location?.line,
          error: error && `${error.name}: ${error.message}`.split('\n')[0],
          notReproduced: details.some(({ key }) => key === 'Reproduced'),
          command,
          note: replay.copy ? replay.value.slice(replay.copy.length).trim() : undefined,
        })
      }

      const diagnostic = test.diagnostic()

      if (diagnostic?.flaky) {
        const retriesAllowed =
          typeof test.options.retry === 'number'
            ? test.options.retry
            : (test.options.retry?.count ??
              // falling back to `retryCount` as this is used as the denominator to compute `retryRatio`
              diagnostic.retryCount)
        const retriesRatio = diagnostic.retryCount / retriesAllowed

        flakyTests.tests.push({
          retries: {
            allowed: retriesAllowed,
            count: diagnostic.retryCount,
            ratio: retriesRatio,
          },
          line: test.task.location?.line,
          testName: test.task.fullTestName,
        })
      }
    }

    if (flakyTests.tests.length > 0) {
      flakyTests.tests.sort((a, b) => b.retries.ratio - a.retries.ratio)

      summaryData.flakyTests.push(flakyTests)
    }
  }

  return summaryData
}

function createGitHubFileLinkCreator(
  fileLinks?: JobSummaryOptions['fileLinks'],
): (path: string, line?: number) => string | null {
  const repository = fileLinks?.repository
  const commitHash = fileLinks?.commitHash
  const workspacePath = fileLinks?.workspacePath

  if (repository !== undefined && commitHash !== undefined && workspacePath !== undefined) {
    return (path, line) => {
      const lineFragment = line !== undefined ? `#L${line}` : ''

      return `https://github.com/${repository}/blob/${commitHash}/${relative(workspacePath, path)}${lineFragment}`
    }
  }

  return () => null
}

function mdLink(text: string, url: string | null): string {
  return url === null ? text : `[${text}](${url})`
}

// the fence has more backticks than the text has in a row, so that the text can have backticks
function mdCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  // markdown removes one space at each end, which keeps a backtick at an end apart from the fence
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text
  return `${fence}${padded}${fence}`
}

function renderStats({ fileStats, testsStats, seeds }: SummaryData): string {
  const SEPARATOR_SYMBOL = ' · '

  const fileInfoTotal = fileStats.failed + fileStats.passed
  const primaryInfoTotal = testsStats.failed + testsStats.passed + testsStats.expectedFail
  const secondaryInfoTotal = testsStats.skipped + testsStats.todo

  const fileInfo: string[] = []
  const primaryInfo: string[] = []
  const secondaryInfo: string[] = []

  if (fileStats.failed > 0) {
    fileInfo.push(`❌ **${fileStats.failed} ${noun(fileStats.failed, 'failure', 'failures')}**`)
  }

  if (fileStats.passed > 0) {
    fileInfo.push(`✅ **${fileStats.passed} ${noun(fileStats.passed, 'pass', 'passes')}**`)
  }

  fileInfo.push(`${fileInfoTotal} total`)

  if (testsStats.failed > 0) {
    primaryInfo.push(
      `❌ **${testsStats.failed} ${noun(testsStats.failed, 'failure', 'failures')}**`,
    )
  }

  if (testsStats.passed > 0) {
    primaryInfo.push(`✅ **${testsStats.passed} ${noun(testsStats.passed, 'pass', 'passes')}**`)
  }

  if (testsStats.expectedFail > 0) {
    primaryInfo.push(
      `🔵 **${testsStats.expectedFail} expected ${noun(testsStats.expectedFail, 'failure', 'failures')}**`,
    )
  }

  primaryInfo.push(`${primaryInfoTotal} total`)

  if (testsStats.skipped > 0) {
    secondaryInfo.push(`${testsStats.skipped} ${noun(testsStats.skipped, 'skip', 'skips')}`)
  }

  if (testsStats.todo > 0) {
    secondaryInfo.push(`${testsStats.todo} ${noun(testsStats.todo, 'todo', 'todos')}`)
  }

  let output = `\n### Summary\n\n- **Test Files**: ${fileInfo.join(SEPARATOR_SYMBOL)}\n- **Test Results**: ${primaryInfo.join(SEPARATOR_SYMBOL)}\n`

  if (secondaryInfo.length > 0) {
    secondaryInfo.push(`${secondaryInfoTotal} total`)

    output += `- **Other**: ${secondaryInfo.join(SEPARATOR_SYMBOL)}\n`
  }

  if (seeds.length > 0) {
    output += `- **${seeds.length > 1 ? 'Seeds' : 'Seed'}**: ${seeds.join(', ')}\n`
  }

  return output
}

const MAX_FAILED_SEEDS = 20

function renderSummary(
  summaryData: SummaryData,
  title?: string,
  fileLinks?: JobSummaryOptions['fileLinks'],
): string {
  const fileLinkCreator = createGitHubFileLinkCreator(fileLinks)
  const header =
    title ?? (summaryData.name ? `(${summaryData.name}) ${DEFAULT_TITLE}` : DEFAULT_TITLE)

  let summary = `## ${header}\n${renderStats(summaryData)}`

  if (summaryData.flakyTests.length > 0) {
    summary +=
      '\n### Flaky Tests\n\nThese tests passed only after one or more retries, indicating potential instability.\n'

    for (const flakyTests of summaryData.flakyTests) {
      summary += `\n##### \`${flakyTests.path.relative}\` (${flakyTests.tests.length} flaky tests)\n`

      for (const flakyTest of flakyTests.tests) {
        const retriesText = `passed on retry ${flakyTest.retries.count} out of ${flakyTest.retries.allowed}`

        summary += `\n- ${mdLink(`\`${flakyTest.testName}\``, fileLinkCreator(flakyTests.path.absolute, flakyTest.line))} (${flakyTest.retries.ratio >= 0.8 ? `**${retriesText}**` : retriesText})`
      }

      summary += '\n'
    }
  }

  if (summaryData.failedSeeds.length > 0) {
    summary +=
      '\n### Failed Seeds\n\nEach command runs the test again with the seed of `context.random` and `vi.useFakeRandom()` that failed.\n'

    for (const test of summaryData.failedSeeds.slice(0, MAX_FAILED_SEEDS)) {
      const error = test.error ? `: ${mdCode(test.error)}` : ''
      const reproduced = test.notReproduced ? ' (not reproduced)' : ''
      const note = test.note ? `\n  ${test.note}\n` : ''
      summary += `\n- ${mdLink(mdCode(test.testName), fileLinkCreator(test.path, test.line))}${error}${reproduced}\n\n  \`\`\`sh\n  ${test.command}\n  \`\`\`\n${note}`
    }
    const more = summaryData.failedSeeds.length - MAX_FAILED_SEEDS
    if (more > 0) {
      summary += `\n- and ${more} more ${noun(more, 'failure', 'failures')}\n`
    }
  }

  if (!summary.endsWith('\n')) {
    summary += '\n'
  }

  return summary
}
