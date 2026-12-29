import { expect, test } from 'vitest'
import { createCLI, parseCLI, ReportersMap, resolveConfig, rolldownVersion } from 'vitest/node'

const vitestCli = createCLI()

function parseArguments(commands: string, full = false) {
  const cliArgs = commands.trim().replace(/\s+/g, ' ').split(' ')
  const { options, args } = vitestCli.parse(['node', '/index.js', ...cliArgs], {
    run: false,
  })
  // remove -- and color from the options since they are always present
  if (!full) {
    delete options['--']
    delete options.color
  }

  return { options, args, matchedCommand: vitestCli.matchedCommand }
}

function getCLIOptions(commands: string) {
  return parseArguments(commands).options
}

const enabled = { enabled: true }
const disabled = { enabled: false }

test('top level nested options return boolean', async () => {
  expect(getCLIOptions('--coverage --browser --typecheck')).toEqual({
    coverage: enabled,
    browser: enabled,
    typecheck: enabled,
  })
})

test('negated top level nested options return boolean', async () => {
  expect(getCLIOptions('--no-coverage --no-browser --no-typecheck')).toEqual({
    coverage: disabled,
    browser: disabled,
    typecheck: disabled,
  })
})

test('nested coverage options have correct types', async () => {
  expect(
    getCLIOptions(`
    --coverage.enabled=true
    --coverage.clean false
    --coverage.cleanOnRerun true
    --coverage.reportOnFailure
    --coverage.allowExternal false
    --coverage.skipFull
    --coverage.thresholds.autoUpdate true
    --coverage.thresholds.perFile
    ${/* even non-boolean should be treated as boolean */ ''}
    --coverage.thresholds.100 25

    --coverage.provider v8
    --coverage.changed HEAD
    --coverage.reporter text
    --coverage.reportsDirectory .\\dist\\coverage
    --coverage.customProviderModule=./folder/coverage.js

    --coverage.ignoreClassMethods method1
    --coverage.ignoreClassMethods method2
    --coverage.mcdc

    --coverage.processingConcurrency 2
    --coverage.thresholds.statements 80
    --coverage.thresholds.lines 100
    --coverage.thresholds.functions 30
    --coverage.thresholds.branches 25
    --coverage.thresholds.mcdc 20

    --coverage.watermarks.statements 50,80
    --coverage.watermarks.lines=30,40
    --coverage.watermarks.branches=70,80
    --coverage.watermarks.functions 20,60
    --coverage.watermarks.mcdc 10,90
  `).coverage,
  ).toEqual({
    enabled: true,
    reporter: ['text'],
    provider: 'v8',
    changed: 'HEAD',
    clean: false,
    cleanOnRerun: true,
    reportsDirectory: 'dist/coverage',
    customProviderModule: 'folder/coverage.js',
    reportOnFailure: true,
    allowExternal: false,
    skipFull: true,
    ignoreClassMethods: ['method1', 'method2'],
    mcdc: true,
    processingConcurrency: 2,
    thresholds: {
      statements: 80,
      lines: 100,
      functions: 30,
      branches: 25,
      mcdc: 20,
      perFile: true,
      autoUpdate: true,
      100: true,
    },
    watermarks: {
      statements: [50, 80],
      lines: [30, 40],
      branches: [70, 80],
      functions: [20, 60],
      mcdc: [10, 90],
    },
  })
})

test('correctly normalizes methods to be an array', async () => {
  expect(
    getCLIOptions(`
    --coverage.ignoreClassMethods method2
    --coverage.include pattern
    --coverage.exclude pattern
  `),
  ).toMatchObject({
    coverage: {
      ignoreClassMethods: ['method2'],
      include: ['pattern'],
      exclude: ['pattern'],
    },
  })
})

test('fails when an array is passed down for a single value', async () => {
  expect(() =>
    getCLIOptions('--coverage.provider v8 --coverage.provider istanbul'),
  ).toThrowErrorMatchingInlineSnapshot(
    `[Error: Expected a single value for option "--coverage.provider <name>", received ["v8", "istanbul"]]`,
  )
})

