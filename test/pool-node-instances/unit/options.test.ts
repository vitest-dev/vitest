import type { PoolOptions } from 'vitest/node'
import { totalmem } from 'node:os'
import { describe, expect, test } from 'vitest'
import {
  availableMemory,
  overMemoryLimit,
  parseMemoryLimit,
} from '../../../packages/pool-node-instances/src/memory-limit.ts'
import {
  importFlags,
  needsForks,
  splitNodeOptions,
} from '../../../packages/pool-node-instances/src/node-options.ts'

describe('parseMemoryLimit', () => {
  const total = 8 * 2 ** 30

  test('returns bytes as they are', () => {
    expect(parseMemoryLimit(undefined)).toBe(undefined)
    expect(parseMemoryLimit(1)).toBe(1)
    expect(parseMemoryLimit(1024)).toBe(1024)
  })

  test('converts a percentage of the available memory to bytes', () => {
    expect(parseMemoryLimit('10%')).toBe(
      availableMemory(process.constrainedMemory?.(), totalmem()) / 10,
    )
    expect(parseMemoryLimit('10%', undefined, total)).toBe(total / 10)
    expect(parseMemoryLimit('10%', 0, total)).toBe(total / 10)
    expect(parseMemoryLimit('12.5%', undefined, total)).toBe(total / 8)
    expect(parseMemoryLimit('10%', 2 * 2 ** 30, total)).toBe((2 * 2 ** 30) / 10)
    expect(parseMemoryLimit('10%', 2 ** 64, total)).toBe(total / 10)
    expect(parseMemoryLimit('10%', 2 * 2 ** 30, 0)).toBe((2 * 2 ** 30) / 10)
    expect(parseMemoryLimit('10%', 0, 0)).toBe(undefined)
  })

  test.each([
    '10',
    '10 %',
    '1GB',
    '',
    '0%',
    '0.0%',
    '0.000000001%',
    '-10%',
    `${'9'.repeat(400)}%`,
    0.5,
    0,
    -0,
    -1,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])('rejects %s', (value) => {
    expect(() => parseMemoryLimit(value, undefined, total)).toThrow(
      'memoryLimit must be a number of bytes (at least 1) or a positive percentage',
    )
  })
})

describe('availableMemory', () => {
  const total = 8 * 2 ** 30

  test('uses the memory of the system if the process has no limit', () => {
    expect(availableMemory(undefined, total)).toBe(total)
    expect(availableMemory(0, total)).toBe(total)
  })

  test('uses the limit of the process if it is lower', () => {
    expect(availableMemory(2 * 2 ** 30, total)).toBe(2 * 2 ** 30)
  })

  test('ignores a limit above the memory of the system', () => {
    // process.constrainedMemory() on Linux, if the cgroup sets no limit.
    expect(availableMemory(2 ** 64, total)).toBe(total)
  })

  test('uses the limit of the process if the memory of the system is not known', () => {
    expect(availableMemory(2 * 2 ** 30, 0)).toBe(2 * 2 ** 30)
  })
})

describe('overMemoryLimit', () => {
  const heap = { used: 100, limit: 1000 }

  test('compares the RSS with the limit', () => {
    expect(overMemoryLimit({ rss: 500, heap }, 400)).toBe(true)
    expect(overMemoryLimit({ rss: 500, heap }, 500)).toBe(false)
    expect(overMemoryLimit({ heap }, 0)).toBe(false)
  })

  test('is true if more than half of the JavaScript heap is in use', () => {
    expect(overMemoryLimit({ rss: 0, heap: { used: 501, limit: 1000 } }, Infinity)).toBe(true)
    expect(overMemoryLimit({ rss: 0, heap: { used: 500, limit: 1000 } }, Infinity)).toBe(false)
    expect(overMemoryLimit({ rss: 0 }, Infinity)).toBe(false)
  })
})

describe('splitNodeOptions', () => {
  test('splits at spaces', () => {
    expect(splitNodeOptions('')).toEqual([])
    expect(splitNodeOptions('  --expose-gc   --conditions=dev ')).toEqual([
      '--expose-gc',
      '--conditions=dev',
    ])
  })

  test('keeps spaces and escaped characters in double quotes', () => {
    expect(splitNodeOptions('--require "./a b.cjs" "a\\"b" "c\\\\d"')).toEqual([
      '--require',
      './a b.cjs',
      'a"b',
      'c\\d',
    ])
  })

  test('removes double quotes inside an option, like Node.js', () => {
    expect(splitNodeOptions('--import="./preload.mjs" --require="./a b.cjs"')).toEqual([
      '--import=./preload.mjs',
      '--require=./a b.cjs',
    ])
    expect(splitNodeOptions('--conditions=a""b ""')).toEqual(['--conditions=ab'])
  })

  test('keeps backslashes outside double quotes', () => {
    expect(splitNodeOptions('--import=C:\\dir\\a.mjs')).toEqual(['--import=C:\\dir\\a.mjs'])
  })
})

