import type { TestFsStructure } from '../../test-utils'
import module from 'node:module'
import { expect, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter } from '../../test-utils'

const sources: TestFsStructure = {
  'src/value.ts': `export const value = 'real'`,
  'src/source.ts': `import { value } from './value.ts'\nexport const getValue = () => value`,
  'src/builtin.ts': `import { platform } from 'node:os'\nexport const getPlatform = () => platform()`,
  'src/package.ts': `import { name } from 'fake-dep'\nexport const getName = () => name`,
  'node_modules/fake-dep/package.json': JSON.stringify({
    name: 'fake-dep',
    type: 'module',
    exports: './index.js',
  }),
  'node_modules/fake-dep/index.js': `export const name = 'real'`,
}

const realTest = /* ts */ `
import { expect, test } from 'vitest'
import { getName } from './src/package.ts'
import { getPlatform } from './src/builtin.ts'
import { getValue } from './src/source.ts'

test('real', () => {
  expect(getValue()).toBe('real')
  expect(getPlatform()).toBe(process.platform)
  expect(getName()).toBe('real')
})
`

const mockedTest = /* ts */ `
import { expect, test, vi } from 'vitest'
import { getName } from './src/package.ts'
import { getPlatform } from './src/builtin.ts'
import { getValue } from './src/source.ts'

vi.mock('./src/value.ts', () => ({ value: 'mocked' }))
vi.mock('node:os', () => ({ platform: () => 'mocked' }))
vi.mock('fake-dep', () => ({ name: 'mocked' }))

test('mocked', () => {
  expect(getValue()).toBe('mocked')
  expect(getPlatform()).toBe('mocked')
  expect(getName()).toBe('mocked')
})
`

function run(isolate: boolean, structure: TestFsStructure, setupFiles?: string[]) {
  return runInlineTests(
    { ...sources, ...structure },
    {
      isolate,
      maxWorkers: 1,
      setupFiles,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
  )
}

test.for([true, false])(
  'mock applies to modules cached by a previous file (isolate: %s)',
  async (isolate) => {
    const { stderr, testTree } = await run(isolate, {
      '1-real.test.ts': realTest,
      '2-mocked.test.ts': mockedTest,
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-real.test.ts": {
        "real": "passed",
      },
      "2-mocked.test.ts": {
        "mocked": "passed",
      },
    }
  `)
  },
)

test.for([true, false])('mock does not leak to the next file (isolate: %s)', async (isolate) => {
  const { stderr, testTree } = await run(isolate, {
    '1-mocked.test.ts': mockedTest,
    '2-real.test.ts': realTest,
  })

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-mocked.test.ts": {
        "mocked": "passed",
      },
      "2-real.test.ts": {
        "real": "passed",
      },
    }
  `)
})

test.for([true, false])(
  'mock from a setup file applies to every file (isolate: %s)',
  async (isolate) => {
    const testFile = /* ts */ `
import { platform } from 'node:os'
import { expect, test } from 'vitest'
import { getPlatform } from './src/builtin.ts'

test('uses the mock', () => {
  expect(getPlatform()).toBe('mocked')
  expect(platform).toHaveBeenCalledTimes(1)
})
`
    const { stderr, testTree } = await run(
      isolate,
      {
        'setup.ts': `import { vi } from 'vitest'\nvi.mock('node:os', () => ({ platform: vi.fn(() => 'mocked') }))`,
        '1-first.test.ts': testFile,
        '2-second.test.ts': testFile,
        '3-third.test.ts': testFile,
      },
      ['./setup.ts'],
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.test.ts": {
        "uses the mock": "passed",
      },
      "2-second.test.ts": {
        "uses the mock": "passed",
      },
      "3-third.test.ts": {
        "uses the mock": "passed",
      },
    }
  `)
  },
)

test.for([true, false])(
  'vi.doMock behaves like in an isolated worker (isolate: %s)',
  async (isolate) => {
    const { stderr, testTree } = await run(isolate, {
      '1-real.test.ts': realTest,
      '2-do-mock.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'

test('applies to modules imported later', async () => {
  vi.doMock('./src/value.ts', () => ({ value: 'mocked' }))
  const { getValue } = await import('./src/source.ts')
  expect(getValue()).toBe('mocked')
})
`,
      '3-do-mock-after-import.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { getValue } from './src/source.ts'

test('does not apply to modules imported earlier in the file', async () => {
  vi.doMock('./src/value.ts', () => ({ value: 'mocked' }))
  const { getValue: getDynamicValue } = await import('./src/source.ts')
  expect(getValue()).toBe('real')
  expect(getDynamicValue()).toBe('real')
})
`,
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-real.test.ts": {
        "real": "passed",
      },
      "2-do-mock.test.ts": {
        "applies to modules imported later": "passed",
      },
      "3-do-mock-after-import.test.ts": {
        "does not apply to modules imported earlier in the file": "passed",
      },
    }
  `)
  },
)

