import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests, runVitestCli, useFS } from '#test-utils'

function getHints(stderr: string) {
  return stderr.split('\n').filter((line) => line.startsWith('Hint:'))
}

test('shows the hint below the error', async () => {
  const { stderr } = await runInlineTests({
    'jest.test.js': `
import { test } from 'vitest'
test('uses jest', () => {
  jest.fn()
})`,
  })
  expect(stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  jest.test.js > uses jest
    ReferenceError: jest is not defined
    Hint: Vitest has no \`jest\` variable, import \`vi\` from "vitest" instead: https://vitest.dev/guide/migration/jest
     ❯ jest.test.js:4:3
          2| import { test } from 'vitest'
          3| test('uses jest', () => {
          4|   jest.fn()
           |   ^
          5| })

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
})

test('suggests to import the test API', async () => {
  const structure = { 'globals.test.js': `describe('suite', () => {})` }
  const { stderr } = await runInlineTests(structure)
  expect(getHints(stderr)).toMatchInlineSnapshot(`
    [
      "Hint: Import \`describe\` from "vitest", or set \`globals: true\` in the config to use it without an import.",
    ]
  `)
})

test('suggests an environment with DOM', async () => {
  const structure = {
    'dom.test.js': `
import { test } from 'vitest'
test('uses dom', () => {
  document.createElement('div')
})`,
  }
  const { stderr } = await runInlineTests(structure)
  expect(getHints(stderr)).toMatchInlineSnapshot(`
    [
      "Hint: The "node" environment has no DOM. Set \`environment\` to "jsdom" or "happy-dom" in the config, or add \`// @vitest-environment jsdom\` at the top of the test file.",
    ]
  `)

  const withDom = await runInlineTests(structure, { environment: 'happy-dom' })
  expect(withDom.stderr).toBe('')
})

test('does not suggest an environment if DOM is used after it is removed', async () => {
  const { stderr } = await runInlineTests({
    'unhandled.test.js': `
import { test } from 'vitest'
test('leaks a promise', async () => {
  Promise.resolve().then(() => document.createElement('div'))
  await new Promise((resolve) => setTimeout(resolve, 10))
})`,
  })
  expect(stderr).toContain('ReferenceError: document is not defined')
  expect(getHints(stderr)).toEqual([])
})

test.each(['node', 'happy-dom'])('suggests to define an alias in %s', async (environment) => {
  const structure = {
    'src/utils.js': `export const value = 1`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
    'alias.test.ts': `
import { expect, test } from 'vitest'
import { value } from '@/utils'
test('alias', () => expect(value).toBe(1))`,
  }
  const { stderr } = await runInlineTests(structure, { environment })
  expect(getHints(stderr)).toEqual([
    rolldownVersion
      ? 'Hint: "@/" is usually an alias, not a package. If it is defined in tsconfig.json, set `resolve.tsconfigPaths: true`. Otherwise, define it in `resolve.alias`: https://vitest.dev/config/alias'
      : 'Hint: "@/" is usually an alias, not a package. If it is defined in tsconfig.json, add the "vite-tsconfig-paths" plugin. Otherwise, define it in `resolve.alias`: https://vitest.dev/config/alias',
  ])

  if (rolldownVersion) {
    const fixed = await runInlineTests({
      ...structure,
      'vitest.config.js': { resolve: { tsconfigPaths: true }, test: { environment } },
    })
    expect(fixed.stderr).toBe('')
  }
})

test.runIf(rolldownVersion)('suggests to support baseUrl', async () => {
  const structure = {
    'src/common/utils.js': `export const value = 1`,
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: './src' } }),
    'base.test.ts': `
import { expect, test } from 'vitest'
import { value } from 'common/utils'
test('baseUrl', () => expect(value).toBe(1))`,
  }
  const { stderr } = await runInlineTests(structure)
  expect(getHints(stderr)).toMatchInlineSnapshot(`
    [
      "Hint: "common/utils" is resolved as a package, but src/common/utils exists in the project. If tsconfig.json defines \`baseUrl\`, set \`resolve.tsconfigPaths: true\`. Otherwise, use a relative path.",
    ]
  `)

  const fixed = await runInlineTests({
    ...structure,
    'vitest.config.js': { resolve: { tsconfigPaths: true } },
  })
  expect(fixed.stderr).toBe('')
})

test('does not show an import hint for a missing package', async () => {
  const { stderr } = await runInlineTests({
    'scope.test.js': `import '@scope/package'`,
    'package.test.js': `import 'not-installed/utils'`,
  })
  expect(stderr).toContain(`Cannot find package '@scope/package'`)
  expect(stderr).toContain(`Cannot find package 'not-installed/utils'`)
  expect(getHints(stderr)).toEqual([])
})

test.each([
  ['unknown extension', `import './style.css'`, { 'style.css': 'a {}' }],
  ['missing extension', `import './lib/file'`, { 'lib/file.js': 'export {}' }],
  ['directory import', `import './lib'`, { 'lib/index.js': 'export {}' }],
])('suggests to inline a package with %s', async (_, code, files: Record<string, string>) => {
  const structure = {
    'node_modules/dep/package.json': JSON.stringify({
      name: 'dep',
      type: 'module',
      main: 'index.js',
    }),
    'node_modules/dep/index.js': code,
    ...Object.fromEntries(
      Object.entries(files).map(([file, content]) => [`node_modules/dep/${file}`, content]),
    ),
    'dep.test.js': `
import { test } from 'vitest'
import 'dep'
test('dep', () => {})`,
  }
  const { stderr } = await runInlineTests(structure)
  expect(getHints(stderr)).toEqual([
    `Hint: Node.js can't load "dep" without Vite. Set \`server.deps.inline: ['dep']\`, and add the packages that import it if the error doesn't go away: https://vitest.dev/guide/common-errors#package-fails-to-load-in-vitest-but-works-in-your-app`,
  ])

  const fixed = await runInlineTests(structure, { server: { deps: { inline: ['dep'] } } })
  expect(fixed.stderr).toBe('')
})

