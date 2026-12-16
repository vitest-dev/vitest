import type { RunVitestConfig } from '#test-utils'
import { existsSync } from 'node:fs'
import module from 'node:module'
import { describe, expect, test } from 'vitest'
import { runInlineTests, runVitest } from '#test-utils'

const esmPackage = JSON.stringify({ type: 'module', exports: './index.js' })
const cjsPackage = JSON.stringify({ main: './index.js' })
const dependencies = {
  'node_modules/esm-dep/package.json': esmPackage,
  'node_modules/esm-dep/index.js': `export { HTMLElement } from 'happy-dom'`,
  'node_modules/cjs-dep/package.json': cjsPackage,
  'node_modules/cjs-dep/index.js': `
exports.HTMLElement = require('happy-dom').HTMLElement
exports.name = require('happy-dom/package.json').name
`,
  'node_modules/path-dep/package.json': esmPackage,
  'node_modules/path-dep/index.js': `
const entry = new URL('./lib/index.js', import.meta.resolve('happy-dom/package.json'))
export const { HTMLElement } = await import(entry.href)
`,
}

function happyDomConfig(experimental: RunVitestConfig['experimental'] = {}) {
  return {
    environment: 'happy-dom',
    experimental: { preBundleEnvironment: true, ...experimental },
  }
}

// Check the code that actually dispatches events, independent of the test's imports.
const probe = `
function loadedHappyDom() {
  const { prepareStackTrace, stackTraceLimit } = Error
  let files = []
  Error.stackTraceLimit = 50
  Error.prepareStackTrace = (_, callSites) =>
    callSites.map(callSite => (callSite.getFileName() ?? '').replaceAll('\\\\', '/'))
  try {
    const element = document.createElement('div')
    element.addEventListener('probe', () => {
      files = new Error().stack
    })
    element.dispatchEvent(new window.Event('probe'))
  } finally {
    Error.prepareStackTrace = prepareStackTrace
    Error.stackTraceLimit = stackTraceLimit
  }
  const bundle = globalThis.__vitest_worker__.config.experimental.preBundledHappyDom
  if (bundle && files.some(file => file.endsWith(bundle.file))) {
    return 'bundle'
  }
  if (files.some(file => file.includes('/node_modules/happy-dom/'))) {
    return 'package'
  }
  return files.join('\\n')
}
`

// Inlining path-dep resolves happy-dom's 'url' import to the npm package in this repo.
const createIdentityTest = ({ inline = false } = {}) => `
import * as happyDom from 'happy-dom'
import * as esmDep from 'esm-dep'
import * as cjsDep from 'cjs-dep'
${inline ? '' : `import * as pathDep from 'path-dep'`}
import { expect, test, vi } from 'vitest'
${probe}

test('the environment loads the expected happy-dom', () => {
  expect(loadedHappyDom()).toBe(process.env.EXPECTED_HAPPY_DOM)
})

test('the test file, the dependencies, and the environment share one happy-dom', () => {
  const element = document.createElement('div')
  expect(element).toBeInstanceOf(happyDom.HTMLElement)
  expect(element).toBeInstanceOf(esmDep.HTMLElement)
  expect(element).toBeInstanceOf(cjsDep.HTMLElement)
  ${inline ? '' : 'expect(element).toBeInstanceOf(pathDep.HTMLElement)'}
  expect(cjsDep.name).toBe('happy-dom')
})

test('classes keep their names', () => {
  expect(Object.prototype.toString.call(document)).toBe('[object HTMLDocument]')
  expect(document.constructor.name).toBe('HTMLDocument')

  const target = new window.EventTarget()
  target.onprobe = vi.fn()
  target.dispatchEvent(new window.Event('probe'))
  expect(target.onprobe).not.toHaveBeenCalled()

  document.body.innerHTML = '<p>text</p>'
  expect(document.body.firstChild).toMatchInlineSnapshot(\`
    <p>
      text
    </p>
  \`)
})
`
const identityTest = createIdentityTest()

const identityTree = {
  'the environment loads the expected happy-dom': 'passed',
  'the test file, the dependencies, and the environment share one happy-dom': 'passed',
  'classes keep their names': 'passed',
}