test.for([true, false])(
  'every mock type applies to cached modules and does not leak (isolate: %s)',
  async (isolate) => {
    const realTest = /* ts */ `
import { expect, test } from 'vitest'
import { read as readFn } from './src/fn-source.ts'
import { read as readRedirected } from './src/redirected-source.ts'

test('real', () => {
  expect(readFn()).toBe('real')
  expect(readRedirected()).toBe('real')
})
`
    const { stderr, testTree } = await run(isolate, {
      'src/fn.ts': `export function getValue() { return 'real' }`,
      'src/fn-source.ts': `import { getValue } from './fn.ts'\nexport const read = () => getValue()`,
      'src/redirected.ts': `export const value = 'real'`,
      'src/__mocks__/redirected.ts': `export const value = '__mocks__'`,
      'src/redirected-source.ts': `import { value } from './redirected.ts'\nexport const read = () => value`,
      '1-real.test.ts': realTest,
      '2-automock.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { getValue } from './src/fn.ts'
import { read } from './src/fn-source.ts'

vi.mock('./src/fn.ts')

test('automock', () => {
  expect(read()).toBe(undefined)
  expect(getValue).toHaveBeenCalledTimes(1)
})
`,
      '3-real.test.ts': realTest,
      '4-autospy.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { getValue } from './src/fn.ts'
import { read } from './src/fn-source.ts'

vi.mock('./src/fn.ts', { spy: true })

test('autospy', () => {
  expect(read()).toBe('real')
  expect(getValue).toHaveBeenCalledTimes(1)
})
`,
      '5-real.test.ts': realTest,
      '6-redirect.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { read } from './src/redirected-source.ts'

vi.mock('./src/redirected.ts')

test('__mocks__', () => {
  expect(read()).toBe('__mocks__')
})
`,
      '7-real.test.ts': realTest,
      '8-do-unmock.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'

test('vi.doUnmock', async () => {
  vi.doMock('./src/fn.ts', () => ({ getValue: () => 'mocked' }))
  const { read } = await import('./src/fn-source.ts')
  vi.doUnmock('./src/fn.ts')
  expect(read()).toBe('mocked')
})
`,
      '9-real.test.ts': realTest,
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-real.test.ts": {
          "real": "passed",
        },
        "2-automock.test.ts": {
          "automock": "passed",
        },
        "3-real.test.ts": {
          "real": "passed",
        },
        "4-autospy.test.ts": {
          "autospy": "passed",
        },
        "5-real.test.ts": {
          "real": "passed",
        },
        "6-redirect.test.ts": {
          "__mocks__": "passed",
        },
        "7-real.test.ts": {
          "real": "passed",
        },
        "8-do-unmock.test.ts": {
          "vi.doUnmock": "passed",
        },
        "9-real.test.ts": {
          "real": "passed",
        },
      }
    `)
  },
)

test.for([{ isolate: true }, { isolate: false }, { pool: 'vmThreads' }] as const)(
  'mocks apply to modules imported by a custom runner (%o)',
  async (options) => {
    const mockedTest = /* ts */ `
import { expect, test, vi } from 'vitest'
import { state } from './src/state.ts'

vi.mock('./src/value.ts', () => ({ value: 'mocked' }))

test('evaluates the module again with the mock', () => {
  expect(state).toEqual({ runner: 'not loaded', value: 'mocked' })
})
`
    const { stderr, testTree } = await runInlineTests(
      {
        ...sources,
        'src/state.ts': `import { value } from './value.ts'\nexport const state = { runner: 'not loaded', value }`,
        'runner.ts': `import { state } from './src/state.ts'\nstate.runner = 'loaded'\nexport { TestRunner as default } from 'vitest'`,
        '1-mocked.test.ts': mockedTest,
        '2-mocked.test.ts': mockedTest,
        '3-real.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { state } from './src/state.ts'

test('does not leak the mock', () => {
  expect(state.value).toBe('real')
})
`,
      },
      {
        ...options,
        maxWorkers: 1,
        runner: './runner.ts',
        sequence: { sequencer: StableTestFileOrderSorter },
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-mocked.test.ts": {
          "evaluates the module again with the mock": "passed",
        },
        "2-mocked.test.ts": {
          "evaluates the module again with the mock": "passed",
        },
        "3-real.test.ts": {
          "does not leak the mock": "passed",
        },
      }
    `)
  },
)

test.for([true, false])('mocks apply in every reused worker (isolate: %s)', async (isolate) => {
  const structure: TestFsStructure = {}
  for (let i = 1; i <= 6; i++) {
    // every mocked file has its own value, so a stale mock from the previous file fails too
    const value = i % 2 ? 'real' : `mocked-${i}`
    const mock = i % 2 ? '' : `vi.mock('./src/value.ts', () => ({ value: '${value}' }))`
    structure[`${i}-${value}.test.ts`] = /* ts */ `