test('coverage autoUpdate accepts boolean values from CLI', async () => {
  expect(
    getCLIOptions('--coverage.thresholds.autoUpdate true').coverage.thresholds.autoUpdate,
  ).toBe(true)
  expect(
    getCLIOptions('--coverage.thresholds.autoUpdate false').coverage.thresholds.autoUpdate,
  ).toBe(false)
  expect(getCLIOptions('--coverage.thresholds.autoUpdate yes').coverage.thresholds.autoUpdate).toBe(
    true,
  )
  expect(getCLIOptions('--coverage.thresholds.autoUpdate no').coverage.thresholds.autoUpdate).toBe(
    false,
  )
})

test("even if coverage is boolean, don't fail", () => {
  expect(getCLIOptions('--coverage --coverage.provider v8').coverage).toEqual({
    enabled: true,
    provider: 'v8',
  })
})

test('array options', () => {
  expect(getCLIOptions('--reporter json --coverage.reporter=html --coverage.exclude utils'))
    .toMatchInlineSnapshot(`
    {
      "coverage": {
        "exclude": [
          "utils",
        ],
        "reporter": [
          "html",
        ],
      },
      "reporter": [
        "json",
      ],
    }
  `)

  expect(
    getCLIOptions(`
  --reporter json
  --reporter=default
  --coverage.reporter=json
  --coverage.reporter html
  --coverage.exclude=utils
  --coverage.exclude=components
  `),
  ).toMatchInlineSnapshot(`
    {
      "coverage": {
        "exclude": [
          "utils",
          "components",
        ],
        "reporter": [
          "json",
          "html",
        ],
      },
      "reporter": [
        "json",
        "default",
      ],
    }
  `)
})

test('hookTimeout is parsed correctly', () => {
  expect(getCLIOptions('--hookTimeout 1000')).toEqual({ hookTimeout: 1000 })
  expect(getCLIOptions('--hook-timeout 1000')).toEqual({ hookTimeout: 1000 })
  expect(getCLIOptions('--hook-timeout=1000')).toEqual({ hookTimeout: 1000 })
  expect(getCLIOptions('--hookTimeout=1000')).toEqual({ hookTimeout: 1000 })
})

test('teardownTimeout is parsed correctly', () => {
  expect(getCLIOptions('--teardownTimeout 1000')).toEqual({ teardownTimeout: 1000 })
  expect(getCLIOptions('--teardown-timeout 1000')).toEqual({ teardownTimeout: 1000 })
  expect(getCLIOptions('--teardownTimeout=1000')).toEqual({ teardownTimeout: 1000 })
  expect(getCLIOptions('--teardown-timeout=1000')).toEqual({ teardownTimeout: 1000 })
})

test('slowTestThreshold is parsed correctly', () => {
  expect(getCLIOptions('--slowTestThreshold 1000')).toEqual({ slowTestThreshold: 1000 })
  expect(getCLIOptions('--slow-test-threshold 1000')).toEqual({ slowTestThreshold: 1000 })
  expect(getCLIOptions('--slowTestThreshold=1000')).toEqual({ slowTestThreshold: 1000 })
  expect(getCLIOptions('--slow-test-threshold=1000')).toEqual({ slowTestThreshold: 1000 })
})

test('maxConcurrency is parsed correctly', () => {
  expect(getCLIOptions('--maxConcurrency 1000')).toEqual({ maxConcurrency: 1000 })
  expect(getCLIOptions('--max-concurrency 1000')).toEqual({ maxConcurrency: 1000 })
  expect(getCLIOptions('--maxConcurrency=1000')).toEqual({ maxConcurrency: 1000 })
  expect(getCLIOptions('--max-concurrency=1000')).toEqual({ maxConcurrency: 1000 })
})

