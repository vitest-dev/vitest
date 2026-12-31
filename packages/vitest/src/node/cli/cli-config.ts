import type { ApiConfig } from '../types/config'
import type { CliOptions } from './cli-api'
import { defaultBrowserPort, defaultPort } from '../../constants.ts'

type NestedOption<T, V = Extract<T, Record<string, any>>> = V extends never | RegExp | unknown[]
  ? never
  : V

export type CLIOption<Value> = {
  description: string | null
  alias?: string
  shorthand?: string
  default?: unknown
  transform?: (value: unknown) => unknown
  array?: boolean
  normalize?: boolean
  // keep the value as a string: a number with 16 digits loses precision
  string?: boolean
  // allows nested keys that are not listed in `subcommands`
  allowCustomKeys?: boolean
} & (NestedOption<Value> extends never // require subcommands for nested options
  ? object
  : { subcommands: CLIOptions<NestedOption<Value>> | null }) &
  // require argument for non-boolean options
  (NonNullable<Value> extends boolean ? object : { argument: string })

export type CLIOptions<Config extends object> = {
  [Key in keyof Config as NonNullable<Config[Key]> extends Function ? never : Key]-?: CLIOption<
    Config[Key]
  > | null
}

type VitestCLIOptions = CLIOptions<CliOptions>

const apiConfig: (port: number) => CLIOptions<ApiConfig> = (port: number) => ({
  port: {
    description: `Specify server port. Note if the port is already being used, Vite will automatically try the next available port so this may not be the actual port the server ends up listening on. If true will be set to \`${port}\``,
    argument: '[port]',
  },
  host: {
    description:
      'Specify which IP addresses the server should listen on. Set this to `0.0.0.0` or `true` to listen on all addresses, including LAN and public addresses',
    argument: '[host]',
  },
  strictPort: {
    description:
      'Set to true to exit if port is already in use, instead of automatically trying the next available port',
  },
  allowExec: {
    description:
      'Allow API to execute code. (Be careful when enabling this option in untrusted environments)',
  },
  allowWrite: {
    description:
      'Allow API to edit files. (Be careful when enabling this option in untrusted environments)',
  },
  middlewareMode: null,
})

function watermarkTransform(value: unknown) {
  if (typeof value === 'string') {
    return value.split(',').map(Number)
  }
  return value
}

function transformNestedBoolean(value: unknown) {
  if (typeof value === 'boolean') {
    return { enabled: value }
  }
  return value
}

function transformImportDurations(value: unknown) {
  if (typeof value === 'boolean') {
    return { print: value }
  }
  return value
}