import { expect, test, vi } from 'vitest'
import { getValue } from './src/source.ts'
${mock}

test('${value}', () => {
  expect(getValue()).toBe('${value}')
})
`
  }
  const { stderr, testTree } = await runInlineTests(
    { ...sources, ...structure },
    { isolate, maxWorkers: 2 },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-real.test.ts": {
        "real": "passed",
      },
      "2-mocked-2.test.ts": {
        "mocked-2": "passed",
      },
      "3-real.test.ts": {
        "real": "passed",
      },
      "4-mocked-4.test.ts": {
        "mocked-4": "passed",
      },
      "5-real.test.ts": {
        "real": "passed",
      },
      "6-mocked-6.test.ts": {
        "mocked-6": "passed",
      },
    }
  `)
})

test('mocks registered while cached modules are fetched concurrently', async () => {
  const count = 30
  const structure: TestFsStructure = {
    'src/helper.ts': [
      `import { vi } from 'vitest'`,
      ...Array.from(
        { length: count },
        (_, i) =>
          `export const mock${i} = () => vi.doMock('./value${i}.ts', () => ({ value: 'mocked' }))`,
      ),
    ].join('\n'),
  }
  for (let i = 0; i < count; i++) {
    structure[`src/value${i}.ts`] = `export const value = 'real'`
    structure[`src/source${i}.ts`] = `export { value } from './value${i}.ts'`
    structure[`src/other${i}.ts`] = `export const other = ${i}`
  }
  const { stderr, testTree } = await runInlineTests(
    {
      ...structure,
      // the helper registers the mocks, so later registrations resolve them from the cache
      '1-resolve.test.ts': `
import { test } from 'vitest'
import * as helper from './src/helper.ts'

test('resolve', async () => {
  for (let i = 0; i < ${count}; i++) {
    helper['mock' + i]()
    await import('./src/other' + i + '.ts')
  }
})`,
      '2-real.test.ts': `
import { expect, test } from 'vitest'

test('real', async () => {
  for (let i = 0; i < ${count}; i++) {
    const { value } = await import('./src/source' + i + '.ts')
    expect(value).toBe('real')
  }
})`,
      // the mock is registered at different points of the cached module's fetch
      '3-concurrent.test.ts': `
import { test } from 'vitest'
import * as helper from './src/helper.ts'

test('concurrent', async () => {
  for (let i = 0; i < ${count}; i++) {
    const source = import('./src/source' + i + '.ts')
    for (let tick = 0; tick < i; tick++) {
      await Promise.resolve()
    }
    helper['mock' + i]()
    await Promise.all([source, import('./src/other' + i + '.ts')])
  }
})`,
    },
    {
      isolate: false,
      maxWorkers: 1,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-resolve.test.ts": {
        "resolve": "passed",
      },
      "2-real.test.ts": {
        "real": "passed",
      },
      "3-concurrent.test.ts": {
        "concurrent": "passed",
      },
    }
  `)
})

test.runIf(module.registerHooks)(
  'mocks do not apply to cached modules without the module runner',
  async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        'src/value.js': `export const value = 'real'`,
        'src/cached.js': `export { value } from './value.js'`,
        'src/leaked.js': `export { value } from './value.js'`,
        '1-real.test.js': `
import { expect, test } from 'vitest'
import { value } from './src/cached.js'

test('real', () => {
  expect(value).toBe('real')
})
`,
        '2-mocked.test.js': `
import { expect, test, vi } from 'vitest'
import { value as cached } from './src/cached.js'
import { value as leaked } from './src/leaked.js'

vi.mock('./src/value.js', () => ({ value: 'mocked' }))

test('does not apply to modules cached by the previous file', () => {
  expect(cached).toBe('real')
  expect(leaked).toBe('mocked')
})
`,
        '3-real.test.js': `
import { expect, test } from 'vitest'
import { value } from './src/leaked.js'

test('leaks to the next file', () => {
  expect(value).toBe('mocked')
})
`,
      },
      {
        isolate: false,
        maxWorkers: 1,
        sequence: { sequencer: StableTestFileOrderSorter },
        experimental: { viteModuleRunner: false },
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-real.test.js": {
          "real": "passed",
        },
        "2-mocked.test.js": {
          "does not apply to modules cached by the previous file": "passed",
        },
        "3-real.test.js": {
          "leaks to the next file": "passed",
        },
      }
    `)
  },
)