test('bail is parsed correctly', () => {
  expect(getCLIOptions('--bail')).toEqual({ bail: 1 })
  expect(getCLIOptions('--bail --run')).toEqual({ bail: 1, run: true })
  expect(getCLIOptions('--bail 2')).toEqual({ bail: 2 })
  expect(getCLIOptions('--bail=2')).toEqual({ bail: 2 })
  expect(getCLIOptions('--bail=0')).toEqual({ bail: 0 })

  expect(() => getCLIOptions('--bail example.test.ts')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: Unexpected value "--bail=example.test.ts". Use "--bail=1 example.test.ts" instead.]`,
  )
})

test('project is parsed correctly', () => {
  // cac copies the raw value to the shorthand key, it is ignored by vitest
  expect(getCLIOptions('--project space_1')).toEqual({ project: ['space_1'], p: 'space_1' })
  expect(getCLIOptions('--project=space_1')).toEqual({ project: ['space_1'], p: 'space_1' })
  expect(getCLIOptions('-p space_1')).toEqual({ project: ['space_1'], p: 'space_1' })
  expect(getCLIOptions('-p=space_1')).toEqual({ project: ['space_1'], p: 'space_1' })
  expect(getCLIOptions('-p space_1 -p space_2')).toEqual({
    project: ['space_1', 'space_2'],
    p: ['space_1', 'space_2'],
  })
})

test('seed keeps the value as a string', () => {
  expect(getCLIOptions('--seed 007')).toEqual({ seed: '007' })
  expect(getCLIOptions('--seed=9007199254740993')).toEqual({ seed: '9007199254740993' })
  expect(getCLIOptions('--seed 1e3')).toEqual({ seed: '1e3' })
  expect(getCLIOptions('--seed 9fd1f22a4c1e0b7d2f63a8e5c4b9d0a1e2f3c4b5')).toEqual({
    seed: '9fd1f22a4c1e0b7d2f63a8e5c4b9d0a1e2f3c4b5',
  })
})

test('replaySeed keeps a seed with only digits as a string', () => {
  expect(getCLIOptions('--replay-seed 0123456789012345')).toEqual({
    replaySeed: '0123456789012345',
  })
  expect(getCLIOptions('--replaySeed=9007199254740993')).toEqual({
    replaySeed: '9007199254740993',
  })
  expect(getCLIOptions('--replay-seed 3fa2c9e1b07d5a44 --repeats 99')).toEqual({
    replaySeed: '3fa2c9e1b07d5a44',
    repeats: 99,
  })
})

test('injectCjsGlobals is parsed correctly', () => {
  expect(getCLIOptions('--injectCjsGlobals')).toEqual({ injectCjsGlobals: true })
  expect(getCLIOptions('--inject-cjs-globals')).toEqual({ injectCjsGlobals: true })
  expect(getCLIOptions('--injectCjsGlobals=false')).toEqual({ injectCjsGlobals: false })
  expect(getCLIOptions('--no-inject-cjs-globals')).toEqual({ injectCjsGlobals: false })
})

test('cache is parsed correctly', () => {
  expect(getCLIOptions('--cache')).toEqual({ cache: true })
  expect(getCLIOptions('--no-cache')).toEqual({ cache: false })
  expect(getCLIOptions('--cache=false')).toEqual({ cache: false })
})

test('shuffle is parsed correctly', () => {
  expect(getCLIOptions('--sequence.shuffle')).toEqual({ sequence: { shuffle: true } })
  expect(getCLIOptions('--sequence.shuffle=false')).toEqual({ sequence: { shuffle: false } })
  expect(getCLIOptions('--sequence.shuffle.files --sequence.shuffle.tests')).toEqual({
    sequence: { shuffle: { files: true, tests: true } },
  })
  expect(getCLIOptions('--sequence.shuffle.files=false --sequence.shuffle.tests=false')).toEqual({
    sequence: { shuffle: { files: false, tests: false } },
  })
})

test('typecheck correctly passes down arguments', () => {
  const { options, args } = parseArguments('--typecheck some.name.ts')
  expect(options).toEqual({ typecheck: { enabled: true } })
  expect(args).toEqual(['some.name.ts'])
})

test('browser as implicit boolean', () => {
  const { options, args } = parseArguments('--browser', false)
  expect(options).toEqual({ browser: { enabled: true } })
  expect(args).toEqual([])
})

test('browser as explicit boolean', () => {
  const { options, args } = parseArguments('--browser=true', false)
  expect(options).toEqual({ browser: { enabled: true } })
  expect(args).toEqual([])
})

test('browser as explicit boolean with space', () => {
  const { options, args } = parseArguments('--browser true', false)
  expect(options).toEqual({ browser: { enabled: true } })
  expect(args).toEqual([])
})

test('browser by name', () => {
  const { options, args } = parseArguments('--browser=firefox', false)

  expect(args).toEqual([])
  expect(options).toEqual({ browser: { name: 'firefox' } })
})

test('browser.detailsPanelPosition is parsed correctly', () => {
  expect(getCLIOptions('--browser.detailsPanelPosition=bottom')).toEqual({
    browser: { detailsPanelPosition: 'bottom' },
  })
  expect(getCLIOptions('--browser.detailsPanelPosition right')).toEqual({
    browser: { detailsPanelPosition: 'right' },
  })
  expect(getCLIOptions('--browser.detailsPanelPosition=bottom')).toEqual({
    browser: { detailsPanelPosition: 'bottom' },
  })
})

test('browser.locators are passed correctly', () => {
  expect(getCLIOptions('--browser.locators')).toEqual({
    browser: { locators: {} },
  })
  expect(getCLIOptions('--browser.locators.exact')).toEqual({
    browser: { locators: { exact: true } },
  })
})

test('browser.traceView boolean is parsed as mode', () => {
  expect(getCLIOptions('--browser.traceView')).toEqual({
    browser: { traceView: { mode: 'on' } },
  })
  expect(getCLIOptions('--browser.traceView=false')).toEqual({
    browser: { traceView: { mode: 'off' } },
  })
  expect(getCLIOptions('--browser.traceView.mode=failure-only')).toEqual({
    browser: { traceView: { mode: 'failure-only' } },
  })
})

test('browser.traceView keeps the following filter', () => {
  const { options, args } = parseArguments('--browser.traceView basic.test.ts')
  expect(options).toEqual({ browser: { traceView: { mode: 'on' } } })
  expect(args).toEqual(['basic.test.ts'])
})

test('clearScreen', async (ctx) => {
  // skip vm since rolldown native modules break due to RegExp instance
  // https://github.com/vitest-dev/vitest/issues/8754#issuecomment-3727583957
  ctx.skip(!!rolldownVersion && ctx.task.file.projectName === 'vmThreads')

  const examples = [
    // vitest cli | vite clearScreen
    ['--clearScreen', undefined],
    ['--clearScreen', true],
    ['--clearScreen', false],
    ['--no-clearScreen', undefined],
    ['--no-clearScreen', true],
    ['--no-clearScreen', false],
    ['', undefined],
    ['', true],
    ['', false],
  ] as const
  const results = examples.map(async ([vitestClearScreen, viteClearScreen]) => {
    const vitestConfig = getCLIOptions(vitestClearScreen)
    vitestConfig.config = false
    const config = await resolveConfig(vitestConfig, {
      clearScreen: viteClearScreen,
    })
    return config.test.clearScreen
  })
  expect(await Promise.all(results)).toMatchInlineSnapshot(`
    [
      true,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      false,
    ]
  `)
})

test('merge-reports', () => {
  expect(getCLIOptions('--merge-reports')).toEqual({ mergeReports: '.vitest/blob' })
  expect(getCLIOptions('--merge-reports=different-folder')).toEqual({
    mergeReports: 'different-folder',
  })
  expect(getCLIOptions('--merge-reports different-folder')).toEqual({
    mergeReports: 'different-folder',
  })
})

test('configure expect', () => {
  expect(() => getCLIOptions('vitest --expect.poll=1000')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: Unexpected value for --expect.poll: true. If you need to configure timeout, use --expect.poll.timeout=<timeout>]`,
  )
  expect(() => getCLIOptions('vitest --expect=1000')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: Unexpected value for --expect: true. If you need to configure expect options, use --expect.{name}=<value> syntax]`,
  )
  expect(getCLIOptions('vitest --expect.poll.interval=100 --expect.poll.timeout=300')).toEqual({
    expect: {
      poll: {
        interval: 100,
        timeout: 300,
      },
    },
  })
  expect(getCLIOptions('vitest --expect.requireAssertions')).toEqual({
    expect: {
      requireAssertions: true,
    },
  })
})

test('silent', () => {
  expect(getCLIOptions('--silent')).toEqual({ silent: true })
  expect(getCLIOptions('--silent=true')).toEqual({ silent: true })
  expect(getCLIOptions('--silent=yes')).toEqual({ silent: true })

  expect(getCLIOptions('--silent=false')).toEqual({ silent: false })
  expect(getCLIOptions('--silent=no')).toEqual({ silent: false })

  expect(getCLIOptions('--silent=passed-only')).toEqual({ silent: 'passed-only' })
  expect(getCLIOptions('--silent=true example.test.ts')).toEqual({ silent: true })

  expect(() => getCLIOptions('--silent example.test.ts')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: Unexpected value "--silent=example.test.ts". Use "--silent=true example.test.ts" instead.]`,
  )
})

