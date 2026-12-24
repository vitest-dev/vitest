import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'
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

test('isolates per-project env/execArgv, respects project maxWorkers, and shares registry across pool module copies', async () => {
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
      const pool = process.env.POOL === 'node-instances' ? nodeInstances() : 'forks'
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
})

test('runs GC after large heap growth, prevents FinalizationRegistry crashes on freed Environments, and handles V8 flag-locking and debug flags', async () => {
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
      const cases = {
        freeze: { execArgv: ['--freeze-flags-after-init'] },
        abort: { execArgv: ['--abort-on-contradictory-flags'] },
        exit: { execArgv: ['--exit-on-contradictory-flags'] },
        'expose-gc-as': { execArgv: ['--expose-gc-as=collect'], env: { EXPOSED_AS: 'collect' } },
        'inspect-env': { env: { NODE_OPTIONS: '--inspect=127.0.0.1:0', CHECK_DEBUGGER: '1' } },
      }
      export default {
        test: {
          pool: ${poolConfigExpr()},
          projects: Object.entries(cases).map(([name, cfg]) => ({
            extends: true,
            test: { name, ...cfg },
          })),
        },
      }
    `,
    'flags.test.ts': `
      import inspector from 'node:inspector'
      import { expect, test } from 'vitest'
      test('flags behave identically to forks', async () => {
        expect(typeof globalThis.gc).toBe('undefined')
        expect(process.execArgv).not.toContain('--no-compilation-cache')
        if (process.env.EXPOSED_AS) {
          expect(typeof globalThis[process.env.EXPOSED_AS]).toBe('function')
        }
        if (process.env.CHECK_DEBUGGER) {
          expect(inspector.url()).toMatch(/^ws:\\/\\/127\\.0\\.0\\.1:\\d+\\//)
        }
      })
    `,
  })
})

test('supports --inspect debugger fallback, V8/Istanbul coverage, coverage GC, and autoAttachSubprocess', async () => {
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

test('supports --pool=node-instances via CLI and rejects incompatible flags without falling back', async () => {
  await comparePools(
    {
      'a.test.ts': `${RECORD_PID}import { expect, test } from 'vitest'\ntest('a', () => { expect(1).toBe(1) })\n`,
      'b.test.ts': `${RECORD_PID}import { expect, test } from 'vitest'\ntest('b', () => { expect(2).toBe(2) })\n`,
    },
    {
      cli: true,
      cliArgs: ['--maxWorkers=1'],
      expectedHosts: 1,
    },
  )

  for (const { label, flag, config } of [
    {
      label: '--no-node-snapshot',
      flag: '--no-node-snapshot',
      config: { execArgv: ['--no-node-snapshot'] },
    },
    {
      label: '--process-timeout=30s',
      flag: '--process-timeout=30s',
      config: { execArgv: ['--process-timeout=30s'] },
    },
    {
      label: '--compilation-cache with V8 coverage',
      flag: '--compilation-cache',
      config: {
        execArgv: ['--compilation-cache'],
        coverage: { enabled: true, provider: 'v8' as const, reporter: ['json'] },
      },
    },
  ]) {
    const { stderr, exitCode, ctx } = await runInlineTests(
      {
        'a.test.ts': `import { expect, test } from 'vitest'\ntest(${JSON.stringify(label)}, () => { expect(1).toBe(1) })\n`,
      },
      {
        config: false,
        pool: 'node-instances',
        maxWorkers: 1,
        env: { VSCODE_INSPECTOR_OPTIONS: '' },
        ...config,
      },
    )
    await ctx?.close()
    expect(exitCode, label).toBe(1)
    expect(stderr, label).toContain(`"${flag}" is not supported by the node-instances pool`)
  }

  // Multi-project with maxWorkers: 1 and multiple queued files behind a valid
  // project must neither deadlock Pool.schedule() nor print duplicate errors.
  const multiRes = await runInlineTests(
    {
      'vitest.config.mjs': `
        export default {
          test: {
            maxWorkers: 1,
            projects: [
              { test: { name: 'a', pool: 'forks', include: ['a.test.ts'] } },
              {
                test: {
                  name: 'b',
                  pool: 'node-instances',
                  env: { VSCODE_INSPECTOR_OPTIONS: '' },
                  execArgv: ['--no-node-snapshot'],
                  include: ['b-*.test.ts'],
                },
              },
            ],
          },
        }
      `,
      'a.test.ts': `import { expect, test } from 'vitest'\ntest('a', () => { expect(1).toBe(1) })\n`,
      'b-1.test.ts': `import { expect, test } from 'vitest'\ntest('b1', () => { expect(1).toBe(1) })\n`,
      'b-2.test.ts': `import { expect, test } from 'vitest'\ntest('b2', () => { expect(1).toBe(1) })\n`,
    },
    {},
  )
  await multiRes.ctx?.close()
  expect(multiRes.exitCode).toBe(1)
  const matches = multiRes.stderr.match(
    /"--no-node-snapshot" is not supported by the node-instances pool/g,
  )
  expect(matches).toHaveLength(1)

  // Debugging sessions still delegate to forks even when an unsupported flag is set.
  const debugRes = await runInlineTests(
    {
      'debug.test.ts': `
        import inspector from 'node:inspector'
        import { expect, test } from 'vitest'
        test('debug delegates to forks before unsupported flag check', () => {
          expect(inspector.url()).toMatch(/^ws:\\/\\/127\\.0\\.0\\.1:\\d+\\//)
        })
      `,
    },
    {
      config: false,
      pool: 'node-instances',
      maxWorkers: 1,
      execArgv: ['--no-node-snapshot', '--inspect=127.0.0.1:0'],
    },
  )
  await debugRes.ctx?.close()
  expect(debugRes.exitCode).toBe(0)
})
