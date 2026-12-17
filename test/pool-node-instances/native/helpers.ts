import type { NodeInstancesOptions } from '@vitest/pool-node-instances'
import type { RunVitestConfig, TestFsStructure } from '#test-utils'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { nodeInstances } from '@vitest/pool-node-instances'
import { relative } from 'pathe'
import { expect } from 'vitest'
import { runVitest, StableTestFileOrderSorter, useFS } from '#test-utils'

const suiteRoot = join(import.meta.dirname, '..')
const createSuiteTmpFS = (structure: TestFsStructure, ensureConfig: boolean) =>
  useFS(join(suiteRoot, `vitest-test-${randomUUID()}`), structure, ensureConfig)

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
export const vitestBin = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')

export const RECORD_PID = `import { appendFileSync } from 'node:fs'\nappendFileSync(new URL('./pids', import.meta.url), \`\${process.pid}\\n\`)\n`

export const ORDERED_SEQUENCER = StableTestFileOrderSorter

export const BY_NAME_CONFIG_SNIPPET = `
import { BaseSequencer } from 'vitest/node'
class ByName extends BaseSequencer {
  async sort(files) {
    return [...files].sort((a, b) => (a.moduleId < b.moduleId ? -1 : 1))
  }
}
`

export function poolConfigExpr(optionsLiteral = '{}'): string {
  return `(process.env.POOL === 'node-instances' ? nodeInstances({ fallback: 'error', ...${optionsLiteral} }) : 'forks')`
}

export interface PoolRunSummary {
  root: string
  exitCode: number
  files: Record<string, string>
  tests: Record<string, string>
  stdout: string
  stderr: string
  coverage?: Record<string, string>
  pids: Set<string>
}

export interface ComparePoolsOptions {
  poolOptions?: NodeInstancesOptions
  config?: Omit<RunVitestConfig, 'pool' | 'root'>
  cli?: boolean
  cliArgs?: string[]
  cliEnv?: Record<string, string>
  expectedExitCode?: number
  expectNoTests?: boolean
  expectedHosts?: number
  allowedExitWarning?: 'crash-on-create' | 'crash-on-free'
  prepare?: (root: string, pool: 'forks' | 'node-instances') => void | Promise<void>
}

function readPids(root: string): Set<string> {
  const file = join(root, 'pids')
  if (!existsSync(file)) {
    return new Set()
  }
  return new Set(readFileSync(file, 'utf8').split('\n').filter(Boolean))
}

function readCoverageCounts(dir: string): Record<string, string> {
  const file = join(dir, 'coverage-final.json')
  const coverage = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    { s: unknown; b: unknown; f: unknown }
  >
  const counts: Record<string, string> = {}
  for (const [filepath, { s, b, f }] of Object.entries(coverage)) {
    const name = filepath.replaceAll('\\', '/').split('/').pop()!
    counts[name] = JSON.stringify({ s, b, f })
  }
  return counts
}

async function runSinglePoolInProcess(
  pool: 'forks' | 'node-instances',
  structure: TestFsStructure,
  opts: ComparePoolsOptions,
): Promise<PoolRunSummary> {
  const hasConfigFile = Object.keys(structure).some((k) => k.includes('.config.'))
  const fs = createSuiteTmpFS({ ...structure }, !hasConfigFile)
  await opts.prepare?.(fs.root, pool)

  const coverageEnabled = Boolean(opts.config?.coverage?.enabled)
  const coverageDir = join(fs.root, 'coverage')

  const poolValue =
    pool === 'node-instances' ? nodeInstances({ fallback: 'error', ...opts.poolOptions }) : 'forks'

  const prevPool = process.env.POOL
  process.env.POOL = pool
  let run: Awaited<ReturnType<typeof runVitest>>
  try {
    run = await runVitest(
      {
        root: fs.root,
        ...(hasConfigFile ? {} : { config: false, pool: poolValue }),
        ...opts.config,
        $cliOptions: {
          maxWorkers: opts.config?.maxWorkers,
          ...opts.config?.$cliOptions,
        },
        env: {
          VSCODE_INSPECTOR_OPTIONS: '',
          POOL: pool,
          ...opts.config?.env,
        },
        ...(coverageEnabled
          ? {
              coverage: {
                ...opts.config?.coverage,
                enabled: true,
                reportsDirectory: coverageDir,
              },
            }
          : {}),
      },
      opts.config?.$cliFilters ?? [],
      { fails: (opts.expectedExitCode ?? 0) !== 0 },
    )
    await run.ctx?.close()
  } finally {
    if (prevPool === undefined) {
      delete process.env.POOL
    } else {
      process.env.POOL = prevPool
    }
  }

  const files: Record<string, string> = {}
  const tests: Record<string, string> = {}
  for (const mod of run.results) {
    const proj = mod.project.name ? `${mod.project.name}:` : ''
    const rel = `${proj}${relative(fs.root, mod.moduleId)}`
    const testCases = [...mod.children.allTests()]
    const state = mod.state()
    files[rel] =
      state === 'passed'
        ? 'passed'
        : state === 'skipped'
          ? 'skipped'
          : testCases.some((t) => t.result().state === 'failed') || state === 'failed'
            ? 'failed'
            : state
    for (const tc of testCases) {
      tests[`${rel} > ${tc.fullName}`] = tc.result().state
    }
  }

  return {
    root: fs.root,
    exitCode: run.exitCode ?? 0,
    files,
    tests,
    stdout: run.stdout,
    stderr: run.stderr,
    coverage: coverageEnabled ? readCoverageCounts(coverageDir) : undefined,
    pids: readPids(fs.root),
  }
}

