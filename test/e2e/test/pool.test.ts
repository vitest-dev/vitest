import type { DeferPromise } from '@vitest/utils/helpers'
import type { SerializedConfig } from 'vitest'
import type {
  PoolOptions,
  PoolWorker,
  TestUserConfig,
  WorkerRequest,
  WorkerResponse,
} from 'vitest/node'
import EventEmitter from 'node:events'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import { createDefer } from '@vitest/utils/helpers'
import { normalize } from 'pathe'
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest'
import { ForksPoolWorker } from 'vitest/node'
import { runInlineTests, runVitest, StableTestFileOrderSorter } from '../../test-utils'

describe.each(['forks', 'threads', 'vmThreads', 'vmForks'])('%s', async (pool) => {
  test('resolves top-level pool', async () => {
    const config = await getConfig({ pool })

    expect(config.pool).toBe(pool)
  })

  test("can capture worker's stdout and stderr", async () => {
    const { stdout, stderr } = await runVitest({
      root: './fixtures/pool',
      include: ['write-to-stdout-and-stderr.test.ts'],
      pool,
    })

    expect(stderr).toContain('Worker writing to stderr')
    expect(stdout).toContain('Worker writing to stdout')
    expect(stderr).toContain(
      'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 3 message listeners added to [TestFixturesCustomEmitter]',
    )
  })
})

test('extended project inherits top-level pool related options', async () => {
  const config = await getConfig(
    {
      projects: [
        {
          extends: true,
          test: { name: 'example' },
        },
      ],
    },
    // project.extends works weirdly with runVitest(). Need to pass it here in cli options instead.
    { pool: 'threads', isolate: false },
  )

  expect(config.pool).toBe('threads')
  expect(config.isolate).toBe(false)
})

test('project level pool options overwrites top-level', async () => {
  const config = await getConfig({
    pool: 'vmForks',
    maxWorkers: 4,
    fileParallelism: true,
    projects: [
      {
        extends: true,
        test: { pool: 'vmThreads', fileParallelism: false },
      },
    ],
  })

  expect(config.pool).toBe('vmThreads')
  expect(config.maxWorkers).toBe(1)
})

test('serialized config includes slowTestThreshold', async () => {
  const config = await getConfig({})

  expect(config.slowTestThreshold).toBe(300)
})

