/* oxlint-disable prefer-template */
import type { ParsedStack, TestError } from '@vitest/utils'
import type { Vitest } from './core'
import type { ErrorOptions, Logger } from './logger'
import type { TestProject } from './project'
import { Console } from 'node:console'
import { existsSync, readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { inspect } from '@vitest/utils/display'
import { isPrimitive } from '@vitest/utils/helpers'
import { normalize, relative } from 'pathe'
import c from 'tinyrainbow'
import { TypeCheckError } from '../typecheck/typechecker'
import {
  defaultStackIgnorePatterns,
  lineSplitRE,
  parseErrorStacktrace,
  positionToOffset,
} from '../utils/source-map'
import { getErrorHint } from './error-hints'
import { F_POINTER } from './reporters/renderers/figures'
import { divider, errorBanner, truncateString } from './reporters/renderers/utils'

type ErrorLogger = Pick<Logger, 'error' | 'highlight'>

interface PrintErrorOptions {
  logger: ErrorLogger
  type?: string
  showCodeFrame?: boolean
  printProperties?: boolean
  screenshotPaths?: string[]
  hints?: string[]
  parseErrorStacktrace: (error: TestError) => ParsedStack[]
}

interface PrintErrorResult {
  nearest?: ParsedStack
}

export interface CapturePrintErrorResult {
  nearest: ParsedStack | undefined
  output: string
}

// use Logger with custom Console to capture entire error printing
export function capturePrintError(
  error: unknown,
  ctx: Vitest,
  options: ErrorOptions,
): CapturePrintErrorResult {
  let output = ''
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      output += String(chunk)
      callback()
    },
  })
  const console = new Console(writable)
  const logger: ErrorLogger = {
    error: console.error.bind(console),
    highlight: ctx.logger.highlight.bind(ctx.logger),
  }
  const result = printError(error, ctx, logger, {
    showCodeFrame: false,
    ...options,
  })
  return { nearest: result?.nearest, output }
}

export function printError(
  error: unknown,
  ctx: Vitest,
  logger: ErrorLogger,
  options: ErrorOptions,
): PrintErrorResult | undefined {
  const project = options.project ?? ctx.coreWorkspaceProject ?? ctx.projects[0]
  return printErrorInner(error, project, {
    logger,
    type: options.type,
    showCodeFrame: options.showCodeFrame,
    screenshotPaths: options.screenshotPaths,
    hints: options.hints,
    printProperties: options.verbose,
    parseErrorStacktrace(error) {
      const stacks = parseStacks(error, project, options.fullStack)
      const userStacks = stacks.filter((stack) => {
        return !defaultStackIgnorePatterns.some((p) => stack.file.match(p))
      })
      // keep internal frames if there is nothing else to show
      return options.fullStack && !userStacks.length ? stacks : userStacks
    },
  })
}

function parseStacks(
  error: TestError,
  project: TestProject,
  fullStack: boolean | undefined,
): ParsedStack[] {
  if (error.stacks) {
    return error.stacks
  }

  const options = {
    frameFilter: project.config.onStackTrace,
    ignoreStackEntries: fullStack ? [] : undefined,
  }

  // browser stack trace needs to be processed differently,
  // so there is a separate method for that
  if (project.browser) {
    return project.browser.parseErrorStacktrace(error, options)
  }

  // node.js stack trace already has correct source map locations
  return parseErrorStacktrace(error, options)
}