async function runSinglePoolCli(
  pool: 'forks' | 'node-instances',
  structure: TestFsStructure,
  opts: ComparePoolsOptions,
): Promise<PoolRunSummary> {
  const fs = createSuiteTmpFS({ ...structure }, false)
  await opts.prepare?.(fs.root, pool)

  const reportFile = join(fs.root, '.report.json')
  const coverageDir = join(fs.root, '.coverage')
  const cliArgs = opts.cliArgs ?? []
  const coverageEnabled = cliArgs.includes('--coverage.enabled')

  const { VSCODE_INSPECTOR_OPTIONS: _, ...baseEnv } = process.env
  let exitCode = 0
  let stdout = ''
  let stderr = ''
  try {
    const res = await execFileAsync(
      process.execPath,
      [
        vitestBin,
        'run',
        '--configLoader',
        'runner',
        '--reporter=verbose',
        '--reporter=json',
        `--outputFile.json=${reportFile}`,
        `--coverage.reportsDirectory=${coverageDir}`,
        ...cliArgs,
      ],
      {
        cwd: fs.root,
        env: {
          ...baseEnv,
          NO_COLOR: '1',
          CI: 'true',
          POOL: pool,
          ...opts.cliEnv,
        },
        timeout: 110_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    )
    stdout = res.stdout
    stderr = res.stderr
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      code?: number | string
      signal?: NodeJS.Signals | null
      stdout?: string
      stderr?: string
    }
    if (err.signal || typeof err.code !== 'number') {
      throw error
    }
    exitCode = err.code
    stdout = err.stdout ?? ''
    stderr = err.stderr ?? ''
  }

  const report = JSON.parse(readFileSync(reportFile, 'utf8')) as {
    testResults: {
      name: string
      status: string
      assertionResults: { fullName: string; status: string }[]
    }[]
  }
  const files: Record<string, string> = {}
  const tests: Record<string, string> = {}
  for (const file of report.testResults) {
    const rel = relative(fs.root, file.name)
    files[rel] = file.status
    for (const tc of file.assertionResults) {
      tests[`${rel} > ${tc.fullName}`] = tc.status
    }
  }

  return {
    root: fs.root,
    exitCode,
    files,
    tests,
    stdout,
    stderr,
    coverage: coverageEnabled ? readCoverageCounts(coverageDir) : undefined,
    pids: readPids(fs.root),
  }
}

export async function comparePools(
  structure: TestFsStructure,
  opts: ComparePoolsOptions = {},
): Promise<{ forks: PoolRunSummary; nodeInstances: PoolRunSummary }> {
  const runner = opts.cli ? runSinglePoolCli : runSinglePoolInProcess
  const forks = await runner('forks', structure, opts)
  const ni = await runner('node-instances', structure, opts)

  const expectedExit = opts.expectedExitCode ?? 0
  expect(forks.exitCode, `forks stderr:\n${forks.stderr}`).toBe(expectedExit)
  expect(ni.exitCode, `node-instances stderr:\n${ni.stderr}`).toBe(expectedExit)

  if (!opts.expectNoTests) {
    expect(Object.keys(ni.files).length).toBeGreaterThan(0)
  }

  expect(ni.files).toEqual(forks.files)
  expect(ni.tests).toEqual(forks.tests)
  expect(ni.coverage).toEqual(forks.coverage)

  expect(ni.stderr).not.toContain('Using the "forks" pool instead.')
  expect(`${ni.stdout}\n${ni.stderr}`).not.toContain('Timeout waiting for worker to respond')

  for (const [label, res] of [
    ['forks', forks],
    ['node-instances', ni],
  ] as const) {
    const exitWarnings = res.stderr
      .split(/\r?\n/)
      .filter((line) => line.includes('[@vitest/pool-node-instances] A child process exited'))

    if (label === 'node-instances' && opts.allowedExitWarning === 'crash-on-create') {
      expect(exitWarnings).toHaveLength(1)
      expect(exitWarnings[0]).toMatch(
        /^\[@vitest\/pool-node-instances\] A child process exited with exit code 139 after \d+ test files, before the next file started\. Starting the file in a new child process\.$/,
      )
    } else if (label === 'node-instances' && opts.allowedExitWarning === 'crash-on-free') {
      expect(exitWarnings).toHaveLength(1)
      expect(exitWarnings[0]).toMatch(
        /^\[@vitest\/pool-node-instances\] A child process exited with exit code 134 when the pool freed the environment of test file .*1-crashes-on-free\.test\.ts\.$/,
      )
    } else {
      expect(exitWarnings).toEqual([])
    }
  }

  if (opts.expectedHosts !== undefined) {
    expect(ni.pids.size).toBe(opts.expectedHosts)
  }

  return { forks, nodeInstances: ni }
}
