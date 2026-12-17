import type { NodeInstancesOptions } from '@vitest/pool-node-instances'
import type { PoolOptions, Vitest } from 'vitest/node'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { nodeInstances } from '@vitest/pool-node-instances'
import { expect, test } from 'vitest'
import { createVitest } from 'vitest/node'
import { runInlineTests, useFS } from '#test-utils'
import { NodeInstancesPoolWorker } from '../../../packages/pool-node-instances/src/pool.ts'
import { detect } from '../../../packages/pool-node-instances/src/support.ts'
import { vitestBin } from './helpers.ts'

interface SharedPoolState {
  allHosts: Set<{ child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean } }>
  registries: WeakMap<object, { hosts: Set<unknown>; waiters: unknown[] }>
}

const suiteRoot = join(import.meta.dirname, '..')
const createSuiteFS = (structure: Record<string, string>) =>
  useFS(join(suiteRoot, `vitest-test-${randomUUID()}`), structure, false)

function getShared(): SharedPoolState | undefined {
  return (globalThis as Record<symbol, SharedPoolState | undefined>)[
    Symbol.for('@vitest/pool-node-instances')
  ]
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    throw error
  }
}

async function closeAndAssertNoHosts(vitest: Vitest, knownPids: number[] = []): Promise<void> {
  const pids = [
    ...knownPids,
    ...[...(getShared()?.allHosts ?? [])]
      .map((host) => host.child.pid)
      .filter((pid): pid is number => typeof pid === 'number'),
  ]
  expect(pids.length).toBeGreaterThan(0)
  const closed = await Promise.race([vitest.close().then(() => true), delay(10_000, false)])
  expect(closed).toBe(true)
  expect(pids.filter((pid) => isPidAlive(pid))).toEqual([])
}

test('reuses a process and isolates each file in a new Node.js environment', async () => {
  const isolated = `
    import { expect, test } from 'vitest'
    test('isolated', ({ task }) => {
      expect(process.env.VITEST_INSTANCE_MARKER).toBeUndefined()
      expect(globalThis.instanceMarker).toBeUndefined()
      process.env.VITEST_INSTANCE_MARKER = 'set'
      globalThis.instanceMarker = true
      task.meta.pid = process.pid
    })
  `
  const { stderr, results, ctx } = await runInlineTests(
    {
      'first.test.js': isolated,
      'second.test.js': isolated,
    },
    {
      config: false,
      pool: nodeInstances({ fallback: 'error' }),
      isolate: true,
      maxWorkers: 1,
    },
  )
  await ctx?.close()
  expect(stderr).toBe('')
  expect(results.map((file) => file.state())).toEqual(['passed', 'passed'])
  const pids = results.flatMap((file) =>
    [...file.children.allTests()].map((tc) => {
      const meta = tc.meta()
      return 'pid' in meta ? meta.pid : undefined
    }),
  )
  expect(pids).toEqual([expect.any(Number), expect.any(Number)])
  expect(pids[0]).toBe(pids[1])
})

test.each([
  ['host', 'The child process did not start in time'],
  ['environment', 'The child process did not create the environment in time'],
  ['teardown', ''],
])('releases the worker slot after a blocked %s', async (phase, message) => {
  const support = detect()
  if ('reason' in support) {
    throw new Error(support.reason)
  }
  const fs = createSuiteFS({
    'block.cjs': `
      const host = Boolean(process.env.VITEST_POOL_NODE_INSTANCES_HOST)
      function block() {
        if (host) process.stderr.write('STARTUP-STDERR\\n')
        require('node:fs').writeFileSync(process.env.PID_FILE, String(process.pid))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      }
      if (process.env.BLOCK_PHASE === 'teardown') {
        if (!host) setImmediate(block)
      } else if (host === (process.env.BLOCK_PHASE === 'host')) {
        block()
      }
    `,
  })
  const errorStream = new PassThrough()
  let capturedStderr = ''
  errorStream.on('data', (chunk: Buffer) => {
    capturedStderr += chunk.toString('utf8')
  })
  const ctx = await createVitest(
    'test',
    { config: false, watch: false, maxWorkers: 1 },
    {},
    { stderr: errorStream as unknown as NodeJS.WriteStream },
  )
  const pidFile = join(fs.root, 'pid')
  const options: PoolOptions = {
    project: ctx.getRootProject(),
    distPath: ctx.distPath,
    method: 'run',
    environment: { name: 'node', options: null },
    env: { ...process.env, BLOCK_PHASE: phase, PID_FILE: pidFile },
    execArgv: ['--require', join(fs.root, 'block.cjs')],
  }
  const context = {
    addon: support.addon,
    hostScript: join(import.meta.dirname, '../../../packages/pool-node-instances/dist/host.cjs'),
    startTimeout: 2500,
    stopTimeout: 250,
    snapshot: false,
    resolveCache: true,
    inspector: false,
    memoryLimit: undefined,
  }
  try {
    const worker = new NodeInstancesPoolWorker(options, context)
    if (phase === 'teardown') {
      await worker.start()
      await expect.poll(() => existsSync(pidFile)).toBe(true)
      worker.send({ __vitest_worker_request__: true, type: 'stop' })
    } else {
      await expect(worker.start()).rejects.toThrow(message)
    }
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await expect.poll(() => isPidAlive(pid), { timeout: 4000 }).toBe(false)
    expect(getShared()?.registries.get(ctx)?.hosts.size ?? 0).toBe(0)
    if (phase === 'host') {
      expect(capturedStderr).toContain('STARTUP-STDERR')
    }
    const next = new NodeInstancesPoolWorker({ ...options, execArgv: [] }, context)
    await next.start()
    await next.stop()
  } finally {
    await ctx.close()
  }
})