test('isolated single worker pool receives single testfile at once', async () => {
  const files = await getConfig<string[]>(
    {
      maxWorkers: 1,
      isolate: true,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('non-isolated single worker pool receives all testfiles at once', async () => {
  const files = await getConfig<string[]>(
    {
      maxWorkers: 1,
      isolate: false,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/a.test.ts",
      "<process-cwd>/fixtures/pool/b.test.ts",
      "<process-cwd>/fixtures/pool/c.test.ts",
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('non-isolated happy-dom worker pool receives all testfiles at once', async () => {
  const files = await getConfig<string[]>(
    {
      fileParallelism: false,
      isolate: false,
      environment: 'happy-dom',
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/a.test.ts",
      "<process-cwd>/fixtures/pool/b.test.ts",
      "<process-cwd>/fixtures/pool/c.test.ts",
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('worker start failure should not hang', async () => {
  const stop = vi.fn()

  const { stdout, stderr } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts'],
    pool: {
      name: 'pool-with-crashing-workers',
      // @ts-expect-error -- intentional
      createPoolWorker: () => ({
        start: () => Promise.reject(new Error('Mock')),
        stop,
        on() {},
        off() {},
        send() {},
      }),
    },
  })

  expect(stderr).toContain(
    'Error: [vitest-pool]: Failed to start pool-with-crashing-workers worker for test files',
  )
  expect(stderr).toContain('a.test.ts')
  expect(stderr).toContain('Caused by: Error: Mock')
  expect(stdout).toContain('Errors  1 error')

  expect(stop).toHaveBeenCalled()
})

test('worker stop failure is not reported as a teardown timeout', async () => {
  const teardownTimeout = 100

  const { vitest } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts'],
    teardownTimeout,
    pool: {
      name: 'pool-with-failing-stop',
      // @ts-expect-error -- intentional
      createPoolWorker: () => ({
        start: () => Promise.reject(new Error('Start failure')),
        stop: () => Promise.reject(new Error('Stop failure')),
        on() {},
        off() {},
        send() {},
      }),
    },
  })

  await new Promise((resolve) => setTimeout(resolve, teardownTimeout * 2))

  const errors = vitest.stderr
    .split('\n')
    .filter((line) => line.includes('[vitest-pool]'))
    .map((line) => line.replace(/ for test files \S+/, ' for test files <file>'))

  expect(errors).toMatchInlineSnapshot(`
    [
      "Error: [vitest-pool]: Failed to start pool-with-failing-stop worker for test files <file>",
      "[vitest-pool]: Failed to terminate pool-with-failing-stop worker for test files <file> Error: Stop failure",
    ]
  `)
})

test('worker that fails to start is not re-used', async () => {
  const workerStartups = new Map<number, number>()
  let counter = 0

  class CustomWorkers extends ForksPoolWorker {
    private id = 0
    private starts = 0
    override name = 'custom-forks'

    constructor(options: PoolOptions) {
      super(options)
      this.id = counter++
    }

    override async start() {
      this.starts++
      workerStartups.set(this.id, this.starts)

      await super.start()

      if (this.id === 1) {
        throw new Error('Intentional failure on first worker start')
      }
    }
  }

  const { stderr } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts', 'b.test.ts', 'c.test.ts'],
    maxWorkers: 2,
    isolate: false,
    pool: {
      name: 'custom-forks',
      createPoolWorker: (options) => new CustomWorkers(options),
    },
  })

  // Three workers should each have started just once:
  expect(workerStartups).toMatchInlineSnapshot(`
    Map {
      0 => 1,
      1 => 1,
      2 => 1,
    }
  `)

  const errors = stderr
    .split('\n')
    .filter((line) => /^(Error|Caused by):/.test(line))
    .map((line) => line.replace(/ for test files .+$/, ' for test files <file>.'))

  expect(errors).toMatchInlineSnapshot(`
    [
      "Error: [vitest-pool]: Failed to start custom-forks worker for test files <file>.",
      "Caused by: Error: Intentional failure on first worker start",
    ]
  `)
})

// Stub workers that record if they were asked to write the compile cache.
// `delays` pauses a step until another step is reached, or for N ms.
function createRecordingPool(delays: Record<string, string | number>) {
  const stops: string[] = []
  const steps: Record<string, DeferPromise<void>> = {}
  let started = 0

  async function waitFor(step: string) {
    await (steps[step] ??= createDefer())
    // let the pool finish handling this step
    await setImmediate()
  }

  async function reach(step: string) {
    ;(steps[step] ??= createDefer()).resolve()
    const delay = delays[step]
    if (delay) {
      await (typeof delay === 'string' ? waitFor(delay) : sleep(delay))
    }
  }

  function createPoolWorker(): PoolWorker {
    const index = started++
    const emitter = new EventEmitter()
    const respond = (type: WorkerResponse['type']) => {
      emitter.emit('message', { type, __vitest_worker_response__: true })
    }
    return {
      name: 'recording',
      start: async () => {},
      async stop() {
        await reach(`stop ${index}`)
        void reach(`stopped ${index}`)
      },
      send(message) {
        if (message.type === 'start') {
          respond('started')
        } else if (message.type === 'run') {
          void reach(`run ${index}`).then(() => respond('testfileFinished'))
        } else if (message.type === 'stop') {
          stops.push(message.skipCompileCache ? 'skips' : 'writes')
          respond('stopped')
        }
      },
      on: (event, callback) => emitter.on(event, callback),
      off: (event, callback) => emitter.off(event, callback),
      deserialize: (data) => data,
    }
  }

  return { pool: { name: 'recording', createPoolWorker }, stops, waitFor }
}

const fourTestFiles = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`${i}.test.js`, '']))
const sharedCompileCache = { VITEST_INTERNAL_COMPILE_CACHE: '1' }

// worker 1 stops while worker 0 writes, worker 2 starts before worker 0 is done, worker 3 after
const firstWriterDelays = { 'stop 0': 'run 2', 'run 2': 'stopped 0' }

test.for([
  ['shared', sharedCompileCache, ['writes', 'skips', 'skips', 'writes']],
  ['user', {}, ['writes', 'writes', 'writes', 'writes']],
] as const)(
  'skips overlapping writes only for the shared compile cache (%s)',
  async ([, env, expected]) => {
    const { pool, stops } = createRecordingPool(firstWriterDelays)
    const { stderr } = await runInlineTests(fourTestFiles, { env, maxWorkers: 1, pool })

    expect(stderr).not.toContain('[vitest-pool]')
    expect(stops).toEqual(expected)
  },
)

test('type checking does not count as writing the shared compile cache', async () => {
  vi.stubEnv('VITEST_DISABLE_EXPERIMENTAL_LOG', '1')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { pool, stops } = createRecordingPool(firstWriterDelays)
  const { stderr } = await runInlineTests(
    {
      ...fourTestFiles,
      'types.test-d.ts': `import { test } from 'vitest'; test('passes', () => {})`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          noEmit: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          skipLibCheck: true,
        },
        include: ['./*.test-d.ts'],
      }),
    },
    { env: sharedCompileCache, maxWorkers: 1, pool, typecheck: { enabled: true } },
  )

  expect(stderr).toBe('')
  expect(stops).toEqual(['writes', 'skips', 'skips', 'writes'])
})

