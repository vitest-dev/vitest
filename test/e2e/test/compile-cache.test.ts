import type { TestModule } from 'vitest/node'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { runInlineTests, runVitestCli } from '../../test-utils'

const fixture = resolve(import.meta.dirname, '../fixtures/compile-cache')
const cacheDir = resolve(fixture, 'node_modules/.cache/compile-cache-test')

function cacheEntries(dir = cacheDir): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((file) =>
    statSync(join(dir, file)).isFile(),
  )
}

test('NODE_COMPILE_CACHE redirects the compile cache and the worker persists its graph', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  // the fixture test asserts that the worker sees this exact NODE_COMPILE_CACHE
  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECTED_COMPILE_CACHE_DIR: cacheDir,
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)

  // jsdom is only loaded inside the worker, so its modules can reach the
  // cache only through the worker flush — the CLI graph alone is ~150 entries,
  // the worker graph pushes it past 1000
  expect(cacheEntries().length).toBeGreaterThan(300)
})

test('NODE_DISABLE_COMPILE_CACHE wins over NODE_COMPILE_CACHE', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          NODE_DISABLE_COMPILE_CACHE: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)
  expect(existsSync(cacheDir)).toBe(false)
})

test('the cache is stripped from workers when v8 coverage is enabled', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECT_COVERAGE_STRIPPED: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
    '--coverage.enabled',
    '--coverage.provider=v8',
    '--coverage.reporter=text',
  )

  expect(exitCode).toBe(0)

  // the CLI process itself still persists its own graph (Node enabled its
  // cache from the env var at startup, before coverage is known), but the
  // worker's jsdom graph must not reach the cache
  const entries = existsSync(cacheDir) ? cacheEntries() : []
  expect(entries.length).toBeLessThan(300)
})

const probe = `
import module from 'node:module'
import { test } from 'vitest'

test('probe', ({ task }) => {
  const cache = module.getCompileCacheDir() ? 'on' : 'off'
  const variables = [process.env.NODE_COMPILE_CACHE, process.env.VITEST_INTERNAL_COMPILE_CACHE].filter(Boolean)
  task.meta.probe = 'cache ' + cache + ', variables ' + variables.length
})
`

function probeFiles(count: number) {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`probe-${i}.test.js`, probe]))
}

function probeResults(modules: readonly TestModule[]) {
  const results = modules.flatMap((module) =>
    Array.from(module.children.allTests(), (test) => (test.meta() as { probe?: string }).probe),
  )
  return [...new Set(results)]
}

async function rerunFirstProbe(result: Awaited<ReturnType<typeof runInlineTests>>) {
  const file = result.fs.resolveFile('probe-0.test.js')
  const { testModules } = await result.ctx!.runTestSpecifications(
    result.ctx!.getModuleSpecifications(file),
  )
  return probeResults(testModules.filter((module) => module.moduleId === file))
}

// the shared cache is used only on Linux
const cacheWithTenFiles = process.platform === 'linux' ? 'cache on' : 'cache off'

test.for([
  [10, `${cacheWithTenFiles}, variables 0`],
  [9, 'cache off, variables 0'],
] as const)('%i test files with maxWorkers 1 in watch mode: %s', async ([count, expected]) => {
  const result = await runInlineTests(probeFiles(count), {
    pool: 'forks',
    maxWorkers: 1,
    watch: true,
  })

  expect(result.stderr).toBe('')
  expect(probeResults(result.results)).toEqual([expected])
  // a rerun of one file uses the cache only if the previous run created it
  expect(await rerunFirstProbe(result)).toEqual([expected])
})

test('type checking in the same project keeps the shared compile cache', async () => {
  vi.stubEnv('VITEST_DISABLE_EXPERIMENTAL_LOG', '1')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { stderr, results } = await runInlineTests(
    {
      ...probeFiles(10),
      'types.test-d.ts': `
import { expectTypeOf, test } from 'vitest'

test('types', () => {
  expectTypeOf(1).toBeNumber()
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'esnext',
          module: 'esnext',
          moduleResolution: 'bundler',
          skipLibCheck: true,
        },
        include: ['./*.test-d.ts'],
      }),
    },
    { pool: 'forks', maxWorkers: 1, typecheck: { enabled: true } },
  )

  expect(stderr).toBe('')
  const probes = results.filter((module) => module.moduleId.endsWith('.test.js'))
  expect(probeResults(probes)).toEqual([`${cacheWithTenFiles}, variables 0`])
})

test.for([
  ['isolate: false', { isolate: false }],
  ['NODE_DISABLE_COMPILE_CACHE', { env: { NODE_DISABLE_COMPILE_CACHE: '1' } }],
] as const)('%s keeps the shared compile cache off', async ([, config]) => {
  const { stderr, results } = await runInlineTests(probeFiles(10), {
    pool: 'forks',
    maxWorkers: 1,
    ...config,
  })

  expect(stderr).toBe('')
  expect(probeResults(results)).toEqual(['cache off, variables 0'])
})

// Each file loads a module of a unique size, so cache entries map back to files.
// The first worker stays in its teardown until all other workers are in theirs.
const ownModuleFiles = {
  'env.js': `
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = join(import.meta.dirname, 'stopped')

export default {
  name: 'env',
  viteEnvironment: 'ssr',
  setup: () => ({
    async teardown() {
      writeFileSync(join(directory, String(globalThis.index)), '')
      while (globalThis.isFirst && readdirSync(directory).length < 10) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
  }),
}
`,
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [
      `own-${i}.cjs`,
      `module.exports = '${'x'.repeat(1_000_000 + i * 100_000)}'`,
    ]),
  ),
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [
      `own-${i}.test.js`,
      `
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'vitest'

const directory = join(import.meta.dirname, 'stopped')

test('loads its own module', async () => {
  createRequire(import.meta.url)('./own-${i}.cjs')
  globalThis.index = ${i}
  globalThis.isFirst = !existsSync(directory)
  mkdirSync(directory, { recursive: true })
  while (!globalThis.isFirst && !readdirSync(directory).length) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
})
`,
    ]),
  ),
}

test.runIf(process.platform === 'linux')(
  'skips writing the shared compile cache while another worker writes it',
  async () => {
    const { ctx, stderr, results } = await runInlineTests(ownModuleFiles, {
      pool: 'forks',
      maxWorkers: 1,
      environment: './env.js',
      testTimeout: 0,
      teardownTimeout: 60_000,
      watch: true,
    })
    expect(stderr).toBe('')

    const first = Number(results[0].moduleId.match(/own-(\d)/)![1])
    const directory = join(ctx!.getRootProject().tmpDir, 'compile-cache')
    await expect
      .poll(
        () =>
          cacheEntries(directory)
            .map((file) => Math.floor(statSync(join(directory, file)).size / 100_000) - 10)
            .filter((index) => index >= 0),
        { timeout: 30_000 },
      )
      .toEqual([first])
  },
)