test('terminates a synchronously blocked host when the parent Vitest process dies via SIGKILL', async () => {
  const fs = createSuiteFS({
    'vitest.config.mjs': `
      import { nodeInstances } from '@vitest/pool-node-instances'
      export default { test: { pool: nodeInstances({ fallback: 'error' }), maxWorkers: 1 } }
    `,
    'hang.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { test } from 'vitest'
      test('blocks event loop synchronously', () => {
        writeFileSync(new URL('./host-pid', import.meta.url), String(process.pid))
        for (;;) {
          // Synchronous infinite loop; host cannot process IPC disconnect.
        }
      })
    `,
  })
  const hostPidFile = join(fs.root, 'host-pid')
  const parent = spawn(
    process.execPath,
    [vitestBin, 'run', '--configLoader', 'runner', '--reporter=default'],
    {
      cwd: fs.root,
      stdio: 'ignore',
    },
  )
  let hostPid: number | undefined
  try {
    await expect.poll(() => existsSync(hostPidFile), { timeout: 20_000 }).toBe(true)
    hostPid = Number(readFileSync(hostPidFile, 'utf8').trim())
    expect(isPidAlive(hostPid)).toBe(true)

    parent.kill('SIGKILL')
    await once(parent, 'exit')
    await expect.poll(() => isPidAlive(hostPid!), { timeout: 10_000 }).toBe(false)
  } finally {
    if (parent.exitCode === null) {
      parent.kill('SIGKILL')
    }
    if (hostPid !== undefined && isPidAlive(hostPid)) {
      try {
        process.kill(hostPid, 'SIGKILL')
      } catch {
        // Already exited.
      }
    }
  }
})

test('close() terminates all child processes across active, waiting, SIGTERM-ignoring, and cpu-prof runs', async () => {
  const slowFree = `
    import { pbkdf2 } from 'node:crypto'
    import { existsSync, writeFileSync } from 'node:fs'
    import { test } from 'vitest'
    test('slow free', () => {
      const marker = process.env.NODE_INSTANCES_CLOSE_MARKER
      if (existsSync(marker)) return
      writeFileSync(marker, '')
      pbkdf2('a', 'b', 2_000_000, 64, 'sha512', () => {})
    })
  `
  const fs = createSuiteFS({
    'fast.test.ts': `
      import { appendFileSync } from 'node:fs'
      import { test } from 'vitest'
      if (process.env.PID_LOG) appendFileSync(process.env.PID_LOG, process.pid + '\\n')
      test('fast', () => {})
    `,
    'slow.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { test } from 'vitest'
      test('slow', async () => {
        writeFileSync(process.env.NODE_INSTANCES_CLOSE_MARKER, '')
        await new Promise((r) => setTimeout(r, 2000))
      })
    `,
    'slow-free-1.test.ts': slowFree,
    'slow-free-2.test.ts': slowFree,
    'ignore-sigterm.cjs': `process.on('SIGTERM', () => {})\n`,
  })

  const create = (
    include: string,
    poolOpts: NodeInstancesOptions = {},
    extra: Record<string, unknown> = {},
  ) =>
    createVitest('test', {
      root: fs.root,
      config: false,
      watch: false,
      reporters: [],
      include: [include],
      pool: nodeInstances({ fallback: 'error', ...poolOpts }),
      ...extra,
    })

  // 1. Two normal consecutive runs
  for (let run = 1; run <= 2; run++) {
    const vitest = await create('fast.test.ts')
    await vitest.start()
    await closeAndAssertNoHosts(vitest)
  }

  // 2. While a test file is actively running
  {
    const marker = join(fs.root, 'slow-started')
    const vitest = await create(
      'slow.test.ts',
      {},
      { env: { NODE_INSTANCES_CLOSE_MARKER: marker } },
    )
    const running = vitest.start().catch(() => {})
    await expect.poll(() => existsSync(marker), { timeout: 10_000 }).toBe(true)
    await closeAndAssertNoHosts(vitest)
    await running
  }

  // 3. While a second file waits in registry.waiters during slow free()
  {
    const marker = join(fs.root, 'slow-free-started')
    const prevExitCode = process.exitCode
    const vitest = await create(
      'slow-free-*.test.ts',
      {},
      { maxWorkers: 1, env: { NODE_INSTANCES_CLOSE_MARKER: marker } },
    )
    const running = vitest.start().catch(() => {})
    await expect
      .poll(() => (getShared()?.registries.get(vitest)?.waiters.length ?? 0) > 0, {
        timeout: 10_000,
      })
      .toBe(true)
    await closeAndAssertNoHosts(vitest)
    expect(getShared()?.allHosts.size ?? 0).toBe(0)
    await running
    const passed = vitest.state.getFiles().filter((file) => file.result?.state === 'pass').length
    expect(passed).toBe(2)
    expect(process.exitCode).toBe(prevExitCode)
  }

  // 4. Child ignores SIGTERM via NODE_OPTIONS (both normal and memoryLimit-recycled)
  const preload = join(fs.root, 'ignore-sigterm.cjs').replaceAll('\\', '/')
  const savedNodeOptions = process.env.NODE_OPTIONS
  try {
    for (const memoryLimit of [undefined, 1]) {
      const pidLog = join(fs.root, `pids-${String(memoryLimit)}`)
      process.env.NODE_OPTIONS = `${savedNodeOptions ?? ''} --require="${preload}"`
      const vitest = await create('fast.test.ts', { memoryLimit }, { env: { PID_LOG: pidLog } })
      await vitest.start()
      const ranPids = readFileSync(pidLog, 'utf8').split('\n').filter(Boolean).map(Number)
      await closeAndAssertNoHosts(vitest, ranPids)
    }

    // 5. PoolRunner.stop() throws before calling worker.stop() (e.g. STOP_TIMEOUT)
    {
      const base = nodeInstances({ fallback: 'error' })
      const pool = {
        ...base,
        createPoolWorker(options: PoolOptions) {
          const worker = base.createPoolWorker(options)
          const origSend = worker.send.bind(worker)
          worker.send = (message) => {
            if (message?.__vitest_worker_request__ && message.type === 'stop') {
              throw new Error('teardown timed out')
            }
            origSend(message)
          }
          return worker
        },
      }
      process.env.NODE_OPTIONS = `${savedNodeOptions ?? ''} --require="${preload}"`
      const vitest = await createVitest('test', {
        root: fs.root,
        config: false,
        watch: false,
        reporters: [],
        include: ['fast.test.ts'],
        pool,
      })
      vitest.logger.error = () => {}
      await vitest.start()
      await closeAndAssertNoHosts(vitest)
    }

    // 6. --cpu-prof in NODE_OPTIONS writes profile on SIGTERM
    if (process.platform !== 'win32') {
      const profDir = join(fs.root, 'prof').replaceAll('\\', '/')
      process.env.NODE_OPTIONS = `${savedNodeOptions ?? ''} --cpu-prof --cpu-prof-dir="${profDir}"`
      const vitest = await create('fast.test.ts')
      await vitest.start()
      await closeAndAssertNoHosts(vitest)
      expect(readdirSync(profDir).length).toBeGreaterThan(0)
    }
  } finally {
    if (savedNodeOptions === undefined) {
      delete process.env.NODE_OPTIONS
    } else {
      process.env.NODE_OPTIONS = savedNodeOptions
    }
  }
})