function printErrorInner(
  error: unknown,
  project: TestProject | undefined,
  options: PrintErrorOptions,
): PrintErrorResult | undefined {
  const { showCodeFrame = true, type, printProperties = true } = options
  const logger = options.logger
  let e = error as TestError

  if (isPrimitive(e)) {
    e = {
      message: String(error).split(/\n/g)[0],
      stack: String(error),
    } as any
  }

  if (!e) {
    const error = new Error('unknown error')
    e = {
      message: e ?? error.message,
      stack: error.stack,
    } as any
  }

  // Error may have occurred even before the configuration was resolved
  if (!project) {
    printErrorMessage(e, logger)
    return
  }

  const stacks = options.parseErrorStacktrace(e)

  const nearest =
    error instanceof TypeCheckError
      ? error.stacks[0]
      : stacks.find((stack) => {
          // we are checking that this module was processed by us at one point
          try {
            const environments = Object.values(project.vite.environments || {})
            const hasResult = environments.some((environment) => {
              // bundled environments don't populate the module graph
              if (environment.bundledDev) {
                return !stack.file.includes('/node_modules/')
              }
              const modules = environment.moduleGraph.getModulesByFile(stack.file)
              return [...(modules?.values() || [])].some((module) => !!module.transformResult)
            })
            return hasResult && existsSync(stack.file)
          } catch {
            return false
          }
        })

  if (type) {
    printErrorType(type, project.vitest)
  }
  printErrorMessage(e, logger)
  for (const hint of [getErrorHint(e, project), ...(options.hints ?? [])]) {
    if (hint) {
      logger.error(`${c.bold(c.cyan('Hint:'))} ${hint}`)
    }
  }
  if (options.screenshotPaths?.length) {
    const uniqueScreenshots = Array.from(new Set(options.screenshotPaths))
    const length = uniqueScreenshots.length
    logger.error(`\nFailure screenshot${length > 1 ? 's' : ''}:`)
    logger.error(
      uniqueScreenshots.map((p) => `  - ${c.dim(relative(process.cwd(), p))}`).join('\n'),
    )
    if (!e.diff) {
      logger.error()
    }
  }

  if (e.codeFrame) {
    logger.error(`${e.codeFrame}\n`)
  }

  if ('__vitest_rollup_error__' in e) {
    // https://github.com/vitejs/vite/blob/95020ab49e12d143262859e095025cf02423c1d9/packages/vite/src/node/server/middlewares/error.ts#L25-L36
    const err = e.__vitest_rollup_error__ as any
    logger.error(
      [
        err.plugin && `  Plugin: ${c.magenta(err.plugin)}`,
        err.id && `  File: ${c.cyan(err.id)}${err.loc ? `:${err.loc.line}:${err.loc.column}` : ''}`,
        err.frame &&
          c.yellow(
            (err.frame as string)
              .split(/\r?\n/g)
              .map((l) => ` `.repeat(2) + l)
              .join(`\n`),
          ),
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }

  // E.g. AssertionError from assert does not set showDiff but has both actual and expected properties
  if (e.diff) {
    logger.error(`\n${e.diff}\n`)
  }

  // if the error provide the frame
  if (e.frame) {
    logger.error(c.yellow(e.frame))
  } else {
    const errorProperties = printProperties ? getErrorProperties(e) : {}

    printStack(logger, project, stacks, nearest, errorProperties, (s) => {
      if (showCodeFrame && s === nearest && nearest) {
        const sourceCode = readFileSync(nearest.file, 'utf-8')
        logger.error(
          generateCodeFrame(
            sourceCode.length > 100_000 ? sourceCode : logger.highlight(nearest.file, sourceCode),
            4,
            s,
          ),
        )
      }
    })
  }

  const testPath = (e as any).VITEST_TEST_PATH
  const testName = (e as any).VITEST_TEST_NAME
  // testName has testPath inside
  if (testPath) {
    logger.error(
      c.red(
        `This error originated in "${c.bold(
          relative(project.config.root, testPath),
        )}" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.`,
      ),
    )
  }
  const contextTaskType = (e as any).VITEST_CONTEXT_TASK_TYPE
  const contextTaskName = (e as any).VITEST_CONTEXT_TASK_NAME
  if (contextTaskType === 'test') {
    logger.error(
      c.red(
        `This error was thrown by the test "${c.bold(contextTaskName)}", either while it was running or by work it started that kept running after it completed.`,
      ),
    )
  } else if (contextTaskType === 'suite') {
    logger.error(
      c.red(
        `This error was thrown by the suite "${c.bold(contextTaskName)}", either while its hooks were running or by work they started that kept running after the suite completed.`,
      ),
    )
  } else if (testName) {
    logger.error(
      c.red(
        `The last test to run before this error was "${c.bold(testName)}". This means either:` +
          '\n- the error was thrown while Vitest was running this test, or' +
          '\n- the error was thrown after the test completed, and this was the most recent test at that point.',
      ),
    )
  }
  const hiddenRun = (e as any).VITEST_HIDDEN_RUN
  if (hiddenRun) {
    const count: number = (e as any).VITEST_HIDDEN_RUN_COUNT ?? 1
    logger.error(
      c.red(
        `Vitest ran "${c.bold(hiddenRun)}" with inputs that the report does not show, for example in the search for a smaller input. The error can come from one of these runs.` +
          (count > 1 ? `\nThe same error was thrown ${count} times at this place.` : ''),
      ),
    )
  }

  if (e.cause != null) {
    let cause: any = e.cause
    if (typeof cause !== 'object' || cause === null) {
      const causeStr = String(cause)
      cause = { name: 'Caused by', message: causeStr, stack: causeStr }
    } else if (!('name' in cause)) {
      cause = { ...cause, name: 'Caused by' }
    } else {
      cause.name = `Caused by: ${cause.name}`
    }
    printErrorInner(cause, project, {
      showCodeFrame: false,
      logger: options.logger,
      parseErrorStacktrace: options.parseErrorStacktrace,
    })
  }

  handleImportOutsideModuleError(e.stack || '', logger)

  return { nearest }
}

function printErrorType(type: string, ctx: Vitest) {
  ctx.logger.error(`\n${errorBanner(type)}`)
}

const skipErrorProperties = new Set([
  'cause',
  'stacks',
  'type',
  'showDiff',
  'ok',
  'operator',
  'diff',
  'codeFrame',
  'actual',
  'expected',
  'diffOptions',
  'runnerError',
  // webkit props
  'sourceURL',
  'column',
  'line',
  // firefox props
  'fileName',
  'lineNumber',
  'columnNumber',
  'VITEST_TEST_NAME',
  'VITEST_CONTEXT_TASK_TYPE',
  'VITEST_CONTEXT_TASK_NAME',
  'VITEST_TEST_PATH',
  'VITEST_HIDDEN_RUN',
  'VITEST_PENDING_FAKE_TIMERS',
  'VITEST_HIDDEN_RUN_ID',
  'VITEST_HIDDEN_RUN_COUNT',
  '__vitest_rollup_error__',
  '__vitest_error_context__',
  '__vitest_test_syntax_error__',
  ...Object.getOwnPropertyNames(Error.prototype),
  ...Object.getOwnPropertyNames(Object.prototype),
])

function getErrorProperties(e: TestError) {
  const errorObject = Object.create(null)
  if (e.name === 'AssertionError') {
    return errorObject
  }

  for (const key of Object.getOwnPropertyNames(e)) {
    // print the original stack if it was ever changed manually by the user
    if (key === 'stack' && e[key] != null && typeof e[key] !== 'string') {
      errorObject[key] = e[key]
    } else if (key !== 'stack' && !skipErrorProperties.has(key)) {
      errorObject[key] = e[key as keyof TestError]
    }
  }

  return errorObject
}

const esmErrors = ['Cannot use import statement outside a module', "Unexpected token 'export'"]

function handleImportOutsideModuleError(stack: string, logger: ErrorLogger) {
  if (!esmErrors.some((e) => stack.includes(e))) {
    return
  }

  const path = normalize(stack.split('\n')[0].trim())
  let name = path.split('/node_modules/').pop() || ''
  if (name[0] === '@') {
    name = name.split('/').slice(0, 2).join('/')
  } else {
    name = name.split('/')[0]
  }

  if (name) {
    printModuleWarningForPackage(logger, path, name)
  } else {
    printModuleWarningForSourceCode(logger, path)
  }
}

function printModuleWarningForPackage(logger: ErrorLogger, path: string, name: string) {
  logger.error(
    c.yellow(
      `Module ${path} seems to be an ES Module but shipped in a CommonJS package. ` +
        `You might want to create an issue to the package ${c.bold(`"${name}"`)} asking ` +
        'them to ship the file in .mjs extension or add "type": "module" in their package.json.' +
        '\n\n' +
        'As a temporary workaround you can try to inline the package by updating your config:' +
        '\n\n' +
        c.gray(c.dim('// vitest.config.js')) +
        '\n' +
        c.green(`export default {
  test: {
    server: {
      deps: {
        inline: [
          ${c.yellow(c.bold(`"${name}"`))}
        ]
      }
    }
  }
}\n`),
    ),
  )
}

function printModuleWarningForSourceCode(logger: ErrorLogger, path: string) {
  logger.error(
    c.yellow(
      `Module ${path} seems to be an ES Module but shipped in a CommonJS package. ` +
        'To fix this issue, change the file extension to .mjs or add "type": "module" in your package.json.',
    ),
  )
}

function printErrorMessage(error: TestError, logger: ErrorLogger) {
  const errorName = error.name || 'Unknown Error'
  if (!error.message) {
    logger.error(error)
    return
  }
  if (error.message.length > 5000) {
    // Protect against infinite stack trace in tinyrainbow
    logger.error(`${c.red(c.bold(errorName))}: ${error.message}`)
  } else {
    logger.error(c.red(`${c.bold(errorName)}: ${error.message}`))
  }
}

export function printStack(
  logger: ErrorLogger,
  project: TestProject,
  stack: ParsedStack[],
  highlight: ParsedStack | undefined,
  errorProperties: Record<string, unknown>,
  onStack?: (stack: ParsedStack) => void,
): void {
  for (const frame of stack) {
    const color = frame === highlight ? c.cyan : c.gray
    const path = relative(project.config.root, frame.file)

    logger.error(
      color(
        ` ${c.dim(F_POINTER)} ${[frame.method, `${path}:${c.dim(`${frame.line}:${frame.column}`)}`]
          .filter(Boolean)
          .join(' ')}`,
      ),
    )
    onStack?.(frame)
  }
  if (stack.length) {
    logger.error()
  }
  if (hasProperties(errorProperties)) {
    logger.error(c.red(c.dim(divider())))
    const propertiesString = inspect(errorProperties)
    logger.error(c.red(c.bold('Serialized Error:')), c.gray(propertiesString))
  }
}

function hasProperties(obj: any) {
  // oxlint-disable-next-line no-unreachable-loop
  for (const _key in obj) {
    return true
  }
  return false
}

export function generateCodeFrame(
  source: string,
  indent = 0,
  loc: { line: number; column: number } | number,
  range = 2,
): string {
  const start = typeof loc === 'object' ? positionToOffset(source, loc.line, loc.column) : loc
  const end = start
  const lines = source.split(lineSplitRE)
  const nl = /\r\n/.test(source) ? 2 : 1
  let count = 0
  let res: string[] = []

  const columns = process.stdout?.columns || 80

  for (let i = 0; i < lines.length; i++) {
    count += lines[i].length + nl
    if (count >= start) {
      for (let j = i - range; j <= i + range || end > count; j++) {
        if (j < 0 || j >= lines.length) {
          continue
        }

        const lineLength = lines[j].length
        const strippedContent = stripVTControlCharacters(lines[j])

        if (strippedContent.startsWith('//# sourceMappingURL')) {
          continue
        }

        // too long, maybe it's a minified file, skip for codeframe
        if (strippedContent.length > 200) {
          return ''
        }

        const truncatedLine = truncateString(
          lines[j].replace(/\t/g, ' '),
          columns - 5 - indent,
        ).trimEnd()
        res.push(lineNo(j + 1) + (truncatedLine ? ' ' + truncatedLine : truncatedLine))

        if (j === i) {
          // push underline
          const pad = start - (count - lineLength) + (nl - 1)
          const length = Math.max(1, end > count ? lineLength - pad : end - start)
          res.push(lineNo() + ' '.repeat(pad + 1) + c.red('^'.repeat(length)))
        } else if (j > i) {
          if (end > count) {
            const length = Math.max(1, Math.min(end - count, lineLength))
            res.push(lineNo() + ' ' + c.red('^'.repeat(length)))
          }
          count += lineLength + 1
        }
      }
      break
    }
  }

  if (indent) {
    res = res.map((line) => ' '.repeat(indent) + line)
  }

  return res.join('\n')
}

function lineNo(no: number | string = '') {
  return c.gray(`${String(no).padStart(3, ' ')}|`)
}
