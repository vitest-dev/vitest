import type { TestFsStructure } from '../../test-utils'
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

test.for([true, false])(
  'mocks do not apply to modules imported by a custom runner (isolate: %s)',
  async (isolate) => {
    const testFile = /* ts */ `
import { expect, test, vi } from 'vitest'
import { state } from './src/state.ts'

vi.mock('./src/value.ts', () => ({ value: 'mocked' }))

test('shares the module with the runner', () => {
  expect(state).toEqual({ runner: 'loaded', value: 'real' })
})
`
    const { stderr, testTree } = await runInlineTests(
      {
        ...sources,
        'src/state.ts': `import { value } from './value.ts'\nexport const state = { runner: 'not loaded', value }`,
        'runner.ts': `import { state } from './src/state.ts'\nstate.runner = 'loaded'\nexport { TestRunner as default } from 'vitest'`,
        '1-first.test.ts': testFile,
        '2-second.test.ts': testFile,
      },
      {
        isolate,
        maxWorkers: 1,
        runner: './runner.ts',
        sequence: { sequencer: StableTestFileOrderSorter },
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-first.test.ts": {
          "shares the module with the runner": "passed",
        },
        "2-second.test.ts": {
          "shares the module with the runner": "passed",
        },
      }
    `)
  },
)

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