describe('importFlags', () => {
  test('returns the --import values, NODE_OPTIONS first', () => {
    expect(
      importFlags('--import a.mjs --expose-gc', ['--import=b.mjs', '--import', 'c.mjs']),
    ).toEqual(['a.mjs', 'b.mjs', 'c.mjs'])
  })

  test('ignores --import without a value and other flags', () => {
    expect(importFlags('', ['--require', 'r.cjs', '--import'])).toEqual([])
  })

  test('skips space-separated values of flags that take an argument', () => {
    expect(importFlags('', ['--title', '--import', '-C', '--import=./x.mjs'])).toEqual([])
    expect(
      importFlags(
        '--title "--import" --disable-proto --import=bad1.mjs --conditions --import --import good1.mjs',
        [
          '-r',
          '--import',
          '--require',
          '--import=bad2.mjs',
          '--cpu-prof-dir',
          '--import',
          '--cpu-prof-name',
          '--import=bad3.mjs',
          '--cpu-prof-interval',
          '--import',
          '--heap-prof-dir',
          '--import',
          '--heap-prof-name',
          '--import=bad4.mjs',
          '--heap-prof-interval',
          '--import',
          '--diagnostic-dir',
          '--import',
          '--loader',
          '--import=bad5.mjs',
          '--experimental-loader',
          '--import',
          '-e',
          '--import',
          '--eval',
          '--import=bad6.mjs',
          '--import',
          'good2.mjs',
        ],
      ),
    ).toEqual(['good1.mjs', 'good2.mjs'])
  })

  test('does not skip the next flag after an = value or a flag without a value', () => {
    expect(
      importFlags(
        '--title=--import --expose-gc --experimental-specifier-resolution --import a.mjs',
        [
          '--disable-proto=delete',
          '--es-module-specifier-resolution',
          '--inspect',
          '-p',
          '--import',
          'b.mjs',
          '--print',
          '--import=c.mjs',
        ],
      ),
    ).toEqual(['a.mjs', 'b.mjs', 'c.mjs'])
  })

  test('does not let a trailing flag in NODE_OPTIONS consume the first execArgv item', () => {
    expect(importFlags('--require', ['--import', 'a.mjs'])).toEqual(['a.mjs'])
    expect(importFlags('--import', ['a.mjs'])).toEqual([])
  })

  test('stops at --', () => {
    expect(importFlags('', ['--import', 'a.mjs', '--', '--import', 'b.mjs'])).toEqual(['a.mjs'])
  })
})

describe('needsForks', () => {
  const poolOptions = ({
    execArgv = [],
    env = {},
    inspectorEnabled = false,
  }: {
    execArgv?: string[]
    env?: Partial<NodeJS.ProcessEnv>
    inspectorEnabled?: boolean
  } = {}): PoolOptions =>
    ({
      execArgv,
      env,
      project: { config: { inspector: { enabled: inspectorEnabled } } },
    }) as never

  test('is false for ordinary flags', () => {
    expect(needsForks(poolOptions())).toBe(false)
    expect(
      needsForks(
        poolOptions({
          execArgv: ['--expose-gc', '--inspect-port=9229', '--report-on-process-timeout'],
          env: {
            NODE_OPTIONS: '--conditions=dev --no-worker-snapshot',
            VSCODE_INSPECTOR_OPTIONS: '',
          },
        }),
      ),
    ).toBe(false)
  })

  test('is true when Vitest inspector is enabled or VSCODE_INSPECTOR_OPTIONS attaches', () => {
    expect(needsForks(poolOptions({ inspectorEnabled: true }))).toBe(true)
    expect(
      needsForks(
        poolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS: '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"always"}',
          },
        }),
      ),
    ).toBe(true)
    expect(
      needsForks(
        poolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS: '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"smart"}',
          },
        }),
      ),
    ).toBe(true)
    expect(
      needsForks(
        poolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS:
              '{"autoAttachMode":"always"}:::{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"onlyWithFlag"}',
          },
        }),
      ),
    ).toBe(false)
    expect(
      needsForks(
        poolOptions({
          execArgv: ['--inspect'],
          env: {
            VSCODE_INSPECTOR_OPTIONS:
              '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"onlyWithFlag"}',
          },
        }),
      ),
    ).toBe(true)
  })

  test('is true for --compilation-cache only when inspector is active', () => {
    expect(needsForks(poolOptions({ execArgv: ['--compilation-cache'] }), false)).toBe(false)
    expect(needsForks(poolOptions({ execArgv: ['--compilation-cache'] }), true)).toBe(true)
    expect(needsForks(poolOptions({ execArgv: ['-compilation_cache'] }), true)).toBe(true)
  })

  test.each([
    '--inspect',
    '--inspect=9229',
    '--inspect-brk',
    '--inspect-brk=127.0.0.1:0',
    '--inspect_brk=0',
    '--inspect-brk-node',
    '--inspect-wait',
    '--inspect_wait=9229',
    '--no-node-snapshot',
    '--no_node_snapshot',
    '--process-timeout=30s',
    '--process_timeout=30s',
  ])('is true for %s in execArgv and in NODE_OPTIONS', (flag) => {
    expect(needsForks(poolOptions({ execArgv: [flag] }))).toBe(true)
    expect(needsForks(poolOptions({ env: { NODE_OPTIONS: `--expose-gc "${flag}"` } }))).toBe(true)
  })

  test('is true for --process-timeout with a separate value argument', () => {
    expect(needsForks(poolOptions({ execArgv: ['--process-timeout', '30s'] }))).toBe(true)
    expect(needsForks(poolOptions({ env: { NODE_OPTIONS: '--process-timeout 30s' } }))).toBe(true)
  })
})