test.for([true, false])(
  'automocks and `__mocks__` files from setup files are reused (isolate: %s)',
  async (isolate) => {
    const testFile = /* ts */ `
import { expect, test, vi } from 'vitest'
import { log } from './src/logger.ts'
import { spied } from './src/spied.ts'
import { read } from './src/source.ts'

test('reuses the mocks', () => {
  expect(read()).toEqual([undefined, 'spied', 'mocked'])
  expect(log).toHaveBeenCalledTimes(1)
  expect(spied).toHaveBeenCalledTimes(1)
  expect(globalThis.sourceEvaluations).toBe(1)
  vi.mocked(log).mockReturnValue('leaked')
  vi.mocked(spied).mockReturnValue('leaked')
})
`
    const { stderr, testTree } = await run(
      isolate,
      {
        'src/logger.ts': `export function log(value: string) { return value }`,
        'src/spied.ts': `export function spied(value: string) { return value }`,
        'src/dep.ts': `export function getDep() { return 'real' }`,
        'src/__mocks__/dep.ts': `import { vi } from 'vitest'\nexport const getDep = vi.fn().mockReturnValue('mocked')`,
        'src/source.ts': /* ts */ `
import { getDep } from './dep.ts'
import { log } from './logger.ts'
import { spied } from './spied.ts'
globalThis.sourceEvaluations = (globalThis.sourceEvaluations ?? 0) + 1
export const read = () => [log('log'), spied('spied'), getDep()]
`,
        'setup.ts': /* ts */ `
import { vi } from 'vitest'
vi.mock('./src/logger.ts')
vi.mock('./src/spied.ts', { spy: true })
vi.mock('./src/dep.ts')
`,
        '1-first.test.ts': testFile,
        '2-second.test.ts': testFile,
        '3-third.test.ts': testFile,
      },
      ['./setup.ts'],
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-first.test.ts": {
          "reuses the mocks": "passed",
        },
        "2-second.test.ts": {
          "reuses the mocks": "passed",
        },
        "3-third.test.ts": {
          "reuses the mocks": "passed",
        },
      }
    `)
  },
)

test.for([true, false])(
  'a test file can override and unmock a reused setup mock (isolate: %s)',
  async (isolate) => {
    const automockTest = /* ts */ `
import { expect, test } from 'vitest'
import { read } from './src/source.ts'

test('automock', () => {
  expect(read()).toBe(undefined)
})
`
    const { stderr, testTree } = await run(
      isolate,
      {
        'src/logger.ts': `export function log(value: string) { return value }`,
        'src/source.ts': `import { log } from './logger.ts'\nexport const read = () => log('real')`,
        'setup.ts': `import { vi } from 'vitest'\nvi.mock('./src/logger.ts')`,
        '1-automock.test.ts': automockTest,
        '2-override.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { read } from './src/source.ts'

vi.mock('./src/logger.ts', () => ({ log: () => 'override' }))

test('override', () => {
  expect(read()).toBe('override')
})
`,
        '3-automock.test.ts': automockTest,
        '4-unmock.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { read } from './src/source.ts'

vi.unmock('./src/logger.ts')

test('unmock', () => {
  expect(read()).toBe('real')
})
`,
        '5-automock.test.ts': automockTest,
      },
      ['./setup.ts'],
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-automock.test.ts": {
          "automock": "passed",
        },
        "2-override.test.ts": {
          "override": "passed",
        },
        "3-automock.test.ts": {
          "automock": "passed",
        },
        "4-unmock.test.ts": {
          "unmock": "passed",
        },
        "5-automock.test.ts": {
          "automock": "passed",
        },
      }
    `)
  },
)