test('does not suggest to inline a package if its file does not exist', async () => {
  const { stderr } = await runInlineTests({
    'node_modules/dep/package.json': JSON.stringify({
      name: 'dep',
      type: 'module',
      main: 'index.js',
    }),
    'node_modules/dep/index.js': `import './unknown'`,
    'dep.test.js': `import 'dep'`,
  })
  expect(stderr).toContain('Cannot find module')
  expect(getHints(stderr)).toEqual([])
})

test('suggests the setup file for jest-dom matchers', async () => {
  const { stderr } = await runInlineTests({
    'matcher.test.js': `
import { expect, test } from 'vitest'
test('jest-dom', () => expect({}).toBeInTheDocument())
test('unknown', () => expect({}).toBeUnknown())`,
  })
  expect(stderr).toContain('Invalid Chai property: toBeUnknown')
  expect(getHints(stderr)).toMatchInlineSnapshot(`
    [
      "Hint: \`toBeInTheDocument\` is defined by "@testing-library/jest-dom". Import "@testing-library/jest-dom/vitest" in a file from \`setupFiles\`.",
    ]
  `)
})

test.each(['forks', 'threads', 'vmThreads'] as const)(
  'mentions pending fake timers if the test times out in %s',
  async (pool) => {
    const { stderr } = await runInlineTests(
      {
        'timers.test.js': `
import { afterEach, test, vi } from 'vitest'
afterEach(() => { vi.useRealTimers() })
test('pending', async () => {
  vi.useFakeTimers()
  await new Promise((resolve) => setTimeout(resolve, 10))
})
test('no pending timers', async () => {
  vi.useFakeTimers()
  await new Promise(() => {})
})
test('real timers', async () => {
  await new Promise((resolve) => setTimeout(resolve, 10_000))
})`,
      },
      { pool, testTimeout: 100 },
    )
    expect(stderr.match(/Test timed out in 100ms/g)).toHaveLength(3)
    expect(stderr).not.toContain('VITEST_PENDING_FAKE_TIMERS')
    expect(getHints(stderr)).toEqual([
      'Hint: 1 fake timer is waiting to run. Use `await vi.runAllTimersAsync()` or `await vi.advanceTimersByTimeAsync(ms)`, or real timers.',
    ])
  },
)

