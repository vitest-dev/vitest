import type { SerializedConfig } from 'vitest'
import type { PoolOptions, PoolWorker, TestUserConfig, WorkerResponse } from 'vitest/node'
import EventEmitter from 'node:events'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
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

function createRecordingPool(
  delays: Record<string, string | number>,
  options?: { failStartIndices?: Set<number> },
) {
  const modes: (string | undefined)[] = []
  const steps: Record<string, PromiseWithResolvers<void>> = {}
  let started = 0

  async function waitFor(step: string) {
    const entry = (steps[step] ??= Promise.withResolvers())
    await entry.promise
    // let the stop().finally() callback release the active writer slot
    await setImmediate()
    await setImmediate()
  }

  async function reach(step: string) {
    const entry = (steps[step] ??= Promise.withResolvers())
    entry.resolve()
    const delay = delays[step]
    if (delay) {
      await (typeof delay === 'string' ? waitFor(delay) : sleep(delay))
    }
  }

  function createPoolWorker(poolOptions: PoolOptions): PoolWorker {
    const index = started++
    modes.push(poolOptions.env.VITEST_INTERNAL_COMPILE_CACHE)
    const emitter = new EventEmitter()
    const respond = (type: WorkerResponse['type']) => {
      emitter.emit('message', { type, __vitest_worker_response__: true })
    }
    return {
      name: 'recording',
      async start() {
        await reach(`start ${index}`)
        if (options?.failStartIndices?.has(index)) {
          throw new Error(`Intentional start failure ${index}`)
        }
      },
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
          respond('stopped')
        }
      },
      on: (event, callback) => emitter.on(event, callback),
      off: (event, callback) => emitter.off(event, callback),
      deserialize: (data) => data,
    }
  }

  return { pool: { name: 'recording', createPoolWorker }, modes }
}

const fourTestFiles = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`${i}.test.js`, '']))
const sharedCompileCache = { VITEST_INTERNAL_COMPILE_CACHE: '1', NODE_COMPILE_CACHE: '' }

const firstWriterDelays = { 'stop 0': 'run 2', 'run 2': 'stopped 0' }

function poolErrors(stderr: string) {
  return stderr
    .split('\n')
    .filter((line) => line.includes('[vitest-pool]'))
    .map((line) => line.replace(/ for test files .+$/, ' for test files <file>.'))
}

test.for([
  ['shared', sharedCompileCache, ['write', 'read', 'read', 'write']],
  ['user', { NODE_COMPILE_CACHE: 'user-cache' }, [undefined, undefined, undefined, undefined]],
] as const)(
  'skips overlapping writes only for the shared compile cache (%s)',
  async ([, env, expected]) => {
    const { pool, modes } = createRecordingPool(firstWriterDelays)
    const { stderr } = await runInlineTests(fourTestFiles, {
      env,
      maxWorkers: 1,
      pool,
    })

    expect(poolErrors(stderr)).toEqual([])
    expect(modes).toEqual(expected)
  },
)

test('fails over to the next worker when the initial cache writer fails to start', async () => {
  const { pool, modes } = createRecordingPool(
    { 'run 1': 'start 2', 'stop 2': 'start 3' },
    { failStartIndices: new Set([0]) },
  )
  const { stderr } = await runInlineTests(fourTestFiles, {
    env: sharedCompileCache,
    maxWorkers: 2,
    pool,
  })

  const errors = stderr
    .split('\n')
    .filter((line) => /^(Error|Caused by):/.test(line))
    .map((line) => line.replace(/ for test files .+$/, ' for test files <file>.'))

  expect(errors).toMatchInlineSnapshot(`
    [
      "Error: [vitest-pool]: Failed to start recording worker for test files <file>.",
      "Caused by: Error: Intentional start failure 0",
    ]
  `)
  expect(modes).toEqual(['write', 'read', 'write', 'read'])
})

test('type checking does not claim the shared compile cache writer slot', async () => {
  vi.stubEnv('VITEST_DISABLE_EXPERIMENTAL_LOG', '1')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { pool, modes } = createRecordingPool(firstWriterDelays)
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
    {
      env: sharedCompileCache,
      maxWorkers: 1,
      pool,
      typecheck: { enabled: true },
    },
  )

  expect(stderr).toBe('')
  expect(modes).toEqual(['write', 'read', 'read', 'write'])
})

test('another worker writes the shared compile cache after teardownTimeout', async () => {
  const { pool, modes } = createRecordingPool({
    'run 1': 600,
    'stop 0': 'stop 2',
    'stop 2': 'stop 3',
  })
  const { stderr } = await runInlineTests(fourTestFiles, {
    env: sharedCompileCache,
    maxWorkers: 1,
    pool,
    teardownTimeout: 500,
  })

  expect(poolErrors(stderr)).toMatchInlineSnapshot(`
    [
      "[vitest-pool]: Timeout terminating recording worker for test files <file>.",
    ]
  `)
  expect(modes).toEqual(['write', 'read', 'write', 'read'])
})

test.for([false, true])(
  'reader fork waits for SIGTERM instead of exiting naturally (stubbed process: %s)',
  async (stubProcess) => {
    const events: string[] = []

    class CustomWorker extends ForksPoolWorker {
      override name = 'custom-forks'

      constructor(options: PoolOptions) {
        super({
          ...options,
          env: { ...options.env, VITEST_INTERNAL_COMPILE_CACHE: 'read' },
        })
      }

      override async start() {
        await super.start()
        this.on('exit', () => events.push('exit'))
      }

      override async stop() {
        await sleep(300)
        events.push('stop')
        await super.stop()
      }
    }

    const testCode = stubProcess
      ? `import { test, vi } from 'vitest'; test('stubs process', () => { vi.stubGlobal('process', { env: {} }) })`
      : `import { test } from 'vitest'; test('passes', () => {})`

    const { stderr } = await runInlineTests(
      { 'a.test.js': testCode },
      {
        pool: {
          name: 'custom-forks',
          createPoolWorker: (options) => new CustomWorker(options),
        },
      },
    )

    expect(stderr).toBe('')
    expect(events).toEqual(['stop', 'exit'])
  },
)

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
