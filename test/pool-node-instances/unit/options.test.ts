import type { PoolOptions } from 'vitest/node'
import { describe, expect, test } from 'vitest'
import {
  availableMemory,
  overMemoryLimit,
} from '../../../packages/pool-node-instances/src/memory-limit.ts'
import {
  findUnsupportedFlag,
  importFlags,
  isDebugging,
  splitNodeOptions,
} from '../../../packages/pool-node-instances/src/node-options.ts'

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

  test('does not let a trailing --import in NODE_OPTIONS consume the first execArgv item', () => {
    expect(importFlags('--require', ['--import', 'a.mjs'])).toEqual(['a.mjs'])
    expect(importFlags('--import', ['a.mjs'])).toEqual([])
  })

  test('stops at --', () => {
    expect(importFlags('', ['--import', 'a.mjs', '--', '--import', 'b.mjs'])).toEqual(['a.mjs'])
  })
})

const makePoolOptions = ({
  execArgv = [],
  env = {},
  inspectorEnabled = false,
  globalInspectorEnabled = inspectorEnabled,
  openInMainProcess = false,
}: {
  execArgv?: string[]
  env?: Partial<NodeJS.ProcessEnv>
  inspectorEnabled?: boolean
  globalInspectorEnabled?: boolean
  openInMainProcess?: boolean
} = {}): PoolOptions =>
  ({
    execArgv,
    env,
    project: {
      config: { inspector: { enabled: inspectorEnabled, openInMainProcess: false } },
      globalConfig: { inspector: { enabled: globalInspectorEnabled, openInMainProcess } },
    },
  }) as never

describe('isDebugging', () => {
  test('is false for ordinary flags', () => {
    expect(isDebugging(makePoolOptions())).toBe(false)
    expect(
      isDebugging(
        makePoolOptions({
          execArgv: ['--expose-gc', '--inspect-port=9229', '--no-node-snapshot'],
          env: {
            NODE_OPTIONS: '--conditions=dev --process-timeout=30s',
            VSCODE_INSPECTOR_OPTIONS: '',
          },
        }),
      ),
    ).toBe(false)
  })

  test('is true when Vitest inspector is enabled, openInMainProcess is set, or VSCODE_INSPECTOR_OPTIONS attaches', () => {
    expect(isDebugging(makePoolOptions({ inspectorEnabled: true }))).toBe(true)
    expect(
      isDebugging(makePoolOptions({ inspectorEnabled: false, globalInspectorEnabled: true })),
    ).toBe(true)
    expect(isDebugging(makePoolOptions({ openInMainProcess: true }))).toBe(true)
    expect(
      isDebugging(
        makePoolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS: '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"always"}',
          },
        }),
      ),
    ).toBe(true)
    expect(
      isDebugging(
        makePoolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS: '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"smart"}',
          },
        }),
      ),
    ).toBe(true)
    expect(
      isDebugging(
        makePoolOptions({
          env: {
            VSCODE_INSPECTOR_OPTIONS:
              '{"autoAttachMode":"always"}:::{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"onlyWithFlag"}',
          },
        }),
      ),
    ).toBe(false)
    expect(
      isDebugging(
        makePoolOptions({
          execArgv: ['--inspect'],
          env: {
            VSCODE_INSPECTOR_OPTIONS:
              '{"inspectorIpc":"/tmp/cdp.sock","autoAttachMode":"onlyWithFlag"}',
          },
        }),
      ),
    ).toBe(true)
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
  ])('is true for %s in execArgv and in NODE_OPTIONS', (flag) => {
    expect(isDebugging(makePoolOptions({ execArgv: [flag] }))).toBe(true)
    expect(isDebugging(makePoolOptions({ env: { NODE_OPTIONS: `--expose-gc "${flag}"` } }))).toBe(
      true,
    )
  })
})

describe('findUnsupportedFlag', () => {
  test('returns undefined for ordinary flags and debugger flags', () => {
    expect(findUnsupportedFlag(makePoolOptions())).toBeUndefined()
    expect(
      findUnsupportedFlag(
        makePoolOptions({
          execArgv: ['--expose-gc', '--inspect', '--report-on-process-timeout'],
          env: { NODE_OPTIONS: '--conditions=dev --no-worker-snapshot' },
        }),
      ),
    ).toBeUndefined()
  })

  test('rejects --compilation-cache only when V8 coverage is active', () => {
    expect(findUnsupportedFlag(makePoolOptions({ execArgv: ['--compilation-cache'] }), false)).toBe(
      undefined,
    )
    expect(findUnsupportedFlag(makePoolOptions({ execArgv: ['--compilation-cache'] }), true)).toBe(
      '--compilation-cache',
    )
    expect(findUnsupportedFlag(makePoolOptions({ execArgv: ['-compilation_cache'] }), true)).toBe(
      '-compilation_cache',
    )
  })

  test.each([
    '--no-node-snapshot',
    '--no_node_snapshot',
    '--process-timeout=30s',
    '--process_timeout=30s',
  ])('returns %s in execArgv and in NODE_OPTIONS', (flag) => {
    expect(findUnsupportedFlag(makePoolOptions({ execArgv: [flag] }))).toBe(flag)
    expect(
      findUnsupportedFlag(makePoolOptions({ env: { NODE_OPTIONS: `--expose-gc "${flag}"` } })),
    ).toBe(flag)
  })

  test('matches --process-timeout with a separate value argument', () => {
    expect(findUnsupportedFlag(makePoolOptions({ execArgv: ['--process-timeout', '30s'] }))).toBe(
      '--process-timeout',
    )
    expect(
      findUnsupportedFlag(makePoolOptions({ env: { NODE_OPTIONS: '--process-timeout 30s' } })),
    ).toBe('--process-timeout')
  })
})