test('a run without the shared compile cache does not count as writing it', async () => {
  const { pool, stops, waitFor } = createRecordingPool({
    'stop 1': 'run 3',
    'run 3': 'stopped 1',
  })
  const { ctx, vitest } = await runInlineTests(fourTestFiles, {
    $cliFilters: ['0.test.js'],
    env: {},
    maxWorkers: 1,
    pool,
    watch: true,
  })
  await waitFor('stopped 0')

  Object.assign(ctx!.config.env, sharedCompileCache)
  await ctx!.runTestSpecifications(await ctx!.globTestSpecifications())
  await ctx!.close()

  expect(vitest.stderr).not.toContain('[vitest-pool]')
  expect(stops).toEqual(['writes', 'writes', 'skips', 'skips', 'writes'])
})

test('another worker writes the shared compile cache after teardownTimeout', async () => {
  // worker 1 takes over when worker 0 times out, and is still writing when worker 3 stops
  const { pool, stops } = createRecordingPool({
    'run 1': 600,
    'stop 0': 'stop 1',
    'run 2': 'stopped 0',
    'stop 1': 'stop 3',
  })
  const { stderr } = await runInlineTests(fourTestFiles, {
    env: sharedCompileCache,
    maxWorkers: 1,
    pool,
    teardownTimeout: 500,
  })

  expect(stderr.match(/Timeout terminating \S+ worker/g)).toEqual([
    'Timeout terminating recording worker',
  ])
  expect(stops).toEqual(['writes', 'writes', 'skips', 'skips'])
})

// Node writes the compile cache on a natural exit
test('fork that skips the compile cache does not exit on its own', async () => {
  const exitCodes: (number | null)[] = []

  class CustomWorker extends ForksPoolWorker {
    override name = 'custom-forks'

    override send(message: WorkerRequest) {
      super.send(message.type === 'stop' ? { ...message, skipCompileCache: true } : message)
    }

    override async stop() {
      await sleep(300)
      exitCodes.push(this['_fork']!.exitCode)
      await super.stop()
    }
  }

  const { stderr } = await runInlineTests(
    { 'a.test.js': `import { test } from 'vitest'; test('passes', () => {})` },
    {
      pool: {
        name: 'custom-forks',
        createPoolWorker: (options) => new CustomWorker(options),
      },
    },
  )

  expect(stderr).toBe('')
  expect(exitCodes).toEqual([null])
})

async function getConfig<T = SerializedConfig>(
  options: Partial<TestUserConfig>,
  cliOptions: Partial<TestUserConfig> = {},
): Promise<T> {
  let config: T | undefined

  await runVitest({
    root: './fixtures/pool',
    include: ['print-config.test.ts'],
    $cliOptions: cliOptions,
    onConsoleLog(log) {
      config = JSON.parse(log)
    },
    ...options,
  })

  assert(config)
  return config
}

function normalizeFilename(filename: string) {
  return normalize(filename).replace(normalize(process.cwd()), '<process-cwd>')
}