test.for([true, false])(
  'a setup factory mock is recreated for every file and restored after an unmock (isolate: %s)',
  async (isolate) => {
    const { stderr, testTree } = await run(
      isolate,
      {
        'src/logger.ts': `export function log(value: string) { return value }`,
        'src/source.ts': `import { log } from './logger.ts'\nexport const read = () => log('real')`,
        'setup.ts': `import { vi } from 'vitest'\nvi.mock('./src/logger.ts', () => ({ log: vi.fn(() => 'factory') }))`,
        '1-factory.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { log } from './src/logger.ts'
import { read } from './src/source.ts'

test('factory', () => {
  globalThis.firstLog = log
  expect(read()).toBe('factory')
})
`,
        '2-factory.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { log } from './src/logger.ts'
import { read } from './src/source.ts'

test('factory is recreated', () => {
  expect(globalThis.firstLog === undefined || globalThis.firstLog !== log).toBe(true)
  expect(read()).toBe('factory')
})
`,
        '3-unmock.test.ts': /* ts */ `
import { expect, test, vi } from 'vitest'
import { read } from './src/source.ts'

vi.unmock('./src/logger.ts')

test('unmock', () => {
  expect(read()).toBe('real')
})
`,
        '4-factory.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { log } from './src/logger.ts'
import { read } from './src/source.ts'

test('factory is restored', () => {
  expect(globalThis.firstLog === undefined || globalThis.firstLog !== log).toBe(true)
  expect(read()).toBe('factory')
})
`,
      },
      ['./setup.ts'],
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-factory.test.ts": {
          "factory": "passed",
        },
        "2-factory.test.ts": {
          "factory is recreated": "passed",
        },
        "3-unmock.test.ts": {
          "unmock": "passed",
        },
        "4-factory.test.ts": {
          "factory is restored": "passed",
        },
      }
    `)
  },
)

test.for([true, false])(
  'a setup mock is removed when the setup file does not register it again (isolate: %s)',
  async (isolate) => {
    const testFile = (expected: string) => /* ts */ `
import { expect, test } from 'vitest'
import { read } from './src/source.ts'

test('${expected}', () => {
  expect(read()).toBe(${expected === 'mocked' ? 'undefined' : `'real'`})
})
`
    const { stderr, testTree } = await run(
      isolate,
      {
        'src/logger.ts': `export function log(value: string) { return value }`,
        'src/source.ts': `import { log } from './logger.ts'\nexport const read = () => log('real')`,
        'setup.ts': /* ts */ `
import { expect, vi } from 'vitest'
if (!expect.getState().testPath?.includes('real')) {
  vi.doMock('./src/logger.ts')
}
`,
        '1-mocked.test.ts': testFile('mocked'),
        '2-real.test.ts': testFile('real'),
        '3-mocked.test.ts': testFile('mocked'),
      },
      ['./setup.ts'],
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-mocked.test.ts": {
          "mocked": "passed",
        },
        "2-real.test.ts": {
          "real": "passed",
        },
        "3-mocked.test.ts": {
          "mocked": "passed",
        },
      }
    `)
  },
)
