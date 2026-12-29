import type { CAC, Command } from 'cac'
import type { CliOptions } from './cli-api'
import type { CLIOption, CLIOptions as CLIOptionsConfig } from './cli-config'
import { toArray } from '@vitest/utils/helpers'
import cac from 'cac'
import { normalize, resolve } from 'pathe'
import { disableDefaultColors } from 'tinyrainbow'
import { version } from '../../../package.json' with { type: 'json' }
import { isAgent, isForceColor } from '../../utils/env'
import { cliOptionsConfig, collectCliOptionsConfig, explainCliOptionsConfig } from './cli-config'
import { setupTabCompletions } from './completions'

// removed from the config types, but still reported as deprecated when the config is resolved
const DEPRECATED_NESTED_OPTIONS = [
  'browser.api',
  'browser.fileParallelism',
  'browser.isolate',
  'cache.dir',
  'experimental.fsModuleCache',
  'experimental.fsModuleCachePath',
]

function resolveNestedName(rootOption: CLIOption<any>, name: string): string | null {
  if (DEPRECATED_NESTED_OPTIONS.some((key) => name === key || name.startsWith(`${key}.`))) {
    return name
  }
  const [root, ...keys] = name.split('.')
  const path = [root]
  let option = rootOption
  for (let i = 0; i < keys.length; i++) {
    const subcommands: CLIOptionsConfig<any> = ('subcommands' in option && option.subcommands) || {}
    const key = Object.keys(subcommands).find(
      (key) => key === keys[i] || toKebabCase(key) === keys[i],
    )
    if (!key) {
      return option.allowCustomKeys ? [...path, ...keys.slice(i)].join('.') : null
    }
    path.push(key)
    const subcommand = subcommands[key]
    // a config option that is not documented in the CLI
    if (!subcommand) {
      return [...path, ...keys.slice(i + 1)].join('.')
    }
    option = subcommand
  }
  return path.join('.')
}

function toKebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)
}