test('shrink', () => {
  expect(getCLIOptions('--shrink')).toEqual({ shrink: true })
  expect(getCLIOptions('--shrink=true')).toEqual({ shrink: true })
  expect(getCLIOptions('--shrink=yes')).toEqual({ shrink: true })

  expect(getCLIOptions('--no-shrink')).toEqual({ shrink: false })
  expect(getCLIOptions('--shrink=false')).toEqual({ shrink: false })
  expect(getCLIOptions('--shrink=no')).toEqual({ shrink: false })

  expect(getCLIOptions('--shrink=5000')).toEqual({ shrink: 5000 })
  expect(getCLIOptions('--shrink 5000')).toEqual({ shrink: 5000 })
})

test('public parseCLI works correctly', () => {
  expect(parseCLI('vitest dev')).toEqual({
    filter: [],
    options: {
      watch: true,
      '--': [],
      color: true,
    },
  })
  expect(parseCLI('vitest watch')).toEqual({
    filter: [],
    options: {
      watch: true,
      '--': [],
      color: true,
    },
  })
  expect(parseCLI('vitest run')).toEqual({
    filter: [],
    options: {
      run: true,
      '--': [],
      color: true,
    },
  })
  expect(parseCLI('vitest run --watch')).toEqual({
    filter: [],
    options: {
      watch: true,
      w: true,
      '--': [],
      color: true,
    },
  })
  expect(parseCLI('vitest related ./some-files.js')).toEqual({
    filter: [],
    options: {
      passWithNoTests: true,
      related: ['./some-files.js'],
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest --coverage --browser=chrome')).toEqual({
    filter: [],
    options: {
      coverage: { enabled: true },
      browser: { name: 'chrome' },
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest ./tests.js --coverage')).toEqual({
    filter: ['./tests.js'],
    options: {
      coverage: { enabled: true },
      '--': [],
      color: true,
    },
  })

  expect(
    parseCLI('vitest ./tests.js --coverage --custom-options', { allowUnknownOptions: true }),
  ).toEqual({
    filter: ['./tests.js'],
    options: {
      coverage: { enabled: true },
      customOptions: true,
      '--': [],
      color: true,
    },
  })

  expect(() => {
    parseCLI('node --test --coverage --browser --typecheck')
  }).toThrow(`Expected "vitest" as the first argument, received "node"`)

  expect(parseCLI('vitest --project=space_1 --project=space_2')).toEqual({
    filter: [],
    options: {
      project: ['space_1', 'space_2'],
      p: ['space_1', 'space_2'],
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest -p space_1 -p space_2')).toEqual({
    filter: [],
    options: {
      project: ['space_1', 'space_2'],
      p: ['space_1', 'space_2'],
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest --project="space 1"')).toEqual({
    filter: [],
    options: {
      project: ['space 1'],
      p: '"space 1"',
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest "--project=space 1"')).toEqual({
    filter: [],
    options: {
      project: ['space 1'],
      p: 'space 1',
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest --project "space 1"')).toEqual({
    filter: [],
    options: {
      project: ['space 1'],
      p: 'space 1',
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest --project="space 1" --project="space 2"')).toEqual({
    filter: [],
    options: {
      project: ['space 1', 'space 2'],
      p: ['"space 1"', '"space 2"'],
      '--': [],
      color: true,
    },
  })

  expect(
    parseCLI(
      'vitest ./test-1.js ./test-2.js --project="space 1" --project="space 2" --project="space 3"',
    ),
  ).toEqual({
    filter: ['./test-1.js', './test-2.js'],
    options: {
      project: ['space 1', 'space 2', 'space 3'],
      p: ['"space 1"', '"space 2"', '"space 3"'],
      '--': [],
      color: true,
    },
  })

  expect(parseCLI('vitest --exclude=docs --exclude=demo')).toEqual({
    filter: [],
    options: {
      exclude: ['docs', 'demo'],
      '--': [],
      color: true,
    },
  })
})

test('public parseCLI validates options and required arguments like the CLI', () => {
  expect(() => parseCLI('vitest --not-a-real-option')).toThrow('Unknown option `--notA-realOption`')
  expect(() => parseCLI('vitest --pool')).toThrow('option `--pool <pool>` value is missing')
  expect(() => parseCLI('vitest run --pool')).toThrow('option `--pool <pool>` value is missing')
  expect(() => parseCLI('vitest init')).toThrow(
    'missing required args for command `init <project>`',
  )

  expect(
    parseCLI('vitest --not-a-real-option', { allowUnknownOptions: true }).options,
  ).toMatchObject({
    'notA-realOption': true,
  })
  expect(parseCLI('vitest --pool=forks').options).toMatchObject({ pool: 'forks' })
  expect(parseCLI('vitest init browser').filter).toEqual(['browser'])
  expect(parseCLI('vitest init --help --typo').options).toMatchObject({ help: true })
  expect(parseCLI('vitest --version --pool').options).toMatchObject({ version: true })
})

test.each(['', 'run', 'list'])('sinceLastRun accepts both spellings (%s)', (command) => {
  for (const flag of ['--sinceLastRun', '--since-last-run']) {
    expect(getCLIOptions(`${command} ${flag}`)).toEqual({ sinceLastRun: true })
    expect(getCLIOptions(`${command} ${flag.replace('--', '--no-')}`)).toEqual({
      sinceLastRun: false,
    })
  }
})

test.each([
  ['--since-last-run', 'sinceLastRun'],
  ['--last-failed', 'lastFailed'],
  ['--pass-with-no-tests', 'passWithNoTests'],
])('%s does not consume the file filter', (flag, option) => {
  const { filter, options } = parseCLI(`vitest run ${flag} src/a.test.ts`)
  expect(filter).toEqual(['src/a.test.ts'])
  expect(options).toMatchObject({ [option]: true })

  const disabled = parseCLI(`vitest run ${flag} false src/a.test.ts`)
  expect(disabled.filter).toEqual(['src/a.test.ts'])
  expect(disabled.options).toMatchObject({ [option]: false })
})

test('every nested option accepts both spellings', () => {
  const toKebabCase = (name: string) => name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)
  const options = createCLI().globalCommand.options.filter(
    (option) => option.name.includes('.') && toKebabCase(option.name) !== option.name,
  )
  expect(options.length).toBeGreaterThan(0)
  for (const { name, isBoolean } of options) {
    const suffixes = isBoolean ? [[], ['false']] : [['1']]
    for (const suffix of suffixes) {
      const parse = (flag: string) =>
        parseCLI(['vitest', 'run', `--${flag}`, ...suffix, 'a.test.ts'])
      const expected = parse(name)
      expect(expected.filter).toEqual(['a.test.ts'])
      expect(parse(toKebabCase(name)), name).toEqual(expected)
    }
    expect(parseCLI(`vitest --no-${toKebabCase(name)}`), name).toEqual(
      parseCLI(`vitest --no-${name}`),
    )
  }
})

test.each([
  ['--expect.require-assertion', '--expect.require-assertion'],
  ['--experimental.fsCache', '--experimental.fsCache'],
  ['--no-coverage.skipFul', '--coverage.skipFul'],
  ['--coverage.thresholds.line=80', '--coverage.thresholds.line'],
  ['--coverage.thresholds.src/**.lines=80', '--coverage.thresholds.src/**.lines'],
  ['--open-telemetry.unknown', '--openTelemetry.unknown'],
  ['--root.nested=1', '--root.nested'],
  ['--pool.nested=1', '--pool.nested'],
])('unknown nested option %s throws an error', (flag, name) => {
  for (const command of ['', 'run ', 'list ']) {
    expect(() => parseCLI(`vitest ${command}${flag}`)).toThrow(`Unknown option \`${name}\``)
  }
  expect(() => parseCLI(`vitest ${flag}`, { allowUnknownOptions: true })).not.toThrow(
    'Unknown option',
  )
})

test('nested options with custom keys keep the keys as they are', () => {
  expect(getCLIOptions('--output-file.my-reporter=./report.txt')).toEqual({
    outputFile: { 'my-reporter': './report.txt' },
  })
})

test('nested config options without a CLI description are accepted', () => {
  expect(parseCLI('vitest --sequence.group-order=1').options).toMatchObject({
    sequence: { groupOrder: 1 },
  })
  expect(parseCLI('vitest --browser.viewport.width=100').options).toMatchObject({
    browser: { viewport: { width: 100 } },
  })
  expect(parseCLI('vitest --experimental.fsModuleCache').options).toMatchObject({
    experimental: { fsModuleCache: true },
  })
})

test.each(['', 'run', 'list'])('help uses camelCase for sinceLastRun (%s)', (command) => {
  const cli = createCLI()
  let helpText = ''
  cli.help((sections) => {
    helpText = sections.map((section) => section.body).join('\n')
  })
  cli.parse(['node', '/index.js', ...(command ? [command] : []), '--help'], { run: false })

  expect(new Set(helpText.match(/--since\S+/g))).toEqual(new Set(['--sinceLastRun']))
})

test('--help describes every command', () => {
  const cli = createCLI()
  let commands = ''
  cli.help((sections) => {
    commands = sections.find((section) => section.title === 'Commands')!.body
  })
  cli.parse(['node', '/index.js', '--help'], { run: false })

  expect(commands).toMatchInlineSnapshot(`
    "  run [...filters]      Run tests once, without watch mode
      related [...filters]  Run only the tests that import the source files
      watch [...filters]    Run tests and rerun them when files change
      dev [...filters]      Alias of watch
      bench [...filters]    Run only benchmarks
      init <project>        Set up "browser" mode, or instructions for coding "agents"
      doctor [...filters]   Find a faster config by running the tests with different options
      list [...filters]     Print the matching tests without running them
      explain [...files]    Show what files load, how imports are resolved and what makes them slow
      [...filters]          Run tests, in watch mode if the terminal is interactive
      complete [shell]      "
  `)
})

test('should include builtin reporters list', () => {
  let helpText = ''
  vitestCli.help((sections) => {
    for (const section of sections) {
      helpText += section.body
    }
  })
  vitestCli.parse(['node', '/index.js', '--help'], { run: false })
  const match = helpText.match(/--reporter[^(]*\(([^)]+)\)/)
  expect(match).not.toBeNull()

  const listed = match![1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const expected = Object.keys(ReportersMap)
  expect(new Set(listed)).toEqual(new Set(expected))
})

test('execArgv can be passed', async () => {
  expect(getCLIOptions('--execArgv=--cpu-prof')).toEqual({
    execArgv: ['--cpu-prof'],
  })

  expect(getCLIOptions('--execArgv=--cpu-prof --execArgv=--cpu-prof-dir=./cpu')).toEqual({
    execArgv: ['--cpu-prof', '--cpu-prof-dir=./cpu'],
  })
})