test('a directory named like the optimizer cache still gets Vite transforms', async () => {
  const { stderr, testTree } = await runInlineTests({
    'deps___vitest_happy_dom__/source.js': `export const mode = import.meta.env.MODE`,
    'basic.test.js': `
import { expect, test } from 'vitest'
import { mode } from './deps___vitest_happy_dom__/source.js'
test('mode', () => expect(mode).toBe('test'))
`,
  })

  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.js': { mode: 'passed' } })
})

describe.runIf(module.registerHooks)('supported', () => {
  test.for([true, false])(
    'preserves a nested happy-dom installation with viteModuleRunner: %s',
    async (viteModuleRunner) => {
      const { stderr, testTree } = await runInlineTests(
        {
          'nested/node_modules/happy-dom/package.json': JSON.stringify({
            name: 'happy-dom',
            version: '1.0.0',
            main: './index.js',
          }),
          'nested/node_modules/happy-dom/index.js': `exports.version = require('./package.json').version`,
          'nested/node_modules/happy-dom/inner.js': `module.exports = require('./index.js').version`,
          'nested/node_modules/consumer/package.json': cjsPackage,
          'nested/node_modules/consumer/index.js': `exports.version = require('happy-dom').version`,
          'nested/basic.test.js': `
import { expect, test } from 'vitest'
import * as nested from 'happy-dom'
import { version } from 'consumer'

test('direct import', () => expect(nested.version).toBe('1.0.0'))
test('dependency', () => expect(version).toBe('1.0.0'))
test('inner file', async () => expect((await import('happy-dom/inner.js')).default).toBe('1.0.0'))
`,
        },
        happyDomConfig({ viteModuleRunner }),
      )

      expect(stderr).toBe('')
      expect(testTree()).toEqual({
        'nested/basic.test.js': {
          'direct import': 'passed',
          dependency: 'passed',
          'inner file': 'passed',
        },
      })
    },
  )

  test.for([
    { name: 'forks', pool: 'forks' },
    { name: 'threads', pool: 'threads' },
    { name: 'forks without the module runner', pool: 'forks', viteModuleRunner: false },
    { name: 'threads without the module runner', pool: 'threads', viteModuleRunner: false },
    { name: 'forks without isolation', pool: 'forks', isolate: false },
    { name: 'threads without isolation', pool: 'threads', isolate: false },
    { name: 'inlined dependencies', inline: true },
    { name: 'client optimizer includes happy-dom', optimize: true },
    { name: 'disabled', enabled: false },
    { name: 'disabled without the module runner', enabled: false, viteModuleRunner: false },
  ])('$name', async ({ pool, viteModuleRunner, isolate, inline, optimize, enabled = true }) => {
    const code = createIdentityTest({ inline })
    const { stderr, testTree } = await runInlineTests(
      { ...dependencies, 'first.test.js': code, 'second.test.js': code },
      {
        ...happyDomConfig({ preBundleEnvironment: enabled, viteModuleRunner }),
        pool,
        isolate,
        env: { EXPECTED_HAPPY_DOM: enabled ? 'bundle' : 'package' },
        server: inline ? { deps: { inline: true } } : undefined,
        deps: optimize
          ? { optimizer: { client: { enabled: true, include: ['happy-dom', 'flatted'] } } }
          : undefined,
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'first.test.js': identityTree, 'second.test.js': identityTree })
  })

  test.for([false, true])('respects dual package exports (linked: %s)', async (linked) => {
    const dir = linked ? 'local' : 'node_modules/happy-dom'
    const { stderr, testTree } = await runInlineTests({
      [`${dir}/package.json`]: JSON.stringify({
        name: 'happy-dom',
        type: 'module',
        exports: {
          '.': { import: './entry.js', require: './entry.cjs' },
          './inner.js': './inner.js',
        },
      }),
      [`${dir}/entry.js`]: `export class HTMLElement {}`,
      [`${dir}/entry.cjs`]: `exports.HTMLElement = class HTMLElement {}`,
      [`${dir}/inner.js`]: `export const symbol = Symbol()`,
      'node_modules/consumer/package.json': cjsPackage,
      'node_modules/consumer/index.js': `module.exports = require('happy-dom')`,
      'basic.test.js': `
import { expect, test } from 'vitest'
import { HTMLElement } from 'happy-dom'
import consumer from 'consumer'

test('public entries share a class', () => expect(consumer.HTMLElement).toBe(HTMLElement))
`,
      'inner.test.js': `import 'happy-dom/inner.js'`,
      'vitest.config.js': `
import { symlinkSync } from 'node:fs'
if (${linked}) {
  symlinkSync(new URL('./local', import.meta.url), new URL('./node_modules/happy-dom', import.meta.url), 'junction')
}
export default { test: { experimental: { preBundleEnvironment: true } } }
`,
    })

    expect(testTree()['basic.test.js']).toEqual({ 'public entries share a class': 'passed' })
    expect(stderr).toMatch(/Cannot import "happy-dom\/inner.js"/)
  })

  test.runIf(existsSync(import.meta.filename.toUpperCase()))(
    'matches paths when the root has different casing',
    async () => {
      const config = {
        ...happyDomConfig(),
        server: { deps: { inline: true } },
      } satisfies RunVitestConfig
      const first = await runInlineTests(
        {
          'basic.test.js': `
import { createRequire } from 'node:module'
import { expect, test } from 'vitest'
import { HTMLElement } from 'happy-dom'

const require = createRequire(import.meta.filename.toUpperCase())
test('identity', () => {
  expect(document.body).toBeInstanceOf(HTMLElement)
  expect(document.body).toBeInstanceOf(require('happy-dom').HTMLElement)
})
test('inner file', () => {
  expect(() => require('happy-dom/lib/PropertySymbol.js')).toThrow(/Cannot import/)
})
`,
        },
        config,
      )
      expect(first.stderr).toBe('')
      const { stderr, testTree } = await runVitest({
        ...config,
        root: first.root.toUpperCase(),
      })
      expect(stderr).toBe('')
      expect(testTree()).toEqual({
        'basic.test.js': { identity: 'passed', 'inner file': 'passed' },
      })
    },
  )

  test('externalizes the bundle in global setup when only child projects run', async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        'setup.js': `
import { createRequire } from 'node:module'
import { HTMLElement } from 'happy-dom'

export default function setup(project) {
  const bundle = project.serializedConfig.experimental.preBundledHappyDom
  project.provide('same', createRequire(import.meta.url)(bundle.file).HTMLElement === HTMLElement)
}`,
        'basic.test.js': `
import { expect, inject, test } from 'vitest'
test('identity', () => expect(inject('same')).toBe(true))
`,
      },
      {
        globalSetup: './setup.js',
        server: { deps: { inline: true } },
        experimental: { preBundleEnvironment: true },
        projects: [{ test: { name: 'child' } }],
      },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.js': { identity: 'passed' } })
  })

  test('a file with the happy-dom environment comment uses the bundle', async () => {
    const { stderr, testTree } = await runInlineTests(
      { ...dependencies, 'basic.test.js': `// @vitest-environment happy-dom\n${identityTest}` },
      {
        environment: 'node',
        env: { EXPECTED_HAPPY_DOM: 'bundle' },
        experimental: { preBundleEnvironment: true },
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.js': identityTree })
  })

  test.for([
    { root: undefined, project: true, expected: 'bundle' },
    { root: true, project: undefined, expected: 'bundle' },
    { root: true, project: false, expected: 'package' },
  ])(
    'an inline project with $project in a config with $root',
    async ({ root, project, expected }) => {
      const { stderr, testTree } = await runInlineTests(
        { ...dependencies, 'project/basic.test.js': identityTest },
        {
          experimental: { preBundleEnvironment: root },
          projects: [
            {
              test: {
                name: 'project',
                include: ['project/*.test.js'],
                environment: 'happy-dom',
                env: { EXPECTED_HAPPY_DOM: expected },
                experimental: { preBundleEnvironment: project },
              },
            },
          ],
        },
      )

      expect(stderr).toBe('')
      expect(testTree()).toEqual({ 'project/basic.test.js': identityTree })
    },
  )

  test('a project config file enables the option', async () => {
    const { stderr, testTree } = await runInlineTests({
      ...dependencies,
      'project/basic.test.js': identityTest,
      'project/vitest.config.js': {
        test: { ...happyDomConfig(), env: { EXPECTED_HAPPY_DOM: 'bundle' } },
      },
      'vitest.config.js': { test: { projects: ['project'] } },
    })

    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.js': identityTree })
  })

  test('an injected project uses the bundle even with inline dependencies', async () => {
    const injected = {
      ...happyDomConfig(),
      name: 'injected',
      include: ['nested/*.test.js'],
      env: { EXPECTED_HAPPY_DOM: 'bundle' },
      server: { deps: { inline: true } },
    } satisfies RunVitestConfig
    const { stderr, testTree } = await runInlineTests(
      { ...dependencies, 'nested/basic.test.js': createIdentityTest({ inline: true }) },
      {
        include: [],
        $viteConfig: {
          plugins: [
            {
              name: 'inject',
              async configureVitest({ injectTestProjects }) {
                await injectTestProjects({ test: injected })
              },
            },
          ],
        },
      },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'nested/basic.test.js': identityTree })
  })

  test('a cached test file does not keep the bundle after the option is disabled', async () => {
    const config = (enabled: boolean) => ({
      ...happyDomConfig({ preBundleEnvironment: enabled }),
      env: { EXPECTED_HAPPY_DOM: enabled ? 'bundle' : 'package' },
      fsModuleCache: true,
      fsModuleCachePath: './node_modules/.test-module-cache',
    })
    const first = await runInlineTests(
      { ...dependencies, 'basic.test.js': identityTest },
      config(true),
    )
    expect(first.stderr).toBe('')
    expect(first.testTree()).toEqual({ 'basic.test.js': identityTree })

    const second = await runVitest({ root: first.fs.root, ...config(false) })
    expect(second.stderr).toBe('')
    expect(second.testTree()).toEqual({ 'basic.test.js': identityTree })
  })

  test.for([true, false])(
    'vi.mock replaces happy-dom with viteModuleRunner: %s',
    async (viteModuleRunner) => {
      const { stderr, testTree } = await runInlineTests(
        {
          'basic.test.js': `
import { expect, test, vi } from 'vitest'
import { Window } from 'happy-dom'

vi.mock('happy-dom', () => ({ Window: 'mocked' }))

test('mocked', () => {
  expect(Window).toBe('mocked')
  expect(document.constructor.name).toBe('HTMLDocument')
})
`,
        },
        happyDomConfig({ viteModuleRunner }),
      )

      expect(stderr).toBe('')
      expect(testTree()).toEqual({ 'basic.test.js': { mocked: 'passed' } })
    },
  )

  test('vmForks loads happy-dom from the bundle', async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        'basic.test.js': `
import { expect, test } from 'vitest'
${probe}

test('the environment loads the bundle', () => {
  expect(loadedHappyDom()).toBe('bundle')
})
`,
      },
      { ...happyDomConfig(), pool: 'vmForks' },
    )

    expect(stderr).toBe('')
    expect(testTree()).toEqual({
      'basic.test.js': { 'the environment loads the bundle': 'passed' },
    })
  })

  test('an import of an inner happy-dom file fails', async () => {
    const inner = 'happy-dom/lib/PropertySymbol.js'
    const { errorTree } = await runInlineTests(
      {
        'node_modules/inner-dep/package.json': esmPackage,
        'node_modules/inner-dep/index.js': `export * from '${inner}'`,
        'node_modules/inner-cjs-dep/package.json': cjsPackage,
        'node_modules/inner-cjs-dep/index.js': `module.exports = require('${inner}')`,
        'test-file.test.js': `import '${inner}'`,
        'esm-dependency.test.js': `import 'inner-dep'`,
        'cjs-dependency.test.js': `import 'inner-cjs-dep'`,
      },
      {
        ...happyDomConfig(),
        deps: { optimizer: { client: { enabled: true, include: [inner] } } },
      },
    )

    const failure = {
      __module_errors__: [
        `Cannot import "${inner}" when \`experimental.preBundleEnvironment\` is enabled. The environment uses a bundled copy of happy-dom, so this file would be a second copy. Import from "happy-dom" instead, or disable the option.`,
      ],
    }
    expect(errorTree()).toEqual({
      'test-file.test.js': failure,
      'esm-dependency.test.js': failure,
      'cjs-dependency.test.js': failure,
    })
  })
})

describe.runIf(!module.registerHooks)('unsupported', () => {
  test('prints a warning and loads happy-dom without the bundle', async () => {
    const { stderr, testTree } = await runInlineTests(
      { ...dependencies, 'basic.test.js': identityTest },
      { ...happyDomConfig(), env: { EXPECTED_HAPPY_DOM: 'package' } },
    )

    expect(stderr).toMatch(
      `\`experimental.preBundleEnvironment\` needs "module.registerHooks", which Node.js 22.15 and later support. Vitest loads happy-dom without the bundle in Node.js ${process.version}.`,
    )
    expect(testTree()).toEqual({ 'basic.test.js': identityTree })
  })
})