function addCommand(cli: CAC | Command, name: string, option: CLIOption<any>) {
  const commandName = option.alias || name
  let command = option.shorthand ? `-${option.shorthand}, --${commandName}` : `--${commandName}`
  if ('argument' in option) {
    command += ` ${option.argument}`
  }

  function transform(value: unknown) {
    if (!option.array && Array.isArray(value)) {
      const received = value.map((s) => (typeof s === 'string' ? `"${s}"` : s)).join(', ')
      throw new Error(`Expected a single value for option "${command}", received [${received}]`)
    }
    value = removeQuotes(value)
    if (option.transform) {
      return option.transform(value)
    }
    if (option.array) {
      return toArray(value)
    }
    if (option.normalize) {
      return normalize(String(value))
    }
    return value
  }

  const hasSubcommands = 'subcommands' in option && option.subcommands

  if (option.description) {
    let description = option.description.replace(/\[.*\]\((.*)\)/, '$1').replace(/`/g, '')

    if (hasSubcommands) {
      description += `. Use '--help --${commandName}' for more info.`
    }

    cli.option(command, description, {
      type: transform,
      string: option.string,
      resolveNestedName: (name) => resolveNestedName(option, name),
    })
  }

  if (hasSubcommands) {
    for (const commandName in option.subcommands) {
      const subcommand = option.subcommands[commandName]
      if (subcommand) {
        addCommand(cli, `${name}.${commandName}`, subcommand)
      }
    }
  }
}

export interface CliParseOptions {
  allowUnknownOptions?: boolean
}

function addCliOptions(cli: CAC | Command, options: CLIOptionsConfig<any>) {
  for (const [optionName, option] of Object.entries(options)) {
    if (option) {
      addCommand(cli, optionName, option)
    }
  }
}

export function createCLI(options: CliParseOptions = {}): CAC {
  if (isAgent && !isForceColor()) {
    disableDefaultColors()
  }

  const cli = cac('vitest')

  cli.version(version)

  addCliOptions(cli, cliOptionsConfig)

  cli.help((info) => {
    const helpSection = info.find((current) =>
      current.title?.startsWith('For more info, run any command'),
    )

    if (helpSection) {
      helpSection.body += '\n  $ vitest --help --expand-help'
    }

    const options = info.find((current) => current.title === 'Options')

    if (typeof options !== 'object') {
      return info
    }

    const helpIndex = process.argv.findIndex((arg) => arg === '--help')
    const subcommands = process.argv.slice(helpIndex + 1)

    const defaultOutput = options.body
      .split('\n')
      .filter((line) => /^\s+--\S+\./.test(line) === false)
      .join('\n')

    // Filter out options with dot-notation if --help is not called with a subcommand (default behavior)
    if (subcommands.length === 0) {
      options.body = defaultOutput
      return info
    }

    if (
      subcommands.length === 1 &&
      (subcommands[0] === '--expand-help' || subcommands[0] === '--expandHelp')
    ) {
      return info
    }

    const subcommandMarker = '$SUB_COMMAND_MARKER$'

    const banner = info.find((current) => /^vitest\/\d+\.\d+\.\d+$/.test(current.body))
    function addBannerWarning(warning: string) {
      if (typeof banner?.body === 'string') {
        if (banner?.body.includes(warning)) {
          return
        }

        banner.body = `${banner.body}\n WARN: ${warning}`
      }
    }

    // If other subcommand combinations are used, only show options for the subcommand
    for (let i = 0; i < subcommands.length; i++) {
      const subcommand = subcommands[i]

      // --help --expand-help can't be called with multiple subcommands and is handled above
      if (subcommand === '--expand-help' || subcommand === '--expandHelp') {
        addBannerWarning(
          '--expand-help subcommand ignored because, when used with --help, it must be the only subcommand',
        )
        continue
      }

      // Mark the help section for the subcommands
      if (subcommand.startsWith('--')) {
        options.body = options.body
          .split('\n')
          .map((line) => (line.trim().startsWith(subcommand) ? `${subcommandMarker}${line}` : line))
          .join('\n')
      }
    }

    // Filter based on the marked options to preserve the original sort order
    options.body = options.body
      .split('\n')
      .map((line) => (line.startsWith(subcommandMarker) ? line.split(subcommandMarker)[1] : ''))
      .filter((line) => line.length !== 0)
      .join('\n')

    if (!options.body) {
      addBannerWarning('no options were found for your subcommands so we printed the whole output')
      options.body = defaultOutput
    }

    return info
  })

  cli.command('run [...filters]', 'Run tests once, without watch mode', options).action(run)

  cli
    .command('related [...filters]', 'Run only the tests that import the source files', options)
    .action(runRelated)

  cli
    .command('watch [...filters]', 'Run tests and rerun them when files change', options)
    .action(watch)

  cli.command('dev [...filters]', 'Alias of watch', options).action(watch)

  cli.command('bench [...filters]', 'Run only benchmarks', options).action(benchmark)

  cli
    .command(
      'init <project>',
      'Set up "browser" mode, or instructions for coding "agents"',
      options,
    )
    .action(init)

  cli
    .command(
      'doctor [...filters]',
      'Find a faster config by running the tests with different options',
      options,
    )
    .action(doctorCommand)

  addCliOptions(
    cli
      .command('list [...filters]', 'Print the matching tests without running them', options)
      .action((filters, options) => collect(filters, options)),
    collectCliOptionsConfig,
  )

  addCliOptions(
    cli
      .command(
        'explain [...files]',
        'Show what files load, how imports are resolved and what makes them slow',
        options,
      )
      .action(explainCommand),
    explainCliOptionsConfig,
  )

  cli
    .command('[...filters]', 'Run tests, in watch mode if the terminal is interactive', options)
    .action((filters, options) => start(filters, options))

  setupTabCompletions(cli)
  return cli
}

function removeQuotes<T>(str: T): T {
  if (typeof str !== 'string') {
    if (Array.isArray(str)) {
      return str.map(removeQuotes) as unknown as T
    }
    return str
  }
  if (str[0] === '"' && str.endsWith('"')) {
    return str.slice(1, -1) as unknown as T
  }
  if (str.startsWith(`'`) && str.endsWith(`'`)) {
    return str.slice(1, -1) as unknown as T
  }
  return str
}

function splitArgv(argv: string): string[] {
  const reg = /(['"])(?:(?!\1).)+\1/g
  argv = argv.replace(reg, (match) => match.replace(/\s/g, '\x00'))
  return argv.split(' ').map((arg: string) => {
    arg = arg.replace(/\0/g, ' ')
    return removeQuotes(arg)
  })
}

export function parseCLI(
  argv: string | string[],
  config: CliParseOptions = {},
): {
  filter: string[]
  options: CliOptions
} {
  const arrayArgs = typeof argv === 'string' ? splitArgv(argv) : argv
  if (arrayArgs[0] !== 'vitest') {
    throw new Error(`Expected "vitest" as the first argument, received "${arrayArgs[0]}"`)
  }
  arrayArgs[0] = '/index.js'
  arrayArgs.unshift('node')
  const cli = createCLI(config)
  let { args, options } = cli.parse(arrayArgs, {
    run: false,
  })
  const command = cli.matchedCommand
  if (command) {
    command.checkUnknownOptions()
    command.checkOptionValue()
    command.checkRequiredArgs()
  }
  if (arrayArgs[2] === 'watch' || arrayArgs[2] === 'dev') {
    options.watch = true
  }
  if (arrayArgs[2] === 'run' && !options.watch) {
    options.run = true
  }
  if (arrayArgs[2] === 'related') {
    options.related = args
    options.passWithNoTests ??= true
    args = []
  }
  return {
    filter: args as string[],
    options,
  }
}

async function runRelated(relatedFiles: string[] | string, argv: CliOptions): Promise<void> {
  argv.related = relatedFiles
  argv.passWithNoTests ??= true
  await start([], argv)
}

async function watch(cliFilters: string[], options: CliOptions): Promise<void> {
  options.watch = true
  await start(cliFilters, options)
}

async function run(cliFilters: string[], options: CliOptions): Promise<void> {
  // "vitest run --watch" should still be watch mode
  options.run = !options.watch

  await start(cliFilters, options)
}

async function benchmark(cliFilters: string[], options: CliOptions): Promise<void> {
  options.benchmarkOnly = true
  options.coverage ??= {}
  options.coverage.enabled = false
  await start(cliFilters, options)
}

function normalizeCliOptions(cliFilters: string[], argv: CliOptions): CliOptions {
  if (argv.exclude) {
    argv.cliExclude = toArray(argv.exclude)
    delete argv.exclude
  }
  if (cliFilters.some((filter) => filter.includes(':'))) {
    argv.includeTaskLocation ??= true
  }

  if (typeof argv.typecheck?.only === 'boolean') {
    argv.typecheck.enabled ??= true
  }
  if (argv.clearCache || argv.listTags) {
    argv.watch = false
    argv.run = true
  }

  return argv
}

async function start(cliFilters: string[], options: CliOptions): Promise<void> {
  try {
    const { startVitest } = await import('./cli-api')
    const ctx = await startVitest(
      cliFilters.map(normalize),
      normalizeCliOptions(cliFilters, options),
      undefined,
      { cliArgs: process.argv.slice(2) },
    )
    if (!ctx.shouldKeepServer()) {
      await ctx.exit()
    }
  } catch (e) {
    const { errorBanner } = await import('../reporters/renderers/utils')
    console.error(`\n${errorBanner('Startup Error')}`)
    console.error(e)
    console.error('\n\n')

    process.exitCode ??= 1

    process.exit()
  }
}

async function doctorCommand(cliFilters: string[], options: CliOptions): Promise<void> {
  try {
    const { doctor } = await import('./doctor')
    await doctor(cliFilters.map(normalize), normalizeCliOptions(cliFilters, options))
    process.exit()
  } catch (e) {
    const { errorBanner } = await import('../reporters/renderers/utils')
    console.error(`\n${errorBanner('Doctor Error')}`)
    console.error(e)
    console.error('\n\n')

    process.exitCode ??= 1
    process.exit()
  }
}

async function explainCommand(files: string[], options: CliOptions): Promise<void> {
  try {
    const { explain } = await import('./explain')
    await explain(files.map(normalize), normalizeCliOptions([], options))
  } catch (e) {
    const { errorBanner } = await import('../reporters/renderers/utils')
    console.error(`\n${errorBanner('Explain Error')}`)
    console.error(e)
    console.error('\n\n')

    process.exitCode ??= 1
    process.exit()
  }
}

async function init(project: string, options: CliOptions) {
  if (project === 'browser') {
    const { create } = await import('../../create/browser/creator')
    await create()
    return
  }
  if (project === 'agents') {
    const { create } = await import('../../create/agents')
    await create(resolve(options.root || process.cwd()))
    return
  }
  console.error(
    new Error(
      'Only "browser" and "agents" are supported. Use "vitest init browser" to set up browser mode, or "vitest init agents" to add instructions for coding agents to AGENTS.md.',
    ),
  )
  process.exit(1)
}

async function collect(cliFilters: string[], options: CliOptions): Promise<void> {
  try {
    const { prepareVitest, processCollected, outputFileList, validateJsonOption } =
      await import('./cli-api')
    validateJsonOption(options.json)
    const ctx = await prepareVitest(
      {
        ...normalizeCliOptions(cliFilters, options),
        watch: false,
        run: true,
      },
      undefined,
      undefined,
      cliFilters,
    )
    if (!options.filesOnly) {
      const { testModules: tests, unhandledErrors: errors } = await ctx.collect(
        cliFilters.map(normalize),
        {
          staticParse: options.staticParse,
          staticParseConcurrency: options.staticParseConcurrency,
        },
      )

      if (errors.length) {
        console.error('\nThere were unhandled errors during test collection')
        errors.forEach((e) => console.error(e))
        console.error('\n\n')
        await ctx.close()
        return
      }

      processCollected(ctx, tests, options)
    } else {
      const files = await ctx._shardSpecifications(
        await ctx.getRelevantTestSpecifications(cliFilters.map(normalize)),
      )
      outputFileList(files, options)
    }

    await ctx.close()
  } catch (e) {
    const { errorBanner } = await import('../reporters/renderers/utils')
    console.error(`\n${errorBanner('Collect Error')}`)
    console.error(e)
    console.error('\n\n')

    process.exitCode ??= 1

    process.exit()
  }
}