export const cliOptionsConfig: VitestCLIOptions = {
  root: {
    description: 'Root path',
    shorthand: 'r',
    argument: '<path>',
    normalize: true,
  },
  config: {
    shorthand: 'c',
    description: 'Path to config file',
    argument: '<path>',
    normalize: true,
  },
  update: {
    shorthand: 'u',
    description: 'Update snapshot (accepts boolean, "new", "all" or "none")',
    argument: '[type]',
  },
  watch: {
    shorthand: 'w',
    description: 'Enable watch mode',
  },
  testNamePattern: {
    description: 'Run tests with full names matching the specified regexp pattern',
    argument: '<pattern>',
    shorthand: 't',
  },
  preParse: {
    description:
      'Parse test specifications before running them. This will apply `.only` flag and test name pattern across all files without running them. (default: `false`)',
  },
  dir: {
    description: 'Base directory to scan for the test files',
    argument: '<path>',
    normalize: true,
  },
  ui: {
    description: 'Enable UI',
    argument: '', // empty string means boolean
    subcommands: null, // don't support custom objects
  },
  open: {
    description: 'Open UI automatically (default: `!process.env.CI`)',
  },
  api: {
    argument: '[port]',
    description: `Specify server port. Note if the port is already being used, Vite will automatically try the next available port so this may not be the actual port the server ends up listening on. If true will be set to ${defaultPort} or ${defaultBrowserPort} in browser mode`,
    subcommands: apiConfig(defaultPort),
    transform(portOrOptions) {
      if (typeof portOrOptions === 'number') {
        return { port: portOrOptions }
      }
      return portOrOptions
    },
  },
  silent: {
    description:
      "Silent console output from tests. Use `'passed-only'` to see logs from failing tests only.",
    argument: '[value]',
    transform(value) {
      if (value === 'true' || value === 'yes' || value === true) {
        return true
      }
      if (value === 'false' || value === 'no' || value === false) {
        return false
      }
      if (value === 'passed-only') {
        return value
      }

      throw new TypeError(
        `Unexpected value "--silent=${value}". Use "--silent=true ${value}" instead.`,
      )
    },
  },
  hideSkippedTests: {
    description: 'Hide logs for skipped tests',
  },
  reporter: null,
  reporters: {
    alias: 'reporter',
    description: `Specify reporters (default, agent, minimal, blob, verbose, dot, json, tap, tap-flat, junit, tree, hanging-process, github-actions)`,
    argument: '<name>',
    subcommands: null, // don't support custom objects
    array: true,
  },
  outputFile: {
    argument: '<filename/-s>',
    description:
      "Write test results to a file when supporter reporter is also specified, use cac's dot notation for individual outputs of multiple reporters (example: `--outputFile.tap=./tap.txt`)",
    subcommands: null,
    allowCustomKeys: true,
  },
  coverage: {
    description: 'Enable coverage report',
    argument: '', // empty string means boolean
    transform: transformNestedBoolean,
    subcommands: {
      provider: {
        description:
          'Select the tool for coverage collection, available values are: "v8", "istanbul" and "custom"',
        argument: '<name>',
      },
      enabled: {
        description:
          'Enables coverage collection. Can be overridden using the `--coverage` CLI option (default: `false`)',
      },
      include: {
        description:
          'Files included in coverage as glob patterns. May be specified more than once when using multiple patterns. By default only files covered by tests are included.',
        argument: '<pattern>',
        array: true,
      },
      exclude: {
        description:
          'Files to be excluded in coverage. May be specified more than once when using multiple extensions.',
        argument: '<pattern>',
        array: true,
      },
      clean: {
        description: 'Clean coverage results before running tests (default: true)',
      },
      cleanOnRerun: {
        description: 'Clean coverage report on watch rerun (default: true)',
      },
      reportsDirectory: {
        description: 'Directory to write coverage report to (default: ./coverage)',
        argument: '<path>',
        normalize: true,
      },
      reporter: {
        description:
          'Coverage reporters to use. Visit [`coverage.reporter`](https://vitest.dev/config/coverage#coverage-reporter) for more information (default: `["text", "html", "clover", "json"]`)',
        argument: '<name>',
        subcommands: null, // don't support custom objects
        array: true,
      },
      reportOnFailure: {
        description: 'Generate coverage report even when tests fail (default: `false`)',
      },
      allowExternal: {
        description: 'Collect coverage of files outside the project root (default: `false`)',
      },
      skipFull: {
        description:
          'Do not show files with 100% statement, branch, and function coverage (default: `false`)',
      },
      thresholds: {
        description: null,
        argument: '', // no displayed
        subcommands: {
          perFile: {
            description:
              'Check thresholds per file. See `--coverage.thresholds.lines`, `--coverage.thresholds.functions`, `--coverage.thresholds.branches`, `--coverage.thresholds.statements` and `--coverage.thresholds.mcdc` for the actual thresholds (default: `false`). Object form is available in config files only.',
            subcommands: null,
            argument: '<boolean>',
          },
          autoUpdate: {
            description:
              'Update threshold values: "lines", "functions", "branches", "statements" and "mcdc" to configuration file when current coverage is above the configured thresholds (default: `false`)',
            argument: '<boolean|function>',
            subcommands: null,
            transform(value) {
              if (value === 'true' || value === 'yes' || value === true) {
                return true
              }
              if (value === 'false' || value === 'no' || value === false) {
                return false
              }
              return value
            },
          },
          lines: {
            description:
              'Threshold for lines. Visit [istanbuljs](https://github.com/istanbuljs/nyc#coverage-thresholds) for more information. This option is not available for custom providers',
            argument: '<number>',
          },
          functions: {
            description:
              'Threshold for functions. Visit [istanbuljs](https://github.com/istanbuljs/nyc#coverage-thresholds) for more information. This option is not available for custom providers',
            argument: '<number>',
          },
          branches: {
            description:
              'Threshold for branches. Visit [istanbuljs](https://github.com/istanbuljs/nyc#coverage-thresholds) for more information. This option is not available for custom providers',
            argument: '<number>',
          },
          statements: {
            description:
              'Threshold for statements. Visit [istanbuljs](https://github.com/istanbuljs/nyc#coverage-thresholds) for more information. This option is not available for custom providers',
            argument: '<number>',
          },
          mcdc: {
            description:
              'Threshold for MC/DC conditions. Checked only when the coverage has MC/DC data, see `--coverage.mcdc`. This option is not available for custom providers',
            argument: '<number>',
          },
          100: {
            description: 'Shortcut to set all coverage thresholds to 100 (default: `false`)',
          },
        },
      },
      ignoreClassMethods: {
        description:
          'Array of class method names to ignore for coverage. Visit [istanbuljs](https://github.com/istanbuljs/nyc#ignoring-methods) for more information. This option is only available for the istanbul providers (default: `[]`)',
        argument: '<name>',
        array: true,
      },
      mcdc: {
        description:
          'Collect modified condition/decision coverage (MC/DC) of `&&` and `||` expressions. This option is only available for the istanbul provider (default: `false`)',
      },
      processingConcurrency: {
        description:
          'Concurrency limit used when processing the coverage results. (default min between 20 and the number of CPUs)',
        argument: '<number>',
      },
      customProviderModule: {
        description:
          'Specifies the module name or path for the custom coverage provider module. Visit [Custom Coverage Provider](https://vitest.dev/guide/coverage#custom-coverage-provider) for more information. This option is only available for custom providers',
        argument: '<path>',
        normalize: true,
      },
      watermarks: {
        description: null,
        argument: '', // no displayed
        subcommands: {
          statements: {
            description: 'High and low watermarks for statements in the format of `<high>,<low>`',
            argument: '<watermarks>',
            transform: watermarkTransform,
          },
          lines: {
            description: 'High and low watermarks for lines in the format of `<high>,<low>`',
            argument: '<watermarks>',
            transform: watermarkTransform,
          },
          branches: {
            description: 'High and low watermarks for branches in the format of `<high>,<low>`',
            argument: '<watermarks>',
            transform: watermarkTransform,
          },
          functions: {
            description: 'High and low watermarks for functions in the format of `<high>,<low>`',
            argument: '<watermarks>',
            transform: watermarkTransform,
          },
          mcdc: {
            description: 'Low and high watermarks for MC/DC in the format of `<low>,<high>`',
            argument: '<watermarks>',
            transform: watermarkTransform,
          },
        },
      },
      changed: {
        description:
          'Collect coverage only for files changed since a specified commit or branch (e.g., `origin/main` or `HEAD~1`). Inherits value from `--changed` by default.',
        argument: '<commit/branch>',
        transform(value) {
          if (value === 'true' || value === 'yes' || value === true) {
            return true
          }
          if (value === 'false' || value === 'no' || value === false) {
            return false
          }
          return value
        },
      },
      excludeAfterRemap: {
        description:
          'Apply exclusions again after coverage has been remapped to original sources. (default: false)',
      },
      htmlDir: {
        description: 'Directory of HTML coverage output to be served in UI mode and HTML reporter.',
        argument: '<path>',
      },
      autoAttachSubprocess: {
        description:
          'Track coverage of the `node:child_process` and `node:worker_threads` spawned during test run. Supported only by `v8` provider. (default: false)',
      },
    },
  },
  mode: {
    description: 'Override Vite mode (default: `test`)',
    argument: '<name>',
  },
  isolate: {
    description:
      'Run every test file in isolation. To disable isolation, use `--no-isolate` (default: `true`)',
  },
  globals: {
    description: 'Inject apis globally',
  },
  injectCjsGlobals: {
    description:
      'Inject CommonJS variables (`module`, `exports`, `require`, `__filename`, `__dirname`) into every test module. To disable, use `--no-inject-cjs-globals` (default: `true`)',
  },
  dom: {
    description: 'Mock browser API with happy-dom',
  },
  browser: {
    description: 'Run tests in the browser. Equivalent to `--browser.enabled` (default: `false`)',
    argument: '<name>',
    transform(browser) {
      if (typeof browser === 'boolean') {
        return { enabled: browser }
      }
      if (browser === 'true' || browser === 'false') {
        return { enabled: browser === 'true' }
      }
      if (browser === 'yes' || browser === 'no') {
        return { enabled: browser === 'yes' }
      }
      if (typeof browser === 'string') {
        return { name: browser }
      }
      return browser
    },
    subcommands: {
      enabled: {
        description:
          'Run tests in the browser. Equivalent to `--browser.enabled` (default: `false`)',
      },
      name: {
        description:
          'Run all tests in a specific browser. Some browsers are only available for specific providers (see `--browser.provider`).',
        argument: '<name>',
      },
      headless: {
        description:
          'Run the browser in headless mode (i.e. without opening the GUI (Graphical User Interface)). If you are running Vitest in CI, it will be enabled by default (default: `process.env.CI`)',
      },
      ui: {
        description: 'Show Vitest UI when running tests (default: `!process.env.CI`)',
      },
      detailsPanelPosition: {
        description:
          'Default position for the details panel in browser mode. Either `right` (horizontal split) or `bottom` (vertical split) (default: `right`)',
        argument: '<position>',
      },
      connectTimeout: {
        description:
          'If connection to the browser takes longer, the test suite will fail (default: `60_000`)',
        argument: '<timeout>',
      },
      dependencySourcemaps: {
        description:
          "Serve sourcemaps of dependencies to the browser in headless runs, used by devtools when debugging into `node_modules`. Reported test errors are source-mapped either way. Use `--browser.dependencySourcemaps=false` to speed up test runs if you don't step into dependency code (default: `true`)",
      },
      trackUnhandledErrors: {
        description:
          'Control if Vitest catches uncaught exceptions so they can be reported (default: `true`)',
      },
      importMapMocks: {
        description:
          'Serve module mocks through an import map instead of request interception. By default, enabled when the browser supports it',
      },
      trace: {
        description:
          'Enable trace view mode. Supported: "on", "off", "on-first-retry", "on-all-retries", "retain-on-failure".',
        argument: '<mode>',
        subcommands: null, // don't support subcommands
        transform(value) {
          return { mode: value }
        },
      },
      traceView: {
        description:
          'Enable Vitest trace-view collection for browser tests. `true` records every test, and `false` turns it off (default: `"failure-only"`)',
        argument: '',
        transform(value) {
          if (typeof value === 'boolean') {
            return { mode: value ? 'on' : 'off' }
          }
          return value
        },
        subcommands: {
          enabled: {
            description:
              'Deprecated, use `--browser.traceView.mode` instead. `true` is the same as `--browser.traceView.mode=on`',
          },
          mode: {
            description:
              'How trace view records tests. Supported: "on" (every test), "failure-only" (only failed tests), "off" (default: `"failure-only"`)',
            argument: '<mode>',
          },
          recordCanvas: {
            description: 'Capture canvas pixels in trace-view snapshots (default: `false`)',
          },
          inlineImages: {
            description: 'Inline loaded image pixels in trace-view snapshots (default: `false`)',
          },
          ariaSnapshot: {
            description: 'Capture the accessibility tree in trace-view snapshots (default: `true`)',
          },
        },
      },
      orchestratorScripts: null,
      commands: null,
      viewport: null,
      screenshotDirectory: null,
      screenshotFailures: null,
      locators: {
        description: 'Options for how locators should be handled by default',
        argument: '<options>',
        subcommands: {
          testIdAttribute: null,
          exact: {
            description: 'Should locators match the text exactly by default (default: `true`)',
          },
          errorFormat: null,
        },
        transform(val) {
          if (typeof val !== 'object' || val == null) {
            return {}
          }
          return val
        },
      },
      testerHtmlPath: null,
      instances: null,
      expect: null,
      provider: null,
    },
  },
  pool: {
    description: 'Specify pool, if not running in the browser (default: `forks`)',
    argument: '<pool>',
    subcommands: null, // don't support custom objects
  },
  execArgv: {
    description:
      'Pass additional arguments to `node` process when spawning `worker_threads` or `child_process`.',
    argument: '<option>',
    array: true,
  },
  vmMemoryLimit: {
    description: 'Memory limit for VM pools. If you see memory leaks, try to tinker this value.',
    argument: '<limit>',
  },
  fileParallelism: {
    description:
      'Should all test files run in parallel. Use `--no-file-parallelism` to disable (default: `true`)',
  },
  maxWorkers: {
    description: 'Maximum number or percentage of workers to run tests in',
    argument: '<workers>',
  },
  environment: {
    description: 'Specify runner environment, if not running in the browser (default: `node`)',
    argument: '<name>',
    subcommands: null, // don't support custom objects
  },
  passWithNoTests: {
    description: 'Pass when no tests are found',
  },
  logHeapUsage: {
    description: 'Show the size of heap for each test when running in node',
  },
  detectAsyncLeaks: {
    description: 'Detect asynchronous resources leaking from the test file (default: `false`)',
  },
  allowOnly: {
    description: 'Allow tests and suites that are marked as only (default: `!process.env.CI`)',
  },
  dangerouslyIgnoreUnhandledErrors: {
    description: 'Ignore any unhandled errors that occur',
  },
  shard: {
    description: 'Test suite shard to execute in a format of `<index>/<count>`',
    argument: '<shards>',
  },
  changed: {
    description: 'Run tests that are affected by the changed files (default: `false`)',
    argument: '[since]',
  },
  sinceLastRun: {
    description:
      'Run only the tests whose recorded dependencies were modified since the last run of the test, and the tests that failed in their last run. Enables `--changed`, `--experimental.recordDependencies` and the `mtime` provider (default: `false`)',
  },
  lastFailed: {
    description: 'Run only the tests that failed in the last run (default: `false`)',
  },
  sequence: {
    description: 'Options for how tests should be sorted',
    argument: '<options>',
    subcommands: {
      shuffle: {
        description:
          "Run files and tests in a random order. Enabling this option will impact Vitest's cache and have a performance impact. May be useful to find tests that accidentally depend on another run previously (default: `false`)",
        argument: '',
        subcommands: {
          files: {
            description:
              'Run files in a random order. Long running tests will not start earlier if you enable this option. (default: `false`)',
          },
          tests: {
            description: 'Run tests in a random order (default: `false`)',
          },
        },
      },
      concurrent: {
        description: 'Make tests run in parallel (default: `false`)',
      },
      seed: {
        description: 'Deprecated alias of `--seed`',
        argument: '<seed>',
      },
      hooks: {
        description:
          'Changes the order in which hooks are executed. Accepted values are: "stack", "list" and "parallel". Visit [`sequence.hooks`](https://vitest.dev/config/sequence#sequence-hooks) for more information (default: `"stack"`)',
        argument: '<order>',
      },
      setupFiles: {
        description:
          'Changes the order in which setup files are executed. Accepted values are: "list" and "parallel". If set to "list", will run setup files in the order they are defined. If set to "parallel", will run setup files in parallel (default: `"list"`)',
        argument: '<order>',
      },
      groupOrder: null,
    },
  },
  seed: {
    description:
      'Seed for the order of shuffled files and tests, and for `context.random`. Accepts any string. `random` generates a new seed (default: a new random seed on every run)',
    argument: '<seed>',
    string: true,
  },
  replaySeed: {
    description:
      'Runs the selected tests once with this seed of `context.random`. Vitest prints the seed of a failed test. With a tape (`<seed>:<tape>`), the test runs the shrunk input of a failed test',
    argument: '<seed>',
    string: true,
  },
  shrink: {
    description:
      'Shrinks the random values of a failed test to a simpler input that fails in the same way. The value is the time limit of shrinking for each failed test, in milliseconds, or `10000` without a value. Use `--no-shrink` to turn shrinking off also for tests that turn it on (default: `false`)',
    argument: '[time]',
    transform(value) {
      if (value === 'true' || value === 'yes' || value === true) {
        return true
      }
      if (value === 'false' || value === 'no' || value === false) {
        return false
      }
      return value
    },
  },
  inspect: {
    description: 'Enable Node.js inspector (default: `127.0.0.1:9229`)',
    argument: '[[host:]port]',
    transform(portOrEnabled) {
      if (portOrEnabled === 0 || portOrEnabled === 'true' || portOrEnabled === 'yes') {
        return true
      }
      if (portOrEnabled === 'false' || portOrEnabled === 'no') {
        return false
      }
      return portOrEnabled
    },
  },
  inspectBrk: {
    description: 'Enable Node.js inspector and break before the test starts',
    argument: '[[host:]port]',
    transform(portOrEnabled) {
      if (portOrEnabled === 0 || portOrEnabled === 'true' || portOrEnabled === 'yes') {
        return true
      }
      if (portOrEnabled === 'false' || portOrEnabled === 'no') {
        return false
      }
      return portOrEnabled
    },
  },
  inspector: null,
  testTimeout: {
    description:
      'Default timeout of a test in milliseconds (default: `5000`). Use `0` to disable timeout completely.',
    argument: '<timeout>',
  },
  hookTimeout: {
    description:
      'Default hook timeout in milliseconds (default: `10000`). Use `0` to disable timeout completely.',
    argument: '<timeout>',
  },
  bail: {
    description: 'Stop test execution when given number of tests have failed (default: `0`)',
    argument: '[number]',
    transform(value) {
      if (value === true) {
        return 1
      }
      if (typeof value === 'number') {
        return value
      }

      throw new TypeError(`Unexpected value "--bail=${value}". Use "--bail=1 ${value}" instead.`)
    },
  },
  retry: {
    description: 'Retry the test specific number of times if it fails (default: `0`)',
    argument: '<times>',
    subcommands: {
      count: {
        description: 'Number of times to retry a test if it fails (default: `0`)',
        argument: '<times>',
      },
      delay: {
        description: 'Delay in milliseconds between retry attempts (default: `0`)',
        argument: '<ms>',
      },
      condition: {
        description:
          'Regex pattern to match error messages that should trigger a retry. Only errors matching this pattern will cause a retry (default: retry on all errors)',
        argument: '<pattern>',
        transform: (value) => {
          if (typeof value === 'string') {
            return new RegExp(value, 'i')
          }
          return value
        },
      },
    },
  },
  repeats: {
    description:
      'Repeat every test a specific number of times regardless of the result (default: `0`)',
    argument: '<number>',
  },
  diff: {
    description: 'DiffOptions object or a path to a module which exports DiffOptions object',
    argument: '<path>',
    subcommands: {
      aAnnotation: {
        description: 'Annotation for expected lines (default: `Expected`)',
        argument: '<annotation>',
      },
      aIndicator: {
        description: 'Indicator for expected lines (default: `-`)',
        argument: '<indicator>',
      },
      bAnnotation: {
        description: 'Annotation for received lines (default: `Received`)',
        argument: '<annotation>',
      },
      bIndicator: {
        description: 'Indicator for received lines (default: `+`)',
        argument: '<indicator>',
      },
      commonIndicator: {
        description: 'Indicator for common lines (default: ` `)',
        argument: '<indicator>',
      },
      contextLines: {
        description: 'Number of lines of context to show around each change (default: `5`)',
        argument: '<lines>',
      },
      emptyFirstOrLastLinePlaceholder: {
        description: 'Placeholder for an empty first or last line (default: `""`)',
        argument: '<placeholder>',
      },
      expand: {
        description: 'Expand all common lines (default: `false`)',
      },
      includeChangeCounts: {
        description: 'Include comparison counts in diff output (default: `false`)',
      },
      omitAnnotationLines: {
        description: 'Omit annotation lines from the output (default: `false`)',
      },
      printBasicPrototype: {
        description: 'Print basic prototype Object and Array (default: `false`)',
      },
      maxDepth: {
        description: 'Limit the depth to recurse when printing nested objects (default: `20`)',
        argument: '<maxDepth>',
      },
      truncateThreshold: {
        description: 'Number of lines to show before and after each change (default: `0`)',
        argument: '<threshold>',
      },
      truncateAnnotation: {
        description: 'Annotation for truncated lines (default: `... Diff result is truncated`)',
        argument: '<annotation>',
      },
    },
  },
  exclude: {
    description: 'Additional file globs to be excluded from test',
    argument: '<glob>',
    array: true,
  },
  expandSnapshotDiff: {
    description: 'Show full diff when snapshot fails',
  },
  disableConsoleIntercept: {
    description: 'Disable automatic interception of console logging (default: `false`)',
  },
  typecheck: {
    description: 'Enable typechecking alongside tests (default: `false`)',
    argument: '', // allow boolean
    transform: transformNestedBoolean,
    subcommands: {
      enabled: {
        description: 'Enable typechecking alongside tests (default: `false`)',
      },
      only: {
        description:
          'Run only typecheck tests. This automatically enables typecheck (default: `false`)',
      },
      checker: {
        description:
          'Specify the typechecker to use. Available values are: "tsc" and "vue-tsc" and a path to an executable (default: `"tsc"`)',
        argument: '<name>',
        subcommands: null,
      },
      allowJs: {
        description:
          'Allow JavaScript files to be typechecked. By default takes the value from tsconfig.json',
      },
      ignoreSourceErrors: {
        description: 'Ignore type errors from source files',
      },
      build: {
        description: 'Use TypeScript build mode',
      },
      tsconfig: {
        description: 'Path to a custom tsconfig file',
        argument: '<path>',
        normalize: true,
      },
      spawnTimeout: {
        description: 'Minimum time in milliseconds it takes to spawn the typechecker',
        argument: '<time>',
      },
      include: null,
      exclude: null,
    },
  },
  project: {
    shorthand: 'p',
    description:
      'The name of the project to run if you are using Vitest workspace feature. This can be repeated for multiple projects: `--project=1 --project=2`. You can also filter projects using wildcards like `--project=packages*`, and exclude projects with `--project=!pattern`. A project runs if it matches no negated pattern and, when regular patterns are also given, matches at least one of them.',
    argument: '<name>',
    array: true,
  },
  slowTestThreshold: {
    description:
      'Threshold in milliseconds for a test or suite to be considered slow (default: `300`)',
    argument: '<threshold>',
  },
  teardownTimeout: {
    description: 'Default timeout of a teardown function in milliseconds (default: `10000`)',
    argument: '<timeout>',
  },
  cache: {
    description:
      'Store the results of test runs to run failed and longer test files first (default: `true`)',
    argument: '', // allow only boolean
    subcommands: null,
  },
  maxConcurrency: {
    description:
      'Maximum number of concurrent tests and suites during test file execution (default: `5`)',
    argument: '<number>',
  },
  fsModuleCache: {
    description:
      'Cache transformed modules on the file system and reuse them between reruns (default: `true`)',
  },
  fsModuleCachePath: {
    description:
      'Directory where the `fsModuleCache` is stored (default: `node_modules/.vitest-cache`)',
    argument: '<path>',
  },
  expect: {
    description: 'Configuration options for `expect()` matches',
    argument: '', // no displayed
    subcommands: {
      requireAssertions: {
        description: 'Require that all tests have at least one assertion',
      },
      poll: {
        description: 'Default options for `expect.poll()`',
        argument: '',
        subcommands: {
          interval: {
            description:
              'Poll interval in milliseconds for `expect.poll()` assertions (default: `50`)',
            argument: '<interval>',
          },
          timeout: {
            description:
              'Poll timeout in milliseconds for `expect.poll()` assertions (default: `1000`)',
            argument: '<timeout>',
          },
        },
        transform(value) {
          if (typeof value !== 'object') {
            throw new TypeError(
              `Unexpected value for --expect.poll: ${value}. If you need to configure timeout, use --expect.poll.timeout=<timeout>`,
            )
          }
          return value
        },
      },
    },
    transform(value) {
      if (typeof value !== 'object') {
        throw new TypeError(
          `Unexpected value for --expect: ${value}. If you need to configure expect options, use --expect.{name}=<value> syntax`,
        )
      }
      return value
    },
  },
  printConsoleTrace: {
    description: 'Always print console stack traces',
  },
  includeTaskLocation: {
    description: 'Collect test and suite locations in the `location` property',
  },
  attachmentsDir: {
    description:
      'The directory where attachments from `context.annotate` are stored in (default: `.vitest/attachments`)',
    argument: '<dir>',
  },
  openTelemetry: {
    description: 'Collect OpenTelemetry traces (default: `false`)',
    argument: '', // allow boolean
    transform: transformNestedBoolean,
    subcommands: {
      enabled: {
        description: 'Collect OpenTelemetry traces (default: `false`)',
      },
      sdkPath: {
        description: 'Path to a module that exports a started OpenTelemetry SDK for Node.js',
        argument: '<path>',
      },
      browserSdkPath: {
        description: 'Path to a module that exports a started OpenTelemetry SDK for the browser',
        argument: '<path>',
      },
    },
  },
  importDurations: {
    description:
      'Configure import duration collection and CLI display. Note that UI\'s "Module Graph" tab can always show import breakdown regardless of the `print` setting.',
    argument: '',
    transform: transformImportDurations,
    subcommands: {
      print: {
        description:
          'When to print import breakdown to CLI terminal. Use `true` to always print, `false` to never print, or `on-warn` to print only when imports exceed the warn threshold (default: false).',
        argument: '<boolean|on-warn>',
        transform(value) {
          if (value === 'on-warn') {
            return 'on-warn'
          }
          return value
        },
      },
      limit: {
        description:
          'Maximum number of imports to collect and display (default: 0, or 10 if print or UI is enabled).',
        argument: '<number>',
      },
      failOnDanger: {
        description:
          'Fail the test run if any import exceeds the danger threshold (default: false).',
      },
      thresholds: {
        description: 'Duration thresholds in milliseconds for coloring and warnings.',
        argument: '',
        subcommands: {
          warn: {
            description:
              'Warning threshold - imports exceeding this are shown in yellow/orange (default: 100).',
            argument: '<number>',
          },
          danger: {
            description:
              'Danger threshold - imports exceeding this are shown in red (default: 500).',
            argument: '<number>',
          },
        },
      },
    },
  },

  // CLI only options
  run: {
    description: 'Disable watch mode',
  },
  color: {
    description: 'Removes colors from the console output',
    alias: 'no-color',
  },
  clearScreen: {
    description: 'Clear terminal screen when re-running tests during watch mode (default: `true`)',
  },
  configLoader: {
    description:
      'Use `bundle` to bundle the config with esbuild or `runner` (experimental) to process it on the fly. This is only available in vite version 6.1.0 and above. (default: `bundle`)',
    argument: '<loader>',
  },
  standalone: {
    description:
      'Start Vitest without running tests. Tests will be running only on change. If browser mode is enabled, the UI will be opened automatically. This option is ignored when CLI file filters are passed. (default: `false`)',
  },
  mergeReports: {
    description:
      "Path to a blob reports directory. If this options is used, Vitest won't run any tests, it will only report previously recorded tests",
    argument: '[path]',
    transform(value) {
      if (!value || typeof value === 'boolean') {
        return '.vitest/blob'
      }
      return value
    },
  },
  listTags: {
    description:
      'List all available tags instead of running tests. `--list-tags=json` will output tags in JSON format, unless there are no tags.',
    argument: '[type]',
  },
  clearCache: {
    description:
      'Delete all Vitest caches, including the `fsModuleCache`, without running any tests. This will reduce the performance in the subsequent test run.',
  },
  tagsFilter: {
    description:
      'Run only tests with the specified tags. You can use logical operators `&&` (and), `||` (or) and `!` (not) to create complex expressions, see [Test Tags](https://vitest.dev/guide/test-tags#syntax) for more information.',
    argument: '<expression>',
    array: true,
  },
  strictTags: {
    description:
      'Should Vitest throw an error if test has a tag that is not defined in the config. (default: `true`)',
  },
  sharedViteServer: {
    description:
      "Let inline projects that don't modify the Vite config reuse the Vite server of the config that declares them. (default: `true`)",
  },

  experimental: {
    description: 'Experimental features.',
    argument: '<features>',
    subcommands: {
      openTelemetry: null,
      importDurations: {
        description: 'Deprecated. Use `--importDurations` instead.',
        argument: '',
        transform: transformImportDurations,
        subcommands: null,
      },
      syncModuleRunner: {
        description:
          'Load the static import graph of a test file in one request and evaluate the modules synchronously. (default: `false`)',
        argument: '',
        transform: transformNestedBoolean,
        subcommands: {
          enabled: {
            description:
              'Enable the synchronous module runner. Can be overridden using the `--experimental.syncModuleRunner` CLI option (default: `false`)',
          },
          lazyImports: {
            description:
              'Do not run a module that has no side effects if the test file does not use its exports. (default: `false`)',
            argument: '',
            subcommands: null,
          },
          strict: {
            description:
              'Follow ECMAScript also where it breaks features of Vitest, like `vi.spyOn` for an export of a module. (default: `false`)',
          },
        },
      },
      viteModuleRunner: {
        description:
          "Control whether Vitest uses Vite's module runner to run the code or fallback to the native `import`. (default: `true`)",
      },
      nodeLoader: {
        description:
          'Controls whether Vitest will use Node.js Loader API to process in-source or mocked files. This has no effect if `viteModuleRunner` is enabled. Disabling this can increase performance. (default: `true`)',
      },
      traceTimeline: {
        description:
          'Record `expect.poll`, `vi.waitFor`, and `vi.waitUntil` steps of each test and print them as a timeline when the test fails. This has no effect in browser mode. (default: `false`)',
      },
      vcsProvider: {
        argument: '<path>',
        description:
          'Provider for detecting changed files: `git`, `mtime` (requires `experimental.recordDependencies`) or a path to a custom provider. (default: `git`)',
        subcommands: null,
      },
      recordDependencies: {
        description:
          'Record the modules loaded by every test file in the cache and use the records with `--changed` and `--related` instead of the static module graph. A test file without a record always runs. (default: `false`)',
      },
      preParse: null,
      diagnostics: {
        description:
          'Print performance hints after the run when a configuration change would make it significantly faster. Hints never suggest changing options that were set explicitly. (default: `true`)',
        argument: '',
        subcommands: {
          isolate: {
            description:
              'Print a hint estimating how much time `isolate: false` would save when `isolate: true` spends a significant amount of time spawning a worker per test file. (default: `true`)',
          },
          environment: {
            description:
              'Print a hint when re-creating a DOM environment for every test file dominates the run and a `vm` pool would set it up once per worker. (default: `true`)',
          },
          import: {
            description:
              'Print a hint when test files repeatedly evaluate the same module graph (typical for barrel-file imports) and `isolate: false` would evaluate it once per worker. (default: `true`)',
          },
          transform: {
            description:
              'Print a hint when transforming modules dominates the run and `fsModuleCache` would persist the results across runs. (default: `true`)',
          },
          preParse: {
            description:
              'Print a hint when `.only`, `--testNamePattern` or `--tagsFilter` is used and `--preParse` would avoid running test files without matching tests. (default: `true`)',
          },
        },
      },
    },
  },
  // disable CLI options
  cliExclude: null,
  server: null,
  setupFiles: null,
  globalSetup: null,
  snapshotFormat: null,
  snapshotSerializers: null,
  includeSource: null,
  alias: null,
  env: null,
  environmentOptions: null,
  unstubEnvs: null,
  related: null,
  restoreMocks: null,
  runner: null,
  mockReset: null,
  forceRerunTriggers: null,
  unstubGlobals: null,
  restoreRandom: null,
  fakeRandom: null,
  uiBase: null,
  benchmark: null,
  include: null,
  fakeTimers: null,
  chaiConfig: null,
  clearMocks: null,
  css: null,
  deps: null,
  name: null,
  snapshotEnvironment: null,
  json: null,
  provide: null,
  filesOnly: null,
  staticParse: null,
  staticParseConcurrency: null,
  projects: null,
  watchTriggerPatterns: null,
  tags: null,
  benchmarkOnly: null,
  taskTitleValueFormatTruncate: null,
}

export const collectCliOptionsConfig: VitestCLIOptions = {
  ...cliOptionsConfig,
  json: {
    description: 'Print collected tests as JSON or write them to a `.json` file (default: `false`)',
    argument: '[path]',
    transform: (value) => (value === 'true' ? true : value),
  },
  filesOnly: {
    description: 'Print only test files with out the test cases',
  },
  staticParse: {
    description: 'Parse files statically instead of running them to collect tests (default: true)',
    default: true,
  },
  staticParseConcurrency: {
    description: 'How many tests to process at the same time (default: os.availableParallelism())',
    argument: '<limit>',
  },
  changed: {
    description: 'Print only tests that are affected by the changed files (default: `false`)',
    argument: '[since]',
  },
  sinceLastRun: {
    description:
      'Print only the tests whose recorded dependencies were modified since the last run of the test, and the tests that failed in their last run (default: `false`)',
  },
  lastFailed: {
    description: 'Print only the tests that failed in the last run (default: `false`)',
  },
}
