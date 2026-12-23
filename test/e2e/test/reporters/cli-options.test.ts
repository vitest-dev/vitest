import { resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import { parseCLI } from 'vitest/node'
import { runInlineTests, runVitest } from '#test-utils'
import { trimReporterOutput } from './utils'

const reportersDir = resolve(import.meta.dirname, '../../fixtures/reporters')

describe('reporterOption', () => {
  test('overrides built-in reporter options from config', async () => {
    const { fs, stderr } = await runInlineTests(
      {
        'basic.test.ts': /* ts */ `
          import { test } from 'vitest'

          test('passes', () => {})
        `,
        'vitest.config.ts': /* ts */ `
          export default {
            test: {
              reporters: [['json', { outputFile: './.vitest/config.json' }]],
            },
          }
        `,
      },
      {
        reporters: 'none',
        $cliOptions: parseCLI(
          'vitest run --reporter=json --reporterOption.json.outputFile=./.vitest/cli.json',
        ).options,
      },
    )

    expect(stderr).toBe('')
    expect(JSON.parse(fs.readFile('.vitest/cli.json'))).toMatchObject({
      success: true,
      numTotalTests: 1,
      numPassedTests: 1,
    })
    expect(() => fs.readFile('.vitest/config.json')).toThrow()
  })

  test('overrides boolean reporter options and preserves config options', async () => {
    const { fs, stderr } = await runInlineTests(
      {
        'console.test.ts': /* ts */ `
          import { test } from 'vitest'

          test('logs', () => {
            console.log('hello from test')
          })
        `,
        'vitest.config.ts': /* ts */ `
          export default {
            test: {
              reporters: [[
                'junit',
                {
                  outputFile: './.vitest/junit.xml',
                  suiteName: 'configured-suite',
                  includeConsoleOutput: true,
                },
              ]],
            },
          }
        `,
      },
      {
        reporters: 'none',
        $cliOptions: parseCLI(
          'vitest run --reporter=junit --reporterOption.junit.includeConsoleOutput=false',
        ).options,
      },
    )

    expect(stderr).toBe('')
    const xml = fs.readFile('.vitest/junit.xml')
    expect(xml).toMatch(/<testsuites name="configured-suite"/)
    expect(xml).not.toMatch(/<system-out>/)
  })

  test('overrides default reporter options', async () => {
    const { stdout, stderr } = await runInlineTests(
      {
        'basic.test.ts': /* ts */ `
          import { test } from 'vitest'

          test('logs', () => {
            console.log('hello from test')
          })
        `,
      },
      {
        reporters: [['default', { silent: false }]],
        $cliOptions: parseCLI('vitest run --reporter=default --reporterOption.default.silent=true')
          .options,
      },
    )

    expect(stderr).toBe('')
    expect(trimReporterOutput(stdout)).toMatchInlineSnapshot(`
      "✓ basic.test.ts (1 test) [...]ms"
    `)
  })

  test('passes CLI options to blob reporter', async () => {
    const { ctx, stderr } = await runInlineTests(
      {
        'basic.test.ts': /* ts */ `
          import { test } from 'vitest'

          test('passes', () => {})
        `,
      },
      {
        reporters: 'none',
        $cliOptions: parseCLI('vitest run --reporter=blob --reporterOption.blob.label=linux')
          .options,
      },
    )

    expect(stderr).toBe('')
    expect(ctx?.config.mergeReportsLabel).toBe('linux')
  })

  test('passes CLI options to a custom reporter matched by static name', async () => {
    const { stdout, stderr } = await runInlineTests(
      {
        'reporter.ts': /* ts */ `
          import type { Reporter, Vitest } from 'vitest/node'

          export default class MyReporter implements Reporter {
            static name = 'mine'
            options: unknown
            ctx!: Vitest

            constructor(options: unknown) {
              this.options = options
            }

            onInit(ctx: Vitest) {
              this.ctx = ctx
            }

            onTestRunEnd() {
              this.ctx.logger.log('custom reporter options ' + JSON.stringify(this.options))
            }
          }
        `,
        'basic.test.ts': /* ts */ `
          import { test } from 'vitest'

          test('passes', () => {})
        `,
        'vitest.config.ts': /* ts */ `
          import { resolve } from 'pathe'

          export default {
            test: {
              reporters: [[
                resolve(import.meta.dirname, './reporter.ts'),
                {
                  fromConfig: true,
                  nested: { keep: 'yes', override: 'config' },
                },
              ]],
            },
          }
        `,
      },
      {
        reporters: 'none',
        $cliOptions: parseCLI(
          [
            'vitest run',
            '--reporterOption.mine.fromConfig=false',
            '--reporterOption.mine.nested.override=cli',
            '--reporterOption.mine.extra.count=2',
          ].join(' '),
        ).options,
      },
    )

    expect(stderr).toBe('')
    expect(stdout).toMatchInlineSnapshot(`
      "custom reporter options {"fromConfig":false,"nested":{"keep":"yes","override":"cli"},"extra":{"count":2}}
      "
    `)
  })

  test('passes CLI options to a custom reporter loaded from CLI by static name', async () => {
    const reporterPath = resolve(reportersDir, 'implementations/custom-reporter-static-name.ts')
    const { stdout, stderr } = await runVitest({
      root: './fixtures/reporters/basic',
      config: false,
      reporters: 'none',
      $cliOptions: parseCLI(
        `vitest run --reporter=${reporterPath} --reporterOption.my-custom-reporter.option=value --reporterOption.my-custom-reporter.nested.flag=false`,
      ).options,
    })

    expect(stderr).toBe('')
    expect(stdout).toMatchInlineSnapshot(`
      "hello from named custom reporter
      named custom reporter options {"option":"value","nested":{"flag":false}}
      "
    `)
  })

  test('passes CLI options to a function custom reporter by its name', async () => {
    const reporterPath = resolve(reportersDir, 'implementations/custom-reporter-function-name.js')
    const { stdout, stderr } = await runVitest({
      root: './fixtures/reporters/basic',
      config: false,
      reporters: 'none',
      $cliOptions: parseCLI(
        `vitest run --reporter=${reporterPath} --reporterOption.function-reporter.option=value`,
      ).options,
    })

    expect(stderr).toBe('')
    expect(stdout).toMatchInlineSnapshot(`
      "function reporter options {"option":"value"}
      "
    `)
  })
})
