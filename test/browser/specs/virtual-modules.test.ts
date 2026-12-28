import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { expect, onTestFinished, test } from 'vitest'
import { useTmpFS } from '../../test-utils'
import { instances, provider, runBrowserTests, runInlineBrowserTests } from './utils'

test('resolves mocks relative to the helper file that calls "vi"', async () => {
  const { stderr, errorTree } = await runInlineBrowserTests({
    'src/dep.ts': `export const getValue = () => 'actual'`,
    'src/helper.ts': `
      import { vi } from 'vitest'
      // WebKit removes a function from the stack trace if it returns the call directly
      export async function importActualDep() {
        const dep = await vi.importActual('./dep')
        return dep
      }
      export async function importMockedDep() {
        const dep = await vi.importMock('./dep')
        return dep
      }
      export function mockDep() {
        vi.doMock('./dep', () => ({ getValue: () => 'factory' }))
        return true
      }
    `,
    'test/import.test.ts': `
      import { expect, test } from 'vitest'
      import { importActualDep, importMockedDep } from '../src/helper'
      test('importActual', async () => {
        const { getValue } = await importActualDep()
        expect(getValue()).toBe('actual')
      })
      test('importMock', async () => {
        const { getValue } = await importMockedDep()
        expect(getValue()).toBe(undefined)
      })
    `,
    'test/do-mock.test.ts': `
      import { expect, test } from 'vitest'
      import { mockDep } from '../src/helper'
      test('doMock', async () => {
        mockDep()
        const { getValue } = await import('../src/dep')
        expect(getValue()).toBe('factory')
      })
    `,
  })

  expect(stderr).toBe('')
  for (const { browser } of instances) {
    expect(errorTree({ project: true })[browser]).toMatchInlineSnapshot(`
      {
        "test/do-mock.test.ts": {
          "doMock": "passed",
        },
        "test/import.test.ts": {
          "importActual": "passed",
          "importMock": "passed",
        },
      }
    `)
  }
})

test('loads snapshot serializers from files and packages', async () => {
  const createSerializer = (name: string) => `
    export default {
      test: value => value?.type === '${name}',
      serialize: () => '${name} serializer',
    }
  `
  const { stderr, errorTree } = await runInlineBrowserTests(
    {
      'serializer.ts': createSerializer('file'),
      'node_modules/test-serializer/package.json': JSON.stringify({
        name: 'test-serializer',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/test-serializer/index.js': createSerializer('package'),
      'basic.test.ts': `
        import { expect, test } from 'vitest'
        test('uses the serializers', () => {
          expect({ type: 'file' }).toMatchInlineSnapshot('file serializer')
          expect({ type: 'package' }).toMatchInlineSnapshot('package serializer')
        })
      `,
    },
    { snapshotSerializers: ['./serializer.ts', 'test-serializer'] },
  )

  expect(stderr).toBe('')
  for (const { browser } of instances) {
    expect(errorTree({ project: true })[browser]).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "uses the serializers": "passed",
        },
      }
    `)
  }
})

test('loads test and setup files from outside of the root', async () => {
  const { root } = useTmpFS({
    'project/vitest.config.js': 'export default {}',
    'shared/setup.ts': `globalThis.setupFile = 'loaded'`,
    'shared/dep.ts': `export const value = 'actual'`,
    'shared/outside.test.ts': `
      import { expect, test, vi } from 'vitest'
      import { value } from './dep'
      vi.mock('./dep', () => ({ value: 'mocked' }))
      test('runs the setup file', () => {
        expect(globalThis.setupFile).toBe('loaded')
      })
      test('mocks a dependency', async () => {
        expect(value).toBe('mocked')
        expect(await vi.importActual('./dep')).toMatchObject({ value: 'actual' })
      })
    `,
  })
  const { stderr, errorTree } = await runBrowserTests({
    root: join(root, 'project'),
    dir: join(root, 'shared'),
    setupFiles: [join(root, 'shared/setup.ts')],
    browser: { enabled: true, provider, instances },
  })

  expect(stderr).toBe('')
  for (const { browser } of instances) {
    expect(errorTree({ project: true })[browser]).toMatchInlineSnapshot(`
      {
        "../shared/outside.test.ts": {
          "mocks a dependency": "passed",
          "runs the setup file": "passed",
        },
      }
    `)
  }
})

test('loads orchestrator scripts from files and packages', async () => {
  const { stderr, errorTree } = await runInlineBrowserTests(
    {
      'script.ts': `globalThis.fileScript = 'loaded' as string`,
      'node_modules/test-script/package.json': JSON.stringify({
        name: 'test-script',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/test-script/index.js': `globalThis.packageScript = 'loaded'`,
      'basic.test.ts': `
        import { expect, test } from 'vitest'
        test('runs the scripts', () => {
          expect(window.parent.fileScript).toBe('loaded')
          expect(window.parent.packageScript).toBe('loaded')
        })
      `,
    },
    {
      browser: {
        orchestratorScripts: [{ src: '/script.ts' }, { src: 'test-script' }],
      },
      $viteConfig: { optimizeDeps: { include: ['test-script'] } },
    },
  )

  expect(stderr).toBe('')
  for (const { browser } of instances) {
    expect(errorTree({ project: true })[browser]).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "runs the scripts": "passed",
        },
      }
    `)
  }
})

