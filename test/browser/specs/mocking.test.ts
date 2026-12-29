import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'pathe'
import { expect, onTestFailed, onTestFinished, test } from 'vitest'
import { defaultExclude } from 'vitest/config'
import { editFile, runVitest } from '../../test-utils'
import { instances, provider } from '../settings'
import { runInlineBrowserTests } from './utils'

// TODO: investigate `isolate: false` tests.
// Doesn't seem like we can run things in parallel if there are mocks
test.each([
  { isolate: true, importMapMocks: false },
  { isolate: true, importMapMocks: true },
])(
  'mocking works correctly - isolated $isolate, importMapMocks $importMapMocks',
  async ({ isolate, importMapMocks }) => {
    const result = await runVitest({
      root: 'fixtures/mocking',
      isolate,
      browser: { importMapMocks },
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()

    instances.forEach(({ browser }) => {
      expect(result.stdout).toReportPassedTest('automocked.test.ts', browser)
      expect(result.stdout).toReportPassedTest('automocked-default-return.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-__mocks__.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-factory.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-factory-hoisted.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-factory-star.test.ts', browser)
      expect(result.stdout).toReportPassedTest('not-mocked.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-nested.test.ts', browser)
      expect(result.stdout).toReportPassedTest('not-mocked-nested.test.ts', browser)
      expect(result.stdout).toReportPassedTest('import-actual-in-mock.test.ts', browser)
      expect(result.stdout).toReportPassedTest('import-actual-query.test.ts', browser)
      expect(result.stdout).toReportPassedTest('import-mock.test.ts', browser)
      expect(result.stdout).toReportPassedTest('src/aaa-dual-id-probe.test.ts', browser)
      expect(result.stdout).toReportPassedTest('src/zzz-dual-id-target.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-do-mock-factory.test.ts', browser)
      expect(result.stdout).toReportPassedTest('import-actual-dep.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-assets.test.ts', browser)
      expect(result.stdout).toReportPassedTest('mocked-dynamic-import.test.ts', browser)
    })

    expect(result.exitCode).toBe(0)
  },
)

test('manual mocks do not leak across browser files when alias and relative ids resolve to the same module', async () => {
  const result = await runVitest(
    {
      root: 'fixtures/mocking',
    },
    ['src/aaa-dual-id-probe.test.ts', 'src/zzz-dual-id-target.test.ts'],
  )

  onTestFailed(() => {
    console.error(result.stdout)
    console.error(result.stderr)
  })

  expect(result.stderr).toReportNoErrors()

  instances.forEach(({ browser }) => {
    expect(result.stdout).toReportPassedTest('src/aaa-dual-id-probe.test.ts', browser)
    expect(result.stdout).toReportPassedTest('src/zzz-dual-id-target.test.ts', browser)
  })

  expect(result.exitCode).toBe(0)
}, 60_000)

test('mocking dependency correctly invalidates it on rerun', async () => {
  const { vitest, ctx } = await runVitest({
    root: 'fixtures/mocking-watch',
    watch: true,
  })
  onTestFinished(async () => {
    await ctx.close()
  })

  await vitest.waitForStdout('Waiting for file changes...')

  expect(vitest.stderr).toReportNoErrors()

  instances.forEach(({ browser }) => {
    expect(vitest.stdout).toReportPassedTest('1_mocked-on-watch-change.test.ts', browser)
    expect(vitest.stdout).toReportPassedTest('2_not-mocked-import.test.ts', browser)
  })

  vitest.resetOutput()
  editFile('./fixtures/mocking-watch/1_mocked-on-watch-change.test.ts', (content) => `${content}\n`)

  await vitest.waitForStdout('Waiting for file changes...')

  expect(vitest.stderr).toReportNoErrors()

  instances.forEach(({ browser }) => {
    expect(vitest.stdout).toReportPassedTest('1_mocked-on-watch-change.test.ts', browser)
    expect(vitest.stdout).not.toReportPassedTest('2_not-mocked-import.test.ts', browser)
  })
})

test('mocking out of root', async () => {
  const { vitest, ctx } = await runVitest({
    root: 'fixtures/mocking-out-of-root/project1',
  })
  onTestFinished(async () => {
    await ctx.close()
  })
  expect(vitest.stderr).toReportNoErrors()
  instances.forEach(({ browser }) => {
    expect(vitest.stdout).toReportPassedTest('basic.test.js', browser)
  })
})

// fix https://github.com/vitest-dev/vitest/issues/11519
test.each([false, true])(
  'mocks from a setup file apply to static imports of a test file - importMapMocks %s',
  async (importMapMocks) => {
    const result = await runVitest({
      root: 'fixtures/mocking-setup-file',
      browser: { importMapMocks },
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()

    instances.forEach(({ browser }) => {
      expect(result.stdout).toReportPassedTest('static-import.test.ts', browser)
      expect(result.stdout).toReportPassedTest('dynamic-import.test.ts', browser)
    })

    expect(result.exitCode).toBe(0)
  },
)

test('import map mocks report a module that was imported before it was mocked', async () => {
  const result = await runVitest({
    root: 'fixtures/mocking-import-map-conflict',
    browser: { importMapMocks: true },
  })

  instances.forEach(({ browser }) => {
    expect(result.stdout).not.toReportPassedTest('already-imported.test.ts', browser)
  })

  expect(result.stderr).toContain(
    'Cannot mock "/source.ts" with an import map because the browser kept its original URL.',
  )
  expect(result.exitCode).toBe(1)
})

test.each([true, false])(
  'vi.doMock applies after vi.importActual loaded the module - importMapMocks %s',
  async (importMapMocks) => {
    const { stderr, errorTree } = await runInlineBrowserTests(
      {
        'src/dep.js': `export const value = 'original'`,
        'basic.test.js': `
import { expect, test, vi } from 'vitest'

test('doMock after importActual', async () => {
  const actual = await vi.importActual('./src/dep.js')
  expect(actual.value).toBe('original')
  vi.doMock('./src/dep.js', () => ({ value: 'mocked' }))
  const { value } = await import('./src/dep.js')
  expect(value).toBe('mocked')
})
`,
      },
      { browser: { importMapMocks } },
    )

    expect(stderr).toReportNoErrors()
    const trees = errorTree({ project: true })
    expect(Object.keys(trees).sort()).toEqual(instances.map(({ browser }) => browser).sort())
    for (const tree of Object.values(trees)) {
      expect(tree).toMatchInlineSnapshot(`
        {
          "basic.test.js": {
            "doMock after importActual": "passed",
          },
        }
      `)
    }
  },
)

test.runIf(provider.name === 'playwright')(
  'mocks fall back to request interception when the browser rejects a late import map',
  async () => {
    const result = await runVitest({
      root: 'fixtures/mocking-import-map-fallback',
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()
    expect(result.stdout).toReportPassedTest('automocked.test.ts', 'firefox')
    expect(result.stdout).toReportPassedTest('factory.test.ts', 'firefox')
    expect(result.exitCode).toBe(0)
  },
)

test.each([false, undefined])(
  'a factory mock that no test imports does not transform the original - importMapMocks %s',
  async (importMapMocks) => {
    const transformed = resolve(
      import.meta.dirname,
      '../fixtures/mocking-unused-factory/node_modules/.vite/transformed.log',
    )
    rmSync(transformed, { force: true })

    const result = await runVitest({
      root: 'fixtures/mocking-unused-factory',
      browser: { importMapMocks },
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()
    instances.forEach(({ browser }) => {
      expect(result.stdout).toReportPassedTest('no-import.test.ts', browser)
    })
    expect(existsSync(transformed)).toBe(false)
  },
)

test.each([undefined, true])(
  'vi.unmock in a test file removes the mocks of a setup file - importMapMocks %s',
  async (importMapMocks) => {
    const result = await runVitest({
      root: 'fixtures/mocking-unmock',
      exclude: [...defaultExclude, '**/do-unmock.test.ts'],
      browser: { importMapMocks },
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()

    instances.forEach(({ browser }) => {
      expect(result.stdout).toReportPassedTest('mocked.test.ts', browser)
      expect(result.stdout).toReportPassedTest('unmock.test.ts', browser)
      expect(result.stdout).toReportPassedTest('unmock-do-mock.test.ts', browser)
    })

    expect(result.exitCode).toBe(0)
  },
)

// an import map rule cannot be removed, so vi.doUnmock needs request interception
test('vi.unmock and vi.doUnmock restore modules mocked in a setup file', async () => {
  const result = await runVitest({
    root: 'fixtures/mocking-unmock',
    browser: { importMapMocks: false },
  })

  onTestFailed(() => {
    console.error(result.stdout)
    console.error(result.stderr)
  })

  expect(result.stderr).toReportNoErrors()

  instances.forEach(({ browser }) => {
    expect(result.stdout).toReportPassedTest('mocked.test.ts', browser)
    expect(result.stdout).toReportPassedTest('unmock.test.ts', browser)
    expect(result.stdout).toReportPassedTest('do-unmock.test.ts', browser)
    expect(result.stdout).toReportPassedTest('unmock-do-mock.test.ts', browser)
  })

  expect(result.exitCode).toBe(0)
})

test.each([true, false])(
  'a mock that a file never loads does not apply to the next file - isolated %s',
  async (isolate) => {
    const result = await runVitest({
      root: 'fixtures/mocking-unloaded',
      isolate,
    })

    onTestFailed(() => {
      console.error(result.stdout)
      console.error(result.stderr)
    })

    expect(result.stderr).toReportNoErrors()

    instances.forEach(({ browser }) => {
      expect(result.stdout).toReportPassedTest('1-mock-not-loaded.test.ts', browser)
      expect(result.stdout).toReportPassedTest('2-original.test.ts', browser)
    })

    expect(result.exitCode).toBe(0)
  },
)

test('resolves paths when the calling function is named after the mocking method', async () => {
  const { stderr, errorTree } = await runInlineBrowserTests(
    {
      'src/dep.ts': `export const value = 'original'`,
      'src/unmocked.ts': `export const value = 'original'`,
      'setup.ts': `
import { vi } from 'vitest'

vi.doMock('./src/unmocked', () => ({ value: 'mocked' }))
`,
      'src/helper.ts': `
import { vi } from 'vitest'

export function importActual() {
  const result = vi.importActual('./dep')
  return result
}

export function doMock() {
  vi.doMock('./dep', () => ({ value: 'mocked' }))
}

export function doUnmock() {
  vi.doUnmock('./unmocked')
}
`,
      'basic.test.ts': `
import { expect, test } from 'vitest'
import { doMock, doUnmock, importActual } from './src/helper'

test('importActual', async () => {
  const { value } = await importActual()
  expect(value).toBe('original')
})

test('doMock', async () => {
  doMock()
  const { value } = await import('./src/dep')
  expect(value).toBe('mocked')
})

test('doUnmock', async () => {
  doUnmock()
  const { value } = await import('./src/unmocked')
  expect(value).toBe('original')
})
`,
    },
    // an import map rule cannot be removed, so vi.doUnmock needs request interception
    { setupFiles: ['./setup.ts'], browser: { importMapMocks: false } },
  )

  expect(stderr).toReportNoErrors()
  const trees = errorTree({ project: true })
  expect(Object.keys(trees).sort()).toEqual(instances.map(({ browser }) => browser).sort())
  for (const tree of Object.values(trees)) {
    expect(tree).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "doMock": "passed",
          "doUnmock": "passed",
          "importActual": "passed",
        },
      }
    `)
  }
})

// fix https://github.com/vitest-dev/vitest/issues/7788
test('mocks modules next to a test file in a directory with spaces', async () => {
  const { errorTree } = await runInlineBrowserTests({
    'space dir/source.ts': `export function answer() { return 42 }`,
    'space dir/redirect.ts': `export function value() { return 'original' }`,
    'space dir/__mocks__/redirect.ts': `export function value() { return 'mocked' }`,
    'space dir/factory.ts': `export const name = 'original'`,
    'space dir/basic.test.ts': `
import { expect, test, vi } from 'vitest'
import { name } from './factory'
import { value } from './redirect'
import { answer } from './source'

vi.mock('./source', { spy: true })
vi.mock('./redirect')
vi.mock('./factory', () => ({ name: 'factory' }))

test('spy', () => {
  expect(vi.isMockFunction(answer)).toBe(true)
})

test('redirect', () => {
  expect(value()).toBe('mocked')
})

test('factory', () => {
  expect(name).toBe('factory')
})

test('error location', () => {
  expect(answer()).toBe(0)
})
`,
  })

  const trees = errorTree({ project: true, stackTrace: true })
  expect(Object.keys(trees).sort()).toEqual(instances.map(({ browser }) => browser).sort())
  for (const tree of Object.values(trees)) {
    expect(tree).toMatchInlineSnapshot(`
      {
        "space dir/basic.test.ts": {
          "error location": [
            "expected 42 to be +0 // Object.is equality
          at space dir/basic.test.ts:24:20",
          ],
          "factory": "passed",
          "redirect": "passed",
          "spy": "passed",
        },
      }
    `)
  }
})

test('resolves relative paths from the source file that calls the mocking API', async () => {
  const { stderr, errorTree } = await runInlineBrowserTests(
    {
      'src/dep.ts': `export const value = 'original'`,
      'src/unmocked.ts': `export const value = 'original'`,
      'setup.ts': `
import { vi } from 'vitest'

vi.mock('./src/unmocked', () => ({ value: 'mocked' }))
`,
      'src/helper.ts': `
import { vi } from 'vitest'

export async function loadActual() {
  return await vi.importActual('./dep')
}

export function mockWithOriginal() {
  vi.doMock('./dep', async (importOriginal) => {
    const { value } = await importOriginal()
    return { value: 'mocked ' + value }
  })
}

export function restore() {
  vi.doUnmock('./unmocked')
}
`,
      'basic.test.ts': `
import { expect, test } from 'vitest'
import { loadActual, mockWithOriginal, restore } from './src/helper'

test('importActual', async () => {
  const { value } = await loadActual()
  expect(value).toBe('original')
})

test('importOriginal', async () => {
  mockWithOriginal()
  const { value } = await import('./src/dep')
  expect(value).toBe('mocked original')
})

test('doUnmock', async () => {
  restore()
  const { value } = await import('./src/unmocked')
  expect(value).toBe('original')
})
`,
    },
    // an import map rule cannot be removed, so vi.doUnmock needs request interception
    { setupFiles: ['./setup.ts'], browser: { importMapMocks: false } },
  )

  expect(stderr).toReportNoErrors()
  const trees = errorTree({ project: true })
  expect(Object.keys(trees).sort()).toEqual(instances.map(({ browser }) => browser).sort())
  for (const tree of Object.values(trees)) {
    expect(tree).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "doUnmock": "passed",
          "importActual": "passed",
          "importOriginal": "passed",
        },
      }
    `)
  }
})

test('mocks and unmocks of the same module apply in the order they are called', async () => {
  const ids = Array.from({ length: 100 }, (_, index) => index)
  const { stderr, errorTree } = await runInlineBrowserTests(
    {
      ...Object.fromEntries(
        ids.flatMap((id) => [
          [`src/unmocked${id}.ts`, `export const value = 'original'`],
          [`src/remocked${id}.ts`, `export const value = 'original'`],
        ]),
      ),
      'basic.test.ts': `
import { expect, test, vi } from 'vitest'

const modules = import.meta.glob('./src/*.ts')
const ids = ${JSON.stringify(ids)}

async function load(name) {
  const values = await Promise.all(
    ids.map(async (id) => (await modules['./src/' + name + id + '.ts']()).value),
  )
  return [...new Set(values)]
}

test('doUnmock after doMock', async () => {
  for (const id of ids) {
    vi.doMock('./src/unmocked' + id, () => ({ value: 'mocked' }))
    vi.doUnmock('./src/unmocked' + id)
  }
  expect(await load('unmocked')).toEqual(['original'])
})

test('doMock after doMock', async () => {
  for (const id of ids) {
    vi.doMock('./src/remocked' + id, () => ({ value: 'first' }))
    vi.doMock('./src/remocked' + id, () => ({ value: 'second' }))
  }
  expect(await load('remocked')).toEqual(['second'])
})
`,
    },
    // an import map rule cannot be removed, so vi.doUnmock needs request interception
    { browser: { importMapMocks: false } },
  )

  expect(stderr).toReportNoErrors()
  const trees = errorTree({ project: true })
  expect(Object.keys(trees).sort()).toEqual(instances.map(({ browser }) => browser).sort())
  for (const tree of Object.values(trees)) {
    expect(tree).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "doMock after doMock": "passed",
          "doUnmock after doMock": "passed",
        },
      }
    `)
  }
})
