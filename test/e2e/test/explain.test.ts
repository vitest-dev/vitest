import type { TestFsStructure } from '#test-utils'
import { existsSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { replaceRoot, runInlineTests, runVitestCli, useFS } from '#test-utils'

const parts = Array.from({ length: 12 }, (_, index) => index)

const uiStructure: TestFsStructure = {
  ...Object.fromEntries(
    parts.map((index) => [`./src/ui/part${index}.ts`, `export const part${index} = ${index}`]),
  ),
  './src/ui/index.ts': [
    `export { formatPrice } from './format'`,
    ...parts.map((index) => `export * from './part${index}'`),
  ].join('\n'),
  './src/ui/format.ts': `export const formatPrice = (price: number) => String(price)`,
}

const cartStructure: TestFsStructure = {
  ...uiStructure,
  './src/types.ts': `export interface Item {}`,
  './src/theme.ts': `export const theme = 'dark'`,
  './src/api/index.ts': `export * from './client'`,
  './src/api/client.ts': `export const load = () => 1`,
  './src/total.ts': `
import { cart } from './cart'
export const total = () => (cart ? 1 : 2)`,
  './src/cart.ts': `
import type { Item } from './types'
import { existsSync } from 'node:fs'
import { load } from './api/client'
import './theme'
import { total } from './total'
import { formatPrice } from './ui'
export const cart = (item: Item) => formatPrice(load() + total())
export const lazy = () => import('./ui/format')
export { existsSync }`,
  './src/cart.test.ts': `
import { expect, test, vi } from 'vitest'
import { cart } from './cart'

vi.mock('./api')
vi.mock('./missing')
vi.mock('./total', () => ({ total: () => 1 }))

test('cart', () => {
  expect(cart({})).toBe('2')
})`,
  './setup.ts': `import './src/theme'`,
  './vitest.config.js': { test: { setupFiles: ['./setup.ts'] } },
}

let id = 0

async function explain(structure: TestFsStructure, ...args: string[]) {
  const root = `${process.cwd()}/vitest-test-explain-${process.pid}-${id++}`
  useFS(root, structure)
  const { stdout, stderr, exitCode } = await runVitestCli(
    { nodeOptions: { cwd: root } },
    'explain',
    ...args,
  )
  return { root, exitCode, stderr, stdout: replaceRoot(stdout, root).trim() }
}

test('explains a test file', async () => {
  const { stdout, stderr, exitCode } = await explain(cartStructure, 'src/cart.test.ts')
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(stdout).toMatchInlineSnapshot(`
    "src/cart.test.ts
    test file

    inlined · vite environment "ssr"
    loads 18 modules: 17 inlined, 1 external · setup files load 2 modules

    Findings
    1. [mock-unused] vi.mock('./api') at src/cart.test.ts:5 has no effect
       It resolves to src/api/index.ts, which no loaded module imports with a static path.
       src/api/client.ts from the same directory is loaded by src/cart.ts:4.

    2. [mock-unresolved] vi.mock('./missing') at src/cart.test.ts:6 does not resolve to a file
       The path is relative to the file that calls \`vi.mock\`.

    3. [barrel-import] src/ui/index.ts loads 13 modules that nothing else needs
       1 export used by src/cart.ts:7: formatPrice.
       Check that the skipped modules have no side effects you rely on.
       Try: import formatPrice from src/ui/format.ts

    Imports                     loads  only here  resolved to
    src/cart.test.ts:3  ./cart     18         17  src/cart.ts
    "only here": modules that are not loaded if you remove the import"
  `)
})

test('explains a source file', async () => {
  const { stdout, stderr } = await explain(cartStructure, 'src/cart.ts')
  expect(stderr).toBe('')
  expect(stdout).toMatchInlineSnapshot(`
    "src/cart.ts
    source file

    inlined · vite environment "ssr"
    loads 18 modules: 17 inlined, 1 external · setup files load 2 modules

    Findings
    1. [circular-import] src/cart.ts imports itself through other modules
       src/cart.ts → src/total.ts → src/cart.ts
       Exports can be undefined while the modules are evaluated.

    2. [barrel-import] src/ui/index.ts loads 13 modules that nothing else needs
       1 export used by src/cart.ts:7: formatPrice.
       Check that the skipped modules have no side effects you rely on.
       Try: import formatPrice from src/ui/format.ts

    Imports                      loads  only here  resolved to
    src/cart.ts:6  ./total          18          1  src/total.ts
    src/cart.ts:7  ./ui             14         13  src/ui/index.ts
    src/cart.ts:3  node:fs           1          1  node:fs (external)
    src/cart.ts:4  ./api/client      1          1  src/api/client.ts
    src/cart.ts:5  ./theme           1          0  src/theme.ts (already loaded by setup files)
    src/cart.ts:9  ./ui/format       1          0  src/ui/format.ts (dynamic)
    "only here": modules that are not loaded if you remove the import"
  `)
})

test('explains several files and reports a missing one', async () => {
  const { stdout, stderr, exitCode } = await explain(
    {
      ...uiStructure,
      './a.ts': `export { formatPrice as a } from './src/ui'`,
      './b.ts': `import { formatPrice } from './src/ui'\nexport const b = formatPrice(1)`,
    },
    'a.ts',
    'b.ts',
    'missing.ts',
  )
  expect(stderr).toBe('')
  expect(exitCode).toBe(1)
  expect(stdout).toMatchInlineSnapshot(`
    "3 files

    Shared findings
    - [barrel-import] src/ui/index.ts loads 13 modules that nothing else needs
      in 2 of 3 files: a.ts, b.ts

    ══ a.ts ══
    source file

    inlined · vite environment "ssr"
    loads 14 modules: 14 inlined, 0 external

    Findings
    1. [barrel-import] src/ui/index.ts loads 13 modules that nothing else needs
       1 export used by a.ts:1: formatPrice.
       Check that the skipped modules have no side effects you rely on.
       Try: import formatPrice from src/ui/format.ts

    Imports            loads  only here  resolved to
    a.ts:1   ./src/ui     14         14  src/ui/index.ts
    "only here": modules that are not loaded if you remove the import

    ══ b.ts ══
    source file

    inlined · vite environment "ssr"
    loads 14 modules: 14 inlined, 0 external

    Findings
    1. [barrel-import] src/ui/index.ts loads 13 modules that nothing else needs
       1 export used by b.ts:1: formatPrice.
       Check that the skipped modules have no side effects you rely on.
       Try: import formatPrice from src/ui/format.ts

    Imports            loads  only here  resolved to
    b.ts:1   ./src/ui     14         14  src/ui/index.ts
    "only here": modules that are not loaded if you remove the import

    ══ missing.ts ══
    Error: The file does not exist."
  `)
})

test('reports every project separately', async () => {
  const { stdout, stderr } = await explain(
    {
      './index.ts': `import 'virtual'\nexport const value = 1`,
      './server.ts': `export {}`,
      './client.ts': `import './server'`,
      './vitest.config.js': `
import { fileURLToPath } from 'node:url'
const file = (name) => fileURLToPath(new URL(name, import.meta.url))
export default {
  test: {
    projects: [
      { resolve: { alias: { virtual: file('./server.ts') } }, test: { name: 'node' } },
      { resolve: { alias: { virtual: file('./client.ts') } }, test: { name: 'dom', environment: 'happy-dom' } },
    ],
  },
}`,
    },
    'index.ts',
  )
  expect(stderr).toBe('')
  expect(stdout).toMatchInlineSnapshot(`
    "index.ts
    source file · 2 projects: node, dom

    ── node (ssr) ──
    inlined
    loads 1 module: 1 inlined, 0 external

    No findings

    Imports              loads  only here  resolved to
    index.ts:1  virtual      1          1  server.ts
    "only here": modules that are not loaded if you remove the import

    ── dom (client) ──
    inlined
    loads 2 modules: 2 inlined, 0 external

    No findings

    Imports              loads  only here  resolved to
    index.ts:1  virtual      2          2  client.ts
    "only here": modules that are not loaded if you remove the import"
  `)
})

test('limits a source file to the projects with recorded tests', async () => {
  const config = {
    test: {
      experimental: { recordDependencies: true },
      projects: [
        { extends: true, test: { name: 'used', include: ['used.test.ts'] } },
        { extends: true, test: { name: 'unused', include: ['unused.test.ts'] } },
      ],
    },
  }
  const { fs, stderr } = await runInlineTests(
    {
      './source.ts': `export const value = 1`,
      './used.test.ts': `
import { expect, test } from 'vitest'
import { value } from './source'
test('used', () => expect(value).toBe(1))`,
      './unused.test.ts': `
import { test } from 'vitest'
test('unused', () => {})`,
      './vitest.config.js': config,
    },
    { cache: undefined },
  )
  expect(stderr).toBe('')

  const result = await runVitestCli({ nodeOptions: { cwd: fs.root } }, 'explain', 'source.ts')
  expect(result.stderr).toBe('')
  expect(result.stdout.trim()).toMatchInlineSnapshot(`
    "source.ts
    source file · only projects with recorded tests that load it

    inlined · project "used" · vite environment "ssr" · loaded by 1 recorded test file
    loads 0 modules: 0 inlined, 0 external

    No findings"
  `)
})

test('--why prints the import chain', async () => {
  const loaded = await explain(cartStructure, 'src/cart.test.ts', '--why', 'src/ui/part3.ts')
  expect(loaded.stdout).toMatchInlineSnapshot(`
    "src/cart.test.ts
    test file

    inlined · vite environment "ssr"
    loads 18 modules: 17 inlined, 1 external · setup files load 2 modules

    src/ui/part3.ts is loaded:
    src/cart.test.ts:3
    └ src/cart.ts:7
      └ src/ui/index.ts:5
        └ src/ui/part3.ts"
  `)

  const mocked = await explain(cartStructure, 'src/cart.test.ts', '--why', 'src/total.ts')
  expect(mocked.stdout).toMatchInlineSnapshot(`
    "src/cart.test.ts
    test file

    inlined · vite environment "ssr"
    loads 18 modules: 17 inlined, 1 external · setup files load 2 modules

    src/total.ts is mocked, so the original is not loaded. It is imported by:
    src/cart.test.ts:3
    └ src/cart.ts:6
      └ src/total.ts"
  `)

  const notLoaded = await explain(cartStructure, 'src/cart.test.ts', '--why', 'src/types.ts')
  expect(notLoaded.stdout).toMatchInlineSnapshot(`
    "src/cart.test.ts
    test file

    inlined · vite environment "ssr"
    loads 18 modules: 17 inlined, 1 external · setup files load 2 modules

    src/types.ts is not loaded.
    Type-only imports are removed, and imports with a computed path or inside external modules are not visible."
  `)
})

test('--code prints the transformed code', async () => {
  const { stdout } = await explain(
    { './index.ts': `export const value: number = 1` },
    'index.ts',
    '--code',
  )
  expect(stdout).toMatchInlineSnapshot(`
    "index.ts
    source file

    inlined · vite environment "ssr"
    loads 0 modules: 0 inlined, 0 external

    Transformed code
    __vite_ssr_exportName__("value", () => { try { return value } catch {} });
    const value = 1;"
  `)
})

test('--json prints the full report or writes it to a file', async () => {
  const structure: TestFsStructure = {
    './index.ts': `import { value } from './value'\nexport const double = value * 2`,
    './value.ts': `export const value = 1`,
  }
  const { stdout, stderr } = await explain(structure, 'index.ts', '--json')
  expect(stderr).toBe('')
  expect(JSON.parse(stdout)).toMatchInlineSnapshot(`
    {
      "files": [
        {
          "file": "<root>/index.ts",
          "projects": [
            {
              "browser": false,
              "external": false,
              "findings": [],
              "imports": [
                {
                  "dynamic": false,
                  "external": false,
                  "id": "<root>/value.ts",
                  "line": 1,
                  "loadedBySetup": false,
                  "loads": 1,
                  "mocked": false,
                  "names": [
                    "value",
                  ],
                  "onlyHere": 1,
                  "specifier": "./value",
                },
              ],
              "modules": {
                "external": 0,
                "inlined": 1,
                "total": 1,
              },
              "project": "",
              "reason": "always-inlined",
              "setupModules": 0,
              "viteEnvironment": "ssr",
            },
          ],
          "recorded": false,
          "type": "source",
        },
      ],
      "setup": [],
      "shared": [],
    }
  `)

  const { root } = await explain(structure, 'index.ts', '--json=./report.json')
  expect(existsSync(`${root}/report.json`)).toBe(true)
  expect(JSON.parse(readFileSync(`${root}/report.json`, 'utf-8')).files).toHaveLength(1)
})

test('reports an automocked module that loads many modules', async () => {
  const { stdout } = await explain(
    {
      ...uiStructure,
      './ui.test.ts': `
import { expect, test, vi } from 'vitest'
import * as ui from './src/ui'
vi.mock('./src/ui')
test('ui', () => expect(ui.formatPrice(1)).toBe(undefined))`,
    },
    'ui.test.ts',
  )
  expect(stdout).toMatchInlineSnapshot(`
    "ui.test.ts
    test file

    inlined · vite environment "ssr"
    loads 14 modules: 14 inlined, 0 external

    Findings
    1. [mock-loads-original] vi.mock('./src/ui') at ui.test.ts:4 still loads the original module
       Without a factory, Vitest imports src/ui/index.ts to find its exports.
       14 modules would not be loaded with a factory.
       Try: vi.mock('./src/ui', () => ({ /* used exports */ }))

    Imports                 loads  only here  resolved to
    ui.test.ts:3  ./src/ui     14         14  src/ui/index.ts
    "only here": modules that are not loaded if you remove the import"
  `)
})

test('does not report working mocks of builtin and virtual modules', async () => {
  const { stdout } = await explain(
    {
      './__mocks__/virtual-redirected.ts': `export default 1`,
      './source.ts': `
import { exec } from 'node:child_process'
import a from 'virtual-factory'
import b from 'virtual-redirected'
export { a, b, exec }`,
      './mocks.test.ts': `
import { test, vi } from 'vitest'
import * as source from './source'
vi.mock('child_process')
vi.mock('virtual-factory', () => ({ default: 1 }))
vi.mock('virtual-redirected')
test('mocks', () => { source })`,
    },
    'mocks.test.ts',
  )
  expect(stdout).toMatchInlineSnapshot(`
    "mocks.test.ts
    test file

    inlined · vite environment "ssr"
    loads 3 modules: 2 inlined, 1 external

    No findings

    Imports                    loads  only here  resolved to
    mocks.test.ts:3  ./source      2          2  source.ts
    "only here": modules that are not loaded if you remove the import"
  `)
})

function createPackage(directory: string, version: string, files: Record<string, string>) {
  const name = directory.slice(directory.lastIndexOf('node_modules/') + 'node_modules/'.length)
  return Object.fromEntries([
    [
      `${directory}/package.json`,
      JSON.stringify({ name, version, type: 'module', main: 'index.js' }),
    ],
    ...Object.entries(files).map(([file, content]) => [`${directory}/${file}`, content]),
  ])
}

test('reports setup files once per project', async () => {
  const icons = Array.from({ length: 50 }, (_, index) => index)
  const { stdout, stderr } = await explain(
    {
      ...createPackage('./node_modules/icons', '1.0.0', {
        ...Object.fromEntries(icons.map((i) => [`icon${i}.js`, `export const icon${i} = ${i}`])),
        'index.js': icons.map((i) => `export * from './icon${i}.js'`).join('\n'),
      }),
      './setup.js': `import 'icons'`,
      './a.ts': `export const a = 1`,
      './b.ts': `import { icon1 } from 'icons'\nexport const b = icon1`,
      './vitest.config.js': {
        test: { name: 'unit', setupFiles: ['./setup.js'], server: { deps: { inline: ['icons'] } } },
      },
    },
    'a.ts',
    'b.ts',
  )
  expect(stderr).toBe('')
  expect(stdout).toMatchInlineSnapshot(`
    "2 files

    ══ a.ts ══
    source file

    inlined · project "unit" · vite environment "ssr"
    loads 0 modules: 0 inlined, 0 external · setup files load 52 modules

    No findings

    ══ b.ts ══
    source file

    inlined · project "unit" · vite environment "ssr"
    loads 51 modules: 51 inlined, 0 external · setup files load 52 modules

    No findings

    Imports         loads  only here  resolved to
    b.ts:1   icons     51          0  node_modules/icons/index.js (already loaded by setup files)
    "only here": modules that are not loaded if you remove the import

    Setup files in project "unit"
    1. [setup-imports] setup files load 52 modules before every test file
       Largest imports: node_modules/icons/index.js (51 modules).
       Try: move imports that only some tests need out of the setup files

    2. [inlined-package] icons is inlined and loads 51 modules one by one
       It matches \`server.deps.inline\`.
       Try: remove it from \`server.deps.inline\`, or bundle it with \`deps.optimizer\`"
  `)
})

test('reports a setup file that cannot be transformed', async () => {
  const { stdout } = await explain(
    {
      './setup.js': `import './missing'`,
      './index.ts': `export {}`,
      './vitest.config.js': { test: { setupFiles: ['./setup.js'] } },
    },
    'index.ts',
  )
  expect(stdout).toMatchInlineSnapshot(`
    "index.ts
    source file

    inlined · vite environment "ssr"
    loads 0 modules: 0 inlined, 0 external · setup files load 2 modules

    No findings

    Setup files
    1. [transform-failed] missing could not be transformed
       Failed to load url ./missing (resolved id: ./missing) in <root>/setup.js. Does the file exist?"
  `)
})

test('reports a package loaded from several directories', async () => {
  const { stdout, stderr } = await explain(
    {
      ...createPackage('./node_modules/state', '2.0.0', { 'index.js': `export const state = 2` }),
      ...createPackage('./node_modules/dep', '1.0.0', { 'index.js': `export * from 'state'` }),
      ...createPackage('./node_modules/dep/node_modules/state', '1.0.0', {
        'index.js': `export const state = 1`,
      }),
      './index.ts': `import { state } from 'state'\nimport * as dep from 'dep'\nexport { dep, state }`,
      './vitest.config.js': { test: { server: { deps: { inline: ['dep'] } } } },
    },
    'index.ts',
  )
  expect(stderr).toBe('')
  expect(stdout).toMatchInlineSnapshot(`
    "index.ts
    source file

    inlined · vite environment "ssr"
    loads 3 modules: 2 inlined, 1 external

    Findings
    1. [duplicate-package] state is loaded from 2 directories
       node_modules/state (2.0.0)
       node_modules/dep/node_modules/state (1.0.0)
       Every copy has its own state, and \`instanceof\` fails between them.
       Try: dedupe the installed versions, or add 'state' to \`resolve.dedupe\`

    Imports            loads  only here  resolved to
    index.ts:2  dep        2          2  node_modules/dep/index.js
    index.ts:1  state      1          1  node_modules/state/index.js (external)
    "only here": modules that are not loaded if you remove the import"
  `)
})

test('explains an external dependency', async () => {
  const { stdout, stderr } = await explain(
    createPackage('./node_modules/dep', '1.0.0', { 'index.js': `export {}` }),
    'node_modules/dep/index.js',
  )
  expect(stderr).toBe('')
  expect(stdout).toMatchInlineSnapshot(`
    "node_modules/dep/index.js
    dependency

    external (a dependency that Node.js can import) · vite environment "ssr"
    Node.js loads the file and its imports, plugins and mocks do not apply to them."
  `)
})

test('reports a file that cannot be transformed', async () => {
  const { stdout, exitCode } = await explain({ './index.ts': `const = 1` }, 'index.ts')
  expect(exitCode).toBe(1)
  expect(stdout.split('\n').slice(0, 4).join('\n')).toMatchInlineSnapshot(`
    "index.ts
    source file

    Error: Transform failed with 1 error:"
  `)
})

const busy = (time: number) =>
  `const start = performance.now()\nwhile (performance.now() - start < ${time});\n`

const measuredStructure: TestFsStructure = {
  './slow.ts': `${busy(150)}export const slow = 1`,
  './nested.ts': `${busy(40)}export const nested = 1`,
  './fast.ts': `import './nested'\nexport const fast = 1`,
  './source.ts': `
import { fast } from './fast'
import { slow } from './slow'
export const source = [fast, slow]
export const lazy = () => import('./lazy')`,
  './lazy.ts': `export {}`,
  './orphan.ts': `export {}`,
  './source.test.ts': `
import { test } from 'vitest'
import { source } from './source'
test('does not run', () => { throw new Error('the test is running: ' + source) })`,
}

// the time is different in every run, and so is the width of its column
function normalizeTime(stdout: string) {
  return stdout.replace(/\b\d+(?:\.\d+)?m?s\b/g, '<time>').replace(/(?<=\S) {2,}/g, '  ')
}

test('--measure reports the loading time without running tests', async () => {
  const { stdout, stderr, exitCode } = await explain(measuredStructure, 'source.ts', '--measure')
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(normalizeTime(stdout)).toMatchInlineSnapshot(`
    "source.ts
    source file

    inlined · vite environment "ssr"
    loads 4 modules: 4 inlined, 0 external
    takes <time> · own code <time> · measured with source.test.ts

    Findings
    1. [slow-module] slow.ts takes <time> to load
       The time does not include its imports, only the code at the top level.
       Imported by source.ts:3.
       Try: move the work into a function that runs when it is needed

    Imports  loads  only here  resolved to
    source.ts:3  ./slow  1 (<time>)  1 (<time>)  slow.ts
    source.ts:2  ./fast  2 (<time>)  2 (<time>)  fast.ts
    source.ts:5  ./lazy  1  1  lazy.ts (dynamic)
    "only here": what you save by removing the import. Measured once, without transforms"
  `)
})

test('--measure does not count the time of imports as own time', async () => {
  const { stdout } = await explain(measuredStructure, 'source.ts', '--measure', '--json')
  const { time, imports } = JSON.parse(stdout).files[0].projects[0]
  const getImport = (specifier: string) =>
    imports.find((imported: any) => imported.specifier === specifier)
  expect(time.total).toBeGreaterThanOrEqual(190)
  expect(time.own).toBeLessThan(150)
  expect(getImport('./slow').time).toBeGreaterThanOrEqual(150)
  expect(getImport('./fast').time).toBeGreaterThanOrEqual(40)
  expect(getImport('./lazy').time).toBeUndefined()
})

test('--measure explains why a file is not measured', async () => {
  const orphan = await explain(measuredStructure, 'orphan.ts', '--measure')
  expect(orphan.exitCode).toBe(1)
  expect(orphan.stdout).toMatchInlineSnapshot(`
    "orphan.ts
    source file

    inlined · vite environment "ssr"
    loads 0 modules: 0 inlined, 0 external
    not measured: no test file loads it

    No findings"
  `)

  const broken = await explain(
    {
      './source.ts': `export const value = 1`,
      './source.test.ts': `import './source'\nthrow new Error('broken test')`,
    },
    'source.ts',
    '--measure',
  )
  expect(broken.exitCode).toBe(1)
  expect(broken.stdout).toMatchInlineSnapshot(`
    "source.ts
    source file

    inlined · vite environment "ssr"
    loads 0 modules: 0 inlined, 0 external
    not measured: source.test.ts failed to load: broken test

    No findings"
  `)
})

test('--test selects the test file to measure with', async () => {
  const structure: TestFsStructure = {
    ...measuredStructure,
    './other.test.ts': `
import { test } from 'vitest'
import './source'
test('other', () => {})`,
  }
  const { stdout } = await explain(structure, 'source.ts', '--test=other.test.ts', '--json')
  expect(JSON.parse(stdout).files[0].projects[0].time.testFile).toBe('<root>/other.test.ts')

  const invalid = await explain(structure, 'source.ts', '--test=source.ts')
  expect(invalid.exitCode).toBe(1)
  expect(
    replaceRoot(invalid.stderr, invalid.root)
      .split('\n')
      .find((line) => line.includes('Expected')),
  ).toMatchInlineSnapshot(
    `"Error: Expected "--test" to receive a path to a test file, received "<root>/source.ts"."`,
  )
})

test('requires a file', async () => {
  const empty = await explain({})
  expect(empty.exitCode).toBe(1)
  expect(empty.stderr.trim()).toMatchInlineSnapshot(
    `"Provide at least one file to explain: vitest explain <...files>"`,
  )

  const swallowed = await explain({ './index.ts': '' }, '--json', 'index.ts')
  expect(swallowed.exitCode).toBe(1)
  expect(
    swallowed.stderr.split('\n').find((line) => line.includes('Expected')),
  ).toMatchInlineSnapshot(
    `"Error: Expected "--json" to receive a path to a ".json" file, received "index.ts". Put the file before the flag: "vitest explain index.ts --json". To write the output to a file, use the ".json" extension: "--json=./tests.json"."`,
  )
})
