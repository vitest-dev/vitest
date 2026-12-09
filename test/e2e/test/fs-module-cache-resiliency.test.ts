import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'pathe'
import { afterEach, expect, test } from 'vitest'
import {
  readModuleCacheFolders,
  runInlineTests,
  runVitest,
  runVitestCli,
  useTmpFS,
} from '#test-utils'

// The on-disk module cache is an optimisation. It lives in a directory nobody
// owns exclusively — CI images sweep it mid-run, disks fill up, mounts are
// mounted read-only — so every failure to write or read it has to degrade to
// serving the module inline instead of failing the run.

const restore: Array<() => void> = []

afterEach(() => {
  restore.splice(0).forEach((fn) => fn())
})

// Windows ignores the POSIX mode bits `chmodSync` sets on a directory, so there
// the cache stays writable and this scenario cannot be staged at all.
test.skipIf(process.platform === 'win32')(
  'a cache directory that cannot be written to does not fail the run',
  async () => {
    const cachePath = join(import.meta.dirname, '../fixtures/.tmp-readonly-module-cache')
    rmSync(cachePath, { force: true, recursive: true })
    mkdirSync(cachePath, { recursive: true })
    chmodSync(cachePath, 0o555)
    restore.push(() => {
      chmodSync(cachePath, 0o755)
      rmSync(cachePath, { force: true, recursive: true })
    })

    const { stderr, testTree } = await runInlineTests(
      {
        'sum.js': `export const sum = (a, b) => a + b`,
        'basic.test.js': /* js */ `
      import { expect, test } from "vitest"
      import { sum } from "./sum.js"
      test("still runs without a writable cache", () => {
        expect(sum(1, 2)).toBe(3)
      })
    `,
      },
      {
        fsModuleCache: true,
        fsModuleCachePath: cachePath,
      },
    )

    // the error code inside the message depends on the platform, so match our text
    expect(stderr.match(/could not be created/g)).toHaveLength(1)
    expect(testTree()).toMatchObject({
      'basic.test.js': {
        'still runs without a writable cache': 'passed',
      },
    })
    // nothing could be written, and that is fine
    expect(readdirSync(cachePath)).toEqual([])
  },
)

test.skipIf(process.platform === 'win32')(
  'a cache of an older Vitest version that cannot be removed does not fail the run',
  async () => {
    // a read-only parent stops both the rename and the removal of the cache directory
    const parent = join(import.meta.dirname, '../fixtures/.tmp-readonly-legacy-cache')
    const cachePath = join(parent, 'cache')
    rmSync(parent, { force: true, recursive: true })
    mkdirSync(cachePath, { recursive: true })
    writeFileSync(join(cachePath, '_metadata.json'), JSON.stringify({ lockfileHash: 'outdated' }))
    chmodSync(parent, 0o555)
    restore.push(() => {
      chmodSync(parent, 0o755)
      rmSync(parent, { force: true, recursive: true })
    })

    const { stderr, testTree } = await runInlineTests(
      {
        'sum.js': `export const sum = (a, b) => a + b`,
        'basic.test.js': /* js */ `
      import { expect, test } from "vitest"
      import { sum } from "./sum.js"
      test("still runs", () => {
        expect(sum(1, 2)).toBe(3)
      })
    `,
      },
      {
        fsModuleCache: true,
        fsModuleCachePath: cachePath,
      },
    )

    // the error code inside the message depends on the platform, so match our text
    expect(
      stderr.match(/failed to remove fs cache created by an older Vitest version/g),
    ).toHaveLength(1)
    expect(testTree()).toMatchObject({
      'basic.test.js': {
        'still runs': 'passed',
      },
    })
    expect(readModuleCacheFolders(cachePath)).toHaveLength(1)
  },
)