test('names the test file that cannot be loaded', async () => {
  const { results } = await runInlineBrowserTests(
    {
      'throws.test.ts': `
        import { test } from 'vitest'
        throw new Error('thrown by the test file')
      `,
      'missing.test.ts': `
        import './missing'
      `,
    },
    { browser: { instances: [instances[0]] } },
  )

  const errors = results
    .flatMap((module) => module.errors())
    .map(({ message, cause }) => [message, cause?.message].map(removeEnvironment))
    .sort()
  expect(errors).toMatchInlineSnapshot(`
    [
      [
        "Failed to import test file /<directory>/missing.test.ts",
        "Failed to fetch dynamically imported module: http://localhost:<port>/<directory>/missing.test.ts?browserv=<version>",
      ],
      [
        "Failed to import test file /<directory>/throws.test.ts",
        "thrown by the test file",
      ],
    ]
  `)
})

test('does not load files that "server.fs" denies', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'vitest-virtual-modules-'))
  onTestFinished(() => rmSync(outside, { recursive: true, force: true }))
  const file = join(outside, 'secret.js')
  writeFileSync(file, `export const secret = 'secret'`)

  const run = (allow: string[]) =>
    runInlineBrowserTests(
      {
        'basic.test.ts': `
          import { expect, test } from 'vitest'
          test('imports the file', async () => {
            const id = encodeURIComponent(${JSON.stringify(file)})
            const url = '/__vitest_module__/import.js?id=' + id
            const { module } = await import(/* @vite-ignore */ url)
            expect(module.secret).toBe('secret')
          })
        `,
      },
      {
        browser: { instances: [instances[0]] },
        $viteConfig: { server: { fs: { allow } } },
      },
    )

  const allowed = await run([outside])
  expect(allowed.errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "imports the file": "passed",
      },
    }
  `)

  const denied = await run([])
  const [error] = denied.results[0].children.array()[0].result().errors ?? []
  expect(removeEnvironment(error.message)).toMatchInlineSnapshot(
    `"Failed to fetch dynamically imported module: http://localhost:<port>/<directory>/secret.js"`,
  )
})

function removeEnvironment(message: string) {
  return message
    .replace(/localhost:\d+/, 'localhost:<port>')
    .replace(/browserv=\d+/, 'browserv=<version>')
    .replace(/(?<= |<port>|@fs)\/\S*\/(?=[\w.]+\.[jt]s)/, '/<directory>/')
}