const mockStructure = (mock: string) => ({
  'src/api.js': `export const load = () => 'real'`,
  'src/cart.js': `import { load } from './api'\nexport const cart = () => load()`,
  'cart.test.js': `
import { expect, test, vi } from 'vitest'
import { cart } from './src/cart'
${mock}
test('first', () => expect(cart()).toBe('mocked'))
test('second', () => expect(cart() + 1).toBe('mocked'))`,
})

test('suggests the path of a mock that does not match any file', async () => {
  const similar = await runInlineTests(mockStructure(`vi.mock('./api')`))
  // both tests fail, but the hint is about the file
  expect(getHints(similar.stderr)).toMatchInlineSnapshot(`
    [
      "Hint: vi.mock('./api') at cart.test.js:4 does not match any file. Did you mean \`vi.mock(import('./src/api'))\`? With \`import()\`, TypeScript reports wrong paths.",
    ]
  `)

  const extension = await runInlineTests(mockStructure(`vi.mock(import('./api.js'), () => ({}))`))
  expect(getHints(extension.stderr)).toMatchInlineSnapshot(`
    [
      "Hint: vi.mock(import('./api.js')) at cart.test.js:4 does not match any file. Did you mean \`vi.mock(import('./src/api.js'))\`?",
    ]
  `)

  const unknown = await runInlineTests(mockStructure(`vi.mock('./unknown', () => ({}))`))
  expect(getHints(unknown.stderr)).toMatchInlineSnapshot(`
    [
      "Hint: vi.mock('./unknown') at cart.test.js:4 does not match any file. Use \`vi.mock(import('./path'))\`, so TypeScript reports wrong paths.",
    ]
  `)
})

test('does not show a mock hint if the path is correct or the test passes', async () => {
  const correct = await runInlineTests(
    mockStructure(`vi.mock('./src/api', () => ({ load: () => 'other' }))`),
  )
  expect(correct.stderr).toContain(`expected 'other' to be 'mocked'`)
  expect(getHints(correct.stderr)).toEqual([])

  const dependency = await runInlineTests(mockStructure(`vi.mock('not-installed', () => ({}))`))
  expect(getHints(dependency.stderr)).toEqual([])

  const passed = await runInlineTests({
    'passed.test.js': `
import { test, vi } from 'vitest'
vi.mock('./unknown', () => ({}))
test('passes', () => {})`,
  })
  expect(passed.stderr).toBe('')
})

test('does not show a hint for other undefined variables', async () => {
  const { stderr } = await runInlineTests({
    'other.test.js': `
import { test } from 'vitest'
test('uses an unknown variable', () => {
  unknown()
})`,
  })
  expect(stderr).toContain('ReferenceError: unknown is not defined')
  expect(getHints(stderr)).toEqual([])
})

test('suggests related tests if the filter is a source file', async () => {
  const root = `${process.cwd()}/vitest-test-error-hints-${process.pid}`
  useFS(root, {
    'src/source.js': `export const value = 1`,
    'source.test.js': `import './src/source'`,
  })
  const cwd = { nodeOptions: { cwd: root } }

  const source = await runVitestCli(cwd, 'run', 'src/source.js')
  expect(source.exitCode).toBe(1)
  expect(getHints(source.stderr)).toMatchInlineSnapshot(`
    [
      "Hint: src/source.js is not a test file. To run the tests that import it, use \`vitest related src/source.js --run\`.",
    ]
  `)

  const unknown = await runVitestCli(cwd, 'run', 'src/unknown')
  expect(unknown.exitCode).toBe(1)
  expect(getHints(unknown.stderr)).toEqual([])
})