test('a cached file removed mid-run is re-transformed instead of failing', async () => {
  const cachePath = join(import.meta.dirname, '../fixtures/.tmp-swept-module-cache')
  rmSync(cachePath, { force: true, recursive: true })
  restore.push(() => rmSync(cachePath, { force: true, recursive: true }))

  // `a` imports the shared module (populating the cache and the server's
  // in-memory pointer to it), then deletes the cache from under the run. `b`
  // imports the same module afterwards, so the server has to notice its
  // pointer is dangling and re-transform rather than hand back a dead path.
  const { stderr, testTree } = await runInlineTests(
    {
      'shared.js': `export const shared = "shared-value"`,
      'a.test.js': /* js */ `
      import { rmSync } from "node:fs"
      import { expect, test } from "vitest"
      import { shared } from "./shared.js"
      test("populates the cache, then sweeps it", () => {
        expect(shared).toBe("shared-value")
        rmSync(${JSON.stringify(cachePath)}, { force: true, recursive: true })
      })
    `,
      'b.test.js': /* js */ `
      import { expect, test } from "vitest"
      import { shared } from "./shared.js"
      test("still resolves the swept module", () => {
        expect(shared).toBe("shared-value")
      })
    `,
    },
    {
      fsModuleCache: true,
      fsModuleCachePath: cachePath,
      // run the files in order in one process so `a` reliably sweeps the cache
      // before `b` asks the server for the same module
      fileParallelism: false,
      maxWorkers: 1,
      minWorkers: 1,
      sequence: { shuffle: false },
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchObject({
    'a.test.js': {
      'populates the cache, then sweeps it': 'passed',
    },
    'b.test.js': {
      'still resolves the swept module': 'passed',
    },
  })
})

test('the cache is still populated and reused when nothing interferes', async () => {
  const cachePath = join(import.meta.dirname, '../fixtures/.tmp-healthy-module-cache')
  rmSync(cachePath, { force: true, recursive: true })
  restore.push(() => rmSync(cachePath, { force: true, recursive: true }))

  const structure = {
    'sum.js': `export const sum = (a, b) => a + b`,
    'basic.test.js': /* js */ `
      import { expect, test } from "vitest"
      import { sum } from "./sum.js"
      test("adds", () => {
        expect(sum(1, 2)).toBe(3)
      })
    `,
  }
  const config = {
    fsModuleCache: true,
    fsModuleCachePath: cachePath,
  }

  const cold = await runInlineTests(structure, config)
  expect(cold.stderr).toBe('')
  expect(existsSync(cachePath)).toBe(true)
  const written = readdirSync(cachePath).length
  // the degradation paths must not have turned caching off altogether
  expect(written).toBeGreaterThan(0)

  const warm = await runInlineTests(structure, config)
  expect(warm.stderr).toBe('')
  expect(warm.testTree()).toMatchObject({
    'basic.test.js': { adds: 'passed' },
  })
})

test('cached modules are invalidated after every lockfile change', async () => {
  const firstRun = await runInlineTests({
    'package.json': JSON.stringify({ type: 'module' }),
    'vitest.config.js': /* js */ `
      export default {
        test: {
          fsModuleCache: true,
          fsModuleCachePath: './node_modules/.vitest-fs-cache',
          deps: {
            optimizer: {
              ssr: {
                enabled: true,
                include: ['optimized-dep'],
              },
            },
          },
        },
      }
    `,
    'node_modules/.pnpm/lock.yaml': 'lockfile generation 1',
    'node_modules/optimized-dep/package.json': JSON.stringify({
      name: 'optimized-dep',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/optimized-dep/index.js': `export default 'optimized'`,
    'node_modules/mocked-dep/package.json': JSON.stringify({
      name: 'mocked-dep',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/mocked-dep/index.js': `export default 'original'`,
    'subject.js': `
      import value from 'mocked-dep'
      export const getValue = () => value
    `,
    'basic.test.js': /* js */ `
      import { expect, test, vi } from 'vitest'
      import { getValue } from './subject.js'

      vi.mock('mocked-dep', () => ({ default: 'mocked' }))

      test('uses the mock', () => {
        expect(getValue()).toBe('mocked')
      })
    `,
  })

  const fs = firstRun.fs
  const first = {
    errorTree: firstRun.errorTree(),
    stderr: firstRun.stderr,
  }
  await firstRun.ctx?.close()

  async function run() {
    const result = await runVitest({ root: fs.root })
    const errorTree = result.errorTree()
    await result.ctx?.close()
    return { errorTree, stderr: result.stderr }
  }

  fs.editFile('node_modules/.pnpm/lock.yaml', () => 'lockfile generation 2')
  const second = await run()
  fs.editFile('node_modules/.pnpm/lock.yaml', () => 'lockfile generation 3')
  const third = await run()

  expect([first.stderr, second.stderr, third.stderr]).toEqual(['', '', ''])
  expect([first.errorTree, second.errorTree, third.errorTree]).toMatchInlineSnapshot(`
    [
      {
        "basic.test.js": {
          "uses the mock": "passed",
        },
      },
      {
        "basic.test.js": {
          "uses the mock": "passed",
        },
      },
      {
        "basic.test.js": {
          "uses the mock": "passed",
        },
      },
    ]
  `)
})

test('parallel runs clearing a cache of an older Vitest version do not fail', async () => {
  const { root } = useTmpFS({
    'vitest.config.js': /* js */ `
      export default {
        test: {
          fsModuleCache: true,
          fsModuleCachePath: './node_modules/.vitest-fs-cache',
        },
      }
    `,
    'node_modules/.pnpm/lock.yaml': 'new lockfile',
    'basic.test.js': /* js */ `
      import { expect, test } from "vitest"
      test("runs", () => {
        expect(1).toBe(1)
      })
    `,
  })

  // a cache in the layout of an older Vitest version, large enough to still
  // be removed by one process when another one has already recreated it
  const cachePath = join(root, 'node_modules/.vitest-fs-cache')
  mkdirSync(cachePath, { recursive: true })
  writeFileSync(join(cachePath, '_metadata.json'), JSON.stringify({ lockfileHash: 'outdated' }))
  for (let i = 0; i < 1000; i++) {
    writeFileSync(join(cachePath, `outdated-${i}`), '')
  }

  const runs = await Promise.all(
    Array.from({ length: 4 }, () => runVitestCli('run', '--root', root)),
  )

  expect(runs.map((run) => run.stderr)).toEqual(['', '', '', ''])
  expect(runs.map((run) => run.exitCode)).toEqual([0, 0, 0, 0])
  expect(readdirSync(cachePath).filter((file) => file.startsWith('outdated-'))).toEqual([])
  expect(
    readdirSync(join(root, 'node_modules')).filter((file) => file.startsWith('.vitest-fs-cache')),
  ).toEqual(['.vitest-fs-cache'])
  expect(existsSync(join(cachePath, '_metadata.json'))).toBe(false)
})

test('parallel runs removing the cache of the previous lockfile do not fail', async () => {
  const { root, editFile } = useTmpFS({
    'vitest.config.js': /* js */ `
      export default {
        test: {
          fsModuleCache: true,
          fsModuleCachePath: './node_modules/.vitest-fs-cache',
        },
      }
    `,
    'node_modules/.pnpm/lock.yaml': 'lockfile generation 1',
    'basic.test.js': /* js */ `
      import { expect, test } from "vitest"
      test("runs", () => {
        expect(1).toBe(1)
      })
    `,
  })

  const cachePath = join(root, 'node_modules/.vitest-fs-cache')
  const first = await runVitest({ root })
  expect(first.stderr).toBe('')
  await first.ctx?.close()

  // large enough to still be removed by one process when another one starts
  const [outdated] = readModuleCacheFolders(cachePath)
  for (let i = 0; i < 1000; i++) {
    writeFileSync(join(outdated, `outdated-${i}`), '')
  }

  editFile('node_modules/.pnpm/lock.yaml', () => 'lockfile generation 2')
  const runs = await Promise.all(
    Array.from({ length: 4 }, () => runVitestCli('run', '--root', root)),
  )

  expect(runs.map((run) => run.stderr)).toEqual(['', '', '', ''])
  expect(runs.map((run) => run.exitCode)).toEqual([0, 0, 0, 0])
  expect(existsSync(outdated)).toBe(false)
  expect(readModuleCacheFolders(cachePath)).toHaveLength(1)
})

test('packages with different lockfiles do not remove the cache of each other', async () => {
  const config = /* js */ `
    export default {
      test: {
        fsModuleCache: true,
        fsModuleCachePath: '../../node_modules/.vitest-fs-cache',
      },
    }
  `
  const sum = `export const sum = (a, b) => a + b`
  const sumTest = /* js */ `
    import { expect, test } from "vitest"
    import { sum } from "./sum.js"
    test("adds", () => {
      expect(sum(1, 2)).toBe(3)
    })
  `
  const { root, editFile } = useTmpFS({
    'node_modules/.pnpm/lock.yaml': 'workspace lockfile generation 1',
    'packages/app/vitest.config.js': config,
    'packages/app/sum.js': sum,
    'packages/app/sum.test.js': sumTest,
    'packages/tool/node_modules/.pnpm/lock.yaml': 'tool lockfile',
    'packages/tool/vitest.config.js': config,
    'packages/tool/sum.js': sum,
    'packages/tool/sum.test.js': sumTest,
  })

  async function run(name: string) {
    const { stdout, stderr, ctx } = await runVitest({ root: join(root, 'packages', name) })
    await ctx?.close()
    const cacheRow = stdout.split('\n').find((line) => line.trimStart().startsWith('Cache '))
    return `${name}: ${stderr || cacheRow?.trim()}`
  }

  const runs = [await run('app'), await run('tool'), await run('app')]
  editFile('node_modules/.pnpm/lock.yaml', () => 'workspace lockfile generation 2')
  runs.push(await run('tool'), await run('app'))

  expect(runs).toMatchInlineSnapshot(`
    [
      "app: Cache  2 transformed · saved to ../../node_modules/.vitest-fs-cache",
      "tool: Cache  2 transformed",
      "app: Cache  2 from disk",
      "tool: Cache  2 from disk",
      "app: Cache  2 transformed",
    ]
  `)
  expect(readModuleCacheFolders(join(root, 'node_modules/.vitest-fs-cache'))).toHaveLength(2)
})
