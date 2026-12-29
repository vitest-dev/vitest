import type { SerializedConfig } from 'vitest'
import type { PoolOptions, PoolWorker, TestUserConfig, WorkerRequest } from 'vitest/node'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import { join, normalize } from 'pathe'
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest'
import { ForksPoolWorker, ThreadsPoolWorker } from 'vitest/node'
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
  options?: {
    kind?: 'forks' | 'threads'
    failStartIndices?: Set<number>
  },
) {
  const modes: (string | undefined)[] = []
  const steps: Record<string, PromiseWithResolvers<void>> = {}
  let started = 0

  async function waitFor(step: string) {
    const entry = (steps[step] ??= Promise.withResolvers())
    await entry.promise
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
    const worker =
      options?.kind === 'forks'
        ? new (class extends ForksPoolWorker {
            override name = 'recording'
            getEnv = () => this.env
          })(poolOptions)
        : new (class extends ThreadsPoolWorker {
            override name = 'recording'
            getEnv = () => this.env
          })(poolOptions)

    return {
      name: 'recording',
      on: (event, callback) => worker.on(event, callback),
      off: (event, callback) => worker.off(event, callback),
      deserialize: (data) => worker.deserialize(data),
      async start() {
        await worker.start()
        modes.push(worker.getEnv().VITEST_INTERNAL_COMPILE_CACHE)
        await reach(`start ${index}`)
        if (options?.failStartIndices?.has(index)) {
          throw new Error(`Intentional start failure ${index}`)
        }
      },
      send(message: WorkerRequest) {
        if (message.type === 'run' || message.type === 'stop') {
          void reach(`${message.type} ${index}`).then(() => worker.send(message))
          return
        }
        worker.send(message)
      },
      async stop() {
        await worker.stop()
        void reach(`stopped ${index}`)
      },
    }
  }

  return { pool: { name: 'recording', createPoolWorker }, modes }
}

const fourTestFiles = Object.fromEntries(
  Array.from({ length: 4 }, (_, i) => [
    `${i}.test.js`,
    `import { test } from 'vitest'; test('passes', () => {})`,
  ]),
)
const sharedCompileCache = { VITEST_INTERNAL_COMPILE_CACHE: '1', NODE_COMPILE_CACHE: '' }

const firstWriterDelays = { 'stop 0': 'run 2', 'run 2': 'stopped 0' }

test.for([
  ['forks (shared)', 'forks', true, ['write', 'read', 'read', 'write']],
  ['threads (shared)', 'threads', true, ['write', 'read', 'read', 'write']],
  ['user cache', 'threads', false, [undefined, undefined, undefined, undefined]],
] as const)(
  'skips overlapping writes only for the shared compile cache (%s)',
  async ([, kind, shared, expected]) => {
    let env: Record<string, string> = sharedCompileCache
    if (!shared) {
      const userCacheDir = mkdtempSync(join(tmpdir(), 'vitest-user-cc-'))
      onTestFinished(() => {
        rmSync(userCacheDir, { recursive: true, force: true })
      })
      env = { NODE_COMPILE_CACHE: userCacheDir }
    }
    const { pool, modes } = createRecordingPool(firstWriterDelays, { kind })
    const { stderr } = await runInlineTests(fourTestFiles, {
      env,
      maxWorkers: 1,
      pool,
    })

    expect(stderr).toBe('')
    expect(modes).toEqual(expected)
  },
)

test('fails over to the next worker after a failed cache writer exits', async () => {
  const { pool, modes } = createRecordingPool(
    { 'run 1': 'stopped 0', 'run 2': 'stopped 0' },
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
  expect(modes).toEqual(['write', 'read', 'read', 'write'])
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
