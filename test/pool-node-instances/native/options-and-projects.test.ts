import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { comparePools, ORDERED_SEQUENCER, poolConfigExpr, RECORD_PID } from './helpers.ts'

async function getFreePort(): Promise<number> {
  const server = createServer()
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get free port')
  }
  const { port } = addr
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

test('supports execArgv (--require, --import URL, --expose-gc, --conditions) and quoted NODE_OPTIONS with spaces', async () => {
  const checkTest = (n: number) => `
    import { expect, test } from 'vitest'
    test('execArgv ${n}', () => {
      expect({
        required: globalThis.__required,
        imported: globalThis.__imported,
        gc: typeof globalThis.gc,
        flags: process.execArgv.filter((a) => a === '--expose-gc' || a.startsWith('--conditions=')),
      }).toEqual({
        flags: ['--expose-gc', '--conditions=custom'],
        gc: 'function',
        imported: 1,
        required: 1,
      })
    })
  `
  await comparePools({
    'vitest.config.mjs': `
      import { fileURLToPath } from 'node:url'
      import { nodeInstances } from '@vitest/pool-node-instances'
      export default {
        test: {
          pool: ${poolConfigExpr()},
          execArgv: [
            '--require', fileURLToPath(new URL('./setup.cjs', import.meta.url)),
            '--import', new URL('./setup.mjs', import.meta.url).href,
            '--expose-gc',
            '--conditions=custom',
          ],
        },
      }
    `,
    'setup.cjs': `globalThis.__required = (globalThis.__required ?? 0) + 1\n`,
    'setup.mjs': `globalThis.__imported = (globalThis.__imported ?? 0) + 1\n`,
    'check-1.test.ts': checkTest(1),
    'check-2.test.ts': checkTest(2),
  })

  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        export default { test: { pool: ${poolConfigExpr()} } }
      `,
      'setup file.mjs': `globalThis.__imported = (globalThis.__imported ?? 0) + 1\n`,
      'imported.test.ts': `
        import { expect, test } from 'vitest'
        test('NODE_OPTIONS --import with double quotes and spaces', () => {
          expect(globalThis.__imported).toBe(1)
        })
      `,
    },
    {
      cli: true,
      cliEnv: { NODE_OPTIONS: '--import="./setup file.mjs"' },
    },
  )
})

test('isolates per-project env/execArgv, respects project maxWorkers, shares registry across pool module copies, and separates snapshot options', async () => {
  await comparePools({
    'vitest.config.mjs': `
      import { nodeInstances } from '@vitest/pool-node-instances'
      export default {
        test: {
          pool: ${poolConfigExpr()},
          projects: [
            { extends: true, test: { name: 'a', env: { WHICH: 'a' }, include: ['a.test.ts'] } },
            { extends: true, test: { name: 'b', env: { WHICH: 'b' }, execArgv: ['--expose-gc'], include: ['b.test.ts'] } },
          ],
        },
      }
    `,
    'a.test.ts': `
      import { expect, test } from 'vitest'
      test.each([1, 2, 3, 4])('project a %i', () => {
        expect([process.env.WHICH, typeof globalThis.gc]).toEqual(['a', 'undefined'])
      })
    `,
    'b.test.ts': `
      import { expect, test } from 'vitest'
      test.each([1, 2, 3, 4])('project b %i', () => {
        expect([process.env.WHICH, typeof globalThis.gc]).toEqual(['b', 'function'])
      })
    `,
  })

  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        export default {
          test: {
            pool: ${poolConfigExpr()},
            projects: Array.from({ length: 8 }, (_, i) => ({
              extends: true,
              test: { name: 'p' + i, env: { PROJECT: String(i) }, include: ['*.test.ts'] },
            })),
          },
        }
      `,
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [
          `f${i + 1}.test.ts`,
          `import { expect, test } from 'vitest'\ntest('file ${i + 1}', () => { expect(process.env.PROJECT).toBeDefined() })\n`,
        ]),
      ),
    },
    { config: { maxWorkers: 2 } },
  )

  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        export default {
          test: {
            pool: ${poolConfigExpr()},
            maxWorkers: 4,
            projects: [{ extends: true, test: { name: 'host-limit', maxWorkers: 2 } }],
          },
        }
      `,
      ...Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `f${String(i + 1).padStart(2, '0')}.test.ts`,
          `${RECORD_PID}import { test } from 'vitest'\ntest('file ${i + 1}', () => {})\n`,
        ]),
      ),
    },
    {
      config: { $cliOptions: { maxWorkers: undefined } },
      expectedHosts: 2,
    },
  )

  const distIndexPath = join(
    import.meta.dirname,
    '../../../packages/pool-node-instances/dist/index.js',
  ).replaceAll('\\', '/')
  const separateConfigsStructure: Record<string, string> = {
    'vitest.config.mjs': `export default { test: { projects: ['p*/vitest.config.mjs'] } }\n`,
  }
  for (let p = 0; p < 6; p++) {
    separateConfigsStructure[`p${p}/vitest.config.mjs`] = `
      import { nodeInstances } from ${JSON.stringify(distIndexPath)}
      const pool = ${poolConfigExpr()}
      export default { test: { name: 'p${p}', pool, env: { PROJECT: '${p}' } } }
    `
    for (let f = 1; f <= 4; f++) {
      separateConfigsStructure[`p${p}/f${f}.test.ts`] = `
        import { expect, test } from 'vitest'
        test('p${p} file ${f}', () => { expect(process.env.PROJECT).toBe('${p}') })
      `
    }
  }
  await comparePools(separateConfigsStructure, { config: { maxWorkers: 2 } })

  const worker6MbTest = `
    ${RECORD_PID}
    import { once } from 'node:events'
    import { Worker } from 'node:worker_threads'
    import { expect, test } from 'vitest'
    test('starts worker thread with 6 MiB old-gen limit', async () => {
      const worker = new Worker(
        "const { parentPort } = require('node:worker_threads'); parentPort.postMessage('ok')",
        { eval: true, resourceLimits: { maxOldGenerationSizeMb: 6 } },
      )
      const [[msg], [code]] = await Promise.all([once(worker, 'message'), once(worker, 'exit')])
      expect(msg).toBe('ok')
      expect(code).toBe(0)
    })
  `
  const snapTest = `${RECORD_PID}import { expect, test } from 'vitest'\ntest('snapshot project', () => { expect(1 + 1).toBe(2) })\n`
  for (const reverse of [false, true]) {
    await comparePools(
      {
        'vitest.config.mjs': `
          import { BaseSequencer } from 'vitest/node'
          import { nodeInstances } from '@vitest/pool-node-instances'
          const sign = ${reverse ? -1 : 1}
          class Ordered extends BaseSequencer {
            async sort(files) {
              return [...files].sort((a, b) => (a.moduleId < b.moduleId ? -sign : sign))
            }
          }
          const projects = [
            { extends: true, test: { name: 'snapshot', pool: ${poolConfigExpr('{ snapshot: true }')}, include: ['1-snapshot-*.test.ts'] } },
            { extends: true, test: { name: 'no-snapshot', pool: ${poolConfigExpr('{ snapshot: false }')}, include: ['2-no-snapshot-*.test.ts'] } },
          ]
          if (${reverse}) projects.reverse()
          export default { test: { sequence: { sequencer: Ordered }, projects } }
        `,
        '1-snapshot-a.test.ts': snapTest,
        '1-snapshot-b.test.ts': snapTest,
        '2-no-snapshot-a.test.ts': worker6MbTest,
        '2-no-snapshot-b.test.ts': worker6MbTest,
      },
      {
        config: { maxWorkers: 1, env: { NODE_OPTIONS: '' } },
        expectedHosts: 2,
      },
    )
  }
})

test('runs GC after large heap growth, prevents FinalizationRegistry crashes on freed Environments, and handles V8 flag-locking and fallback flags', async () => {
  await comparePools(
    Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [
        `g${i + 1}.test.ts`,
        `
          import { getHeapStatistics } from 'node:v8'
          import { runInNewContext } from 'node:vm'
          import { expect, test } from 'vitest'
          test('file ${i + 1} starts with a small heap and hidden gc', () => {
            expect(getHeapStatistics().used_heap_size).toBeLessThan(64 * 1024 * 1024)
            let garbage = []
            for (let k = 0; k < 160; k++) garbage.push(Array.from({ length: 262_144 }, () => k))
            garbage = undefined
            expect({
              global: typeof globalThis.gc,
              bare: typeof gc,
              context: runInNewContext('typeof gc'),
            }).toEqual({ global: 'undefined', bare: 'undefined', context: 'undefined' })
          })
        `,
      ]),
    ),
    { config: { maxWorkers: 1 } },
  )

  await comparePools(
    {
      'registry.ts': `
        import { statSync } from 'node:fs'
        import { afterAll, beforeAll } from 'vitest'
        const registry = new FinalizationRegistry(() => { statSync('.') })
        beforeAll(async () => {
          globalThis.gc({ type: 'minor' })
          globalThis.gc({ type: 'minor' })
          await new Promise((r) => setTimeout(r, 10))
        })
        afterAll(() => {
          for (let i = 0; i < 1000; i++) registry.register({ i }, i)
        })
      `,
      ...Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [
          `0${i + 1}.test.ts`,
          `import { expect, test } from 'vitest'\nimport './registry.ts'\ntest('file ${i + 1}', () => { expect(typeof FinalizationRegistry).toBe('function') })\n`,
        ]),
      ),
    },
    { config: { maxWorkers: 1, execArgv: ['--expose-gc'] } },
  )

  await comparePools({
    'vitest.config.mjs': `
      import { nodeInstances } from '@vitest/pool-node-instances'
      const pool = (opts = {}) => ${poolConfigExpr('opts')}
      const cases = {
        freeze: { execArgv: ['--freeze-flags-after-init'] },
        'freeze-inspector': { pool: pool({ inspector: true }), execArgv: ['--freeze-flags-after-init'], env: { CHECK_INSPECTOR: '1' } },
        abort: { execArgv: ['--abort-on-contradictory-flags'] },
        'abort-inspector': { pool: pool({ inspector: true }), execArgv: ['--abort-on-contradictory-flags'], env: { CHECK_INSPECTOR: '1' } },
        'compilation-cache-inspector': { pool: pool({ inspector: true }), execArgv: ['--abort-on-contradictory-flags', '--compilation-cache'], env: { CHECK_INSPECTOR: '1' } },
        exit: { execArgv: ['--exit-on-contradictory-flags'] },
        'expose-gc-as': { execArgv: ['--expose-gc-as=collect'], env: { EXPOSED_AS: 'collect' } },
        'no-node-snapshot': { execArgv: ['--no-node-snapshot'] },
        'no-node-snapshot-env': { env: { NODE_OPTIONS: '--no-node-snapshot' } },
        'process-timeout': { execArgv: ['--process-timeout=30s'] },
        'inspect-env': { env: { NODE_OPTIONS: '--inspect=127.0.0.1:0', CHECK_DEBUGGER: '1' } },
      }
      export default {
        test: {
          pool: pool(),
          projects: Object.entries(cases).map(([name, cfg]) => ({
            extends: true,
            test: { name, ...cfg },
          })),
        },
      }
    `,
    'flags.test.ts': `
      import inspector from 'node:inspector'
      import { Session } from 'node:inspector/promises'
      import { expect, test } from 'vitest'
      test('flags behave identically to forks', async () => {
        expect(typeof globalThis.gc).toBe('undefined')
        expect(process.execArgv).not.toContain('--no-compilation-cache')
        if (process.env.EXPOSED_AS) {
          expect(typeof globalThis[process.env.EXPOSED_AS]).toBe('function')
        }
        if (process.env.CHECK_INSPECTOR) {
          const session = new Session()
          session.connect()
          try {
            const { result } = await session.post('Runtime.evaluate', { expression: '40 + 2' })
            expect(result.value).toBe(42)
          } finally {
            session.disconnect()
          }
        }
        if (process.env.CHECK_DEBUGGER) {
          expect(inspector.url()).toMatch(/^ws:\\/\\/127\\.0\\.0\\.1:\\d+\\//)
        }
      })
    `,
  })
})

test('supports --inspect debugger fallback, inspector option precise block coverage, V8/Istanbul coverage, coverage GC, and autoAttachSubprocess', async () => {
  const port = await getFreePort()
  const debugTest = `
    import inspector from 'node:inspector'
    import { expect, test } from 'vitest'
    test('debugger is listening', () => {
      expect(inspector.url()).toMatch(/^ws:\\/\\/127\\.0\\.0\\.1:${port}\\//)
    })
  `
  await comparePools(
    {
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        export default { test: { pool: ${poolConfigExpr()} } }
      `,
      'debugger-1.test.ts': debugTest,
      'debugger-2.test.ts': debugTest,
    },
    {
      cli: true,
      cliArgs: [`--inspect=127.0.0.1:${port}`, '--no-file-parallelism'],
    },
  )

  for (const freeze of [false, true]) {
    await comparePools(
      {
        'branch.ts': `export function parity(n: number) { return n % 2 ? 'odd' : 'even' }\n`,
        'session.ts': `
          import { Session } from 'node:inspector/promises'
          import { expect } from 'vitest'
          export async function checkBlockCoverage() {
            expect(process.execArgv).not.toContain('--no-compilation-cache')
            const session = new Session()
            session.connect()
            await session.post('Profiler.enable')
            await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true })
            const { parity } = await import('./branch.ts')
            for (let n = 0; n < 5; n++) parity(n)
            const { result } = await session.post('Profiler.takePreciseCoverage')
            session.disconnect()
            const script = result.find((s) => s.url.includes('branch.ts'))
            const fn = script?.functions.find((f) => f.functionName === 'parity')
            expect(fn?.ranges.map((r) => r.count)).toEqual([5, 2, 3])
          }
        `,
        'session-1.test.ts': `import { test } from 'vitest'\nimport { checkBlockCoverage } from './session.ts'\ntest('s1', checkBlockCoverage)\n`,
        'session-2.test.ts': `import { test } from 'vitest'\nimport { checkBlockCoverage } from './session.ts'\ntest('s2', checkBlockCoverage)\n`,
        'session-3.test.ts': `import { test } from 'vitest'\nimport { checkBlockCoverage } from './session.ts'\ntest('s3', checkBlockCoverage)\n`,
      },
      {
        poolOptions: { inspector: true },
        config: {
          maxWorkers: 1,
          execArgv: freeze ? ['--freeze-flags-after-init'] : [],
        },
      },
    )
  }

  const coverageStructure = {
    'src/math.ts': `
      export function sign(n: number): string {
        if (n > 0) return 'positive'
        if (n < 0) return 'negative'
        return 'zero'
      }
      export function unused(): number { return 42 }
    `,
    'src/other.ts': `export const double = (n: number) => n * 2\n`,
    'a.test.ts': `import { expect, test } from 'vitest'\nimport { sign } from './src/math'\ntest('pos', () => { expect(sign(1)).toBe('positive') })\n`,
    'b.test.ts': `import { expect, test } from 'vitest'\nimport { sign } from './src/math'\nimport { double } from './src/other'\ntest('neg', () => { expect(sign(-1)).toBe('negative'); expect(double(2)).toBe(4) })\n`,
    ...Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `c${i + 1}.test.ts`,
        `import { expect, test } from 'vitest'\nimport { sign } from './src/math'\ntest('call ${i + 1}', () => { for (let k = 0; k < ${i + 1}; k++) expect(sign(k)).toBeTypeOf('string') })\n`,
      ]),
    ),
  }
  for (const provider of ['v8', 'istanbul'] as const) {
    await comparePools(coverageStructure, {
      config: {
        maxWorkers: 1,
        coverage: {
          enabled: true,
          provider,
          include: ['src/**'],
          reporter: ['json'],
        },
      },
    })
  }

  await comparePools(
    {
      'src/val.ts': `export const val = 1\n`,
      ...Object.fromEntries(
        Array.from({ length: 4 }, (_, i) => [
          `g${i + 1}.test.ts`,
          `
            import { getHeapStatistics } from 'node:v8'
            import { expect, test } from 'vitest'
            import { val } from './src/val'
            test('file ${i + 1} starts with a small heap during V8 coverage', () => {
              expect(val).toBe(1)
              expect(getHeapStatistics().used_heap_size).toBeLessThan(64 * 1024 * 1024)
              const kept = []
              for (let k = 0; k < 16; k++) kept.push(Array.from({ length: 262_144 }, () => k))
              globalThis.kept = kept
            })
          `,
        ]),
      ),
    },
    {
      config: {
        maxWorkers: 1,
        coverage: { enabled: true, provider: 'v8', include: ['src/**'], reporter: ['json'] },
      },
    },
  )

  const { forks, nodeInstances: ni } = await comparePools(
    {
      'src/child.mjs': `if (process.argv[2] === 'first') console.log('first'); else console.log('second');\n`,
      '1-first.test.ts': `
        ${RECORD_PID}
        import { execFileSync } from 'node:child_process'
        import { fileURLToPath } from 'node:url'
        import { expect, test } from 'vitest'
        test('first child branch', () => {
          const child = fileURLToPath(new URL('./src/child.mjs', import.meta.url))
          expect(execFileSync(process.execPath, [child, 'first'], { encoding: 'utf8' })).toBe('first\\n')
        })
      `,
      '2-second.test.ts': `
        ${RECORD_PID}
        import { execFileSync } from 'node:child_process'
        import { fileURLToPath } from 'node:url'
        import { expect, test } from 'vitest'
        test('second child branch', () => {
          const child = fileURLToPath(new URL('./src/child.mjs', import.meta.url))
          expect(execFileSync(process.execPath, [child, 'second'], { encoding: 'utf8' })).toBe('second\\n')
        })
      `,
    },
    {
      config: {
        maxWorkers: 1,
        sequence: { sequencer: ORDERED_SEQUENCER },
        coverage: {
          enabled: true,
          provider: 'v8',
          autoAttachSubprocess: true,
          include: ['src/**'],
          reporter: ['json'],
        },
      },
      expectedHosts: 1,
    },
  )
  for (const res of [forks, ni]) {
    const branches = JSON.parse(res.coverage?.['child.mjs'] ?? '{}').b?.['0']
    expect(branches).toEqual([1, 1])
  }
})
