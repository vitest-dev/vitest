import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

type Cases = Record<string, Record<string, string>>

// each case runs with Node and with the module loader of Vitest, with and without lazy imports
async function runCases(cases: Cases, config: Record<string, unknown> = {}) {
  const result = await runCasesIn(cases, config, { lazyImports: true })
  const sync = await runCasesIn(cases, config, true)
  expect(sync.vitest).toEqual(result.vitest)
  return result
}

async function runCasesIn(
  cases: Cases,
  config: Record<string, unknown>,
  syncModuleRunner: boolean | { lazyImports: boolean },
) {
  const names = Object.keys(cases)
  const structure: Record<string, string | object> = {
    'package.json': '{ "type": "module" }',
    'vitest.config.js': { test: { ...config, experimental: { syncModuleRunner } } },
    'log.js': /* js */ `
      export const lines = []
      export function log(...values) {
        lines.push(values.join(' '))
      }
      export function attempt(fn) {
        try {
          return fn()
        } catch (error) {
          return error.name + ': ' + error.message
        }
      }
    `,
    'run.js': /* js */ `
      import { lines } from './log.js'
      const cases = {
        ${names.map((name) => `${JSON.stringify(name)}: () => import('./${name}/index.js'),`).join('\n')}
      }
      export async function run(name) {
        lines.length = 0
        try {
          await cases[name]()
        } catch (error) {
          // Node prints the absolute path of a missing module, and Vitest names the
          // resolved url of a module in a link error
          lines.push(
            error.code
              ? error.name + ' ' + error.code
              : error.name + ': ' + error.message.replace(/'[^']*[/]([^'/]+)'/, "'./$1'"),
          )
        }
        return lines.splice(0)
      }
    `,
    'node.js': `import { run } from './run.js'\nconsole.log(JSON.stringify(await run(process.argv[2])))`,
    'cases.test.js': /* js */ `
      import { writeFileSync } from 'node:fs'
      import { test } from 'vitest'
      import { run } from './run.js'

      test('cases', async () => {
        const results = {}
        for (const name of ${JSON.stringify(names)}) {
          results[name] = await run(name)
        }
        writeFileSync(import.meta.dirname + '/results.json', JSON.stringify(results))
      })
    `,
  }
  for (const [name, files] of Object.entries(cases)) {
    for (const [file, content] of Object.entries(files)) {
      structure[`${name}/${file}`] = content
    }
  }
  const { stderr, root } = await runInlineTests(structure)
  expect(stderr).toBe('')
  const vitest: Record<string, string[]> = JSON.parse(
    readFileSync(join(root, 'results.json'), 'utf8'),
  )
  const node: Record<string, string[]> = Object.fromEntries(
    names.map((name) => [
      name,
      JSON.parse(
        execFileSync(process.execPath, [join(root, 'node.js'), name], { encoding: 'utf8' }),
      ),
    ]),
  )
  return { vitest, node }
}

test('a missing module or export fails before a module of the graph runs', async () => {
  const first = `import { log } from '../log.js'\nlog('first runs')`
  const { vitest, node } = await runCases({
    'missing-export': {
      'index.js': `import './first.js'\nimport { missing } from './dep.js'`,
      'first.js': first,
      'dep.js': `export const a = 1`,
    },
    'missing-reexport': {
      'index.js': `import './first.js'\nimport './barrel.js'`,
      'first.js': first,
      'barrel.js': `export { missing } from './dep.js'`,
      'dep.js': `export const a = 1`,
    },
    'missing-in-lazy-module': {
      'index.js': `import './first.js'\nimport './lazy.js'`,
      'first.js': first,
      'lazy.js': `import { missing } from './dep.js'\nexport function read() { return missing }`,
      'dep.js': `export const a = 1`,
    },
    'ambiguous-import': {
      'index.js': `import './first.js'\nimport { dup } from './star.js'`,
      'first.js': first,
      'star.js': `export * from './s1.js'\nexport * from './s2.js'`,
      's1.js': `export const dup = 1`,
      's2.js': `export const dup = 2`,
    },
    'ambiguous-in-nested-module': {
      'index.js': `import './first.js'\nimport { dup } from './outer.js'`,
      'first.js': first,
      'outer.js': `export const other = 1\nexport * from './mid.js'`,
      'mid.js': `export * from './star.js'`,
      'star.js': `export * from './s1.js'\nexport * from './s2.js'`,
      's1.js': `export const dup = 1`,
      's2.js': `export const dup = 2`,
    },
    'ambiguous-after-a-source': {
      'index.js': `import './first.js'\nimport { dup } from './outer.js'`,
      'first.js': first,
      'outer.js': `export * from './s1.js'\nexport * from './star.js'`,
      'star.js': `export * from './s1.js'\nexport * from './s2.js'`,
      's1.js': `export const dup = 1`,
      's2.js': `export const dup = 2`,
    },
    'missing-in-two-modules': {
      'index.js': `import './first.js'\nimport { missing1 } from './a.js'`,
      'first.js': first,
      'a.js': `import { missing2 } from './b.js'\nexport const a = 1`,
      'b.js': `export const b = 1`,
    },
    'missing-file': {
      'index.js': `import './first.js'\nimport './missing-file.js'`,
      'first.js': first,
    },
  })
  expect(vitest).toEqual(node)
  expect(node).toMatchInlineSnapshot(`
    {
      "ambiguous-after-a-source": [
        "SyntaxError: The requested module './star.js' contains conflicting star exports for name 'dup'",
      ],
      "ambiguous-import": [
        "SyntaxError: The requested module './star.js' contains conflicting star exports for name 'dup'",
      ],
      "ambiguous-in-nested-module": [
        "SyntaxError: The requested module './star.js' contains conflicting star exports for name 'dup'",
      ],
      "missing-export": [
        "SyntaxError: The requested module './dep.js' does not provide an export named 'missing'",
      ],
      "missing-file": [
        "Error ERR_MODULE_NOT_FOUND",
      ],
      "missing-in-lazy-module": [
        "SyntaxError: The requested module './dep.js' does not provide an export named 'missing'",
      ],
      "missing-in-two-modules": [
        "SyntaxError: The requested module './b.js' does not provide an export named 'missing2'",
      ],
      "missing-reexport": [
        "SyntaxError: The requested module './dep.js' does not provide an export named 'missing'",
      ],
    }
  `)
})

test.for(['forks', 'vmThreads'])('cycles of modules behave like ES modules (%s)', async (pool) => {
  const log = `import { log } from '../log.js'\n`
  const { vitest, node } = await runCases(
    {
      'circular-reexport': {
        'index.js': `import './first.js'\nimport { x } from './a.js'\nconsole.log(x)`,
        'first.js': `${log}log('first runs')`,
        'a.js': `export { x } from './b.js'`,
        'b.js': `export { x } from './a.js'`,
      },
      'circular-reexport-renamed': {
        'index.js': `import './first.js'\nimport './a.js'`,
        'first.js': `${log}log('first runs')`,
        'a.js': `export { x as y } from './b.js'`,
        'b.js': `export { y as x } from './a.js'`,
      },
      'reexport-of-itself': {
        'index.js': `import './first.js'\nimport './a.js'`,
        'first.js': `${log}log('first runs')`,
        'a.js': `export { x } from './a.js'`,
      },
      'reexport-of-a-circular-star': {
        'index.js': `import './first.js'\nimport './b.js'`,
        'first.js': `${log}log('first runs')`,
        'a.js': `export * from './b.js'`,
        'b.js': `export { foo } from './a.js'`,
      },
      'reexport-through-the-same-module': {
        'index.js': `${log}import { y } from './a.js'\nlog(y)`,
        'a.js': `export { x as y } from './b.js'\nexport const z = 1`,
        'b.js': `export { z as x } from './a.js'`,
      },
      'star-and-circular-reexport': {
        'index.js': `${log}import { foo } from './a.js'\nimport * as a from './a.js'\nimport * as b from './b.js'\nlog(foo, Object.keys(a), b.foo)`,
        'a.js': `export * from './b.js'\nexport * from './c.js'`,
        'b.js': `export { foo } from './a.js'`,
        'c.js': `export let foo = 42`,
      },
      'eager-star-and-circular-reexport': {
        'index.js': `${log}import { foo } from './a.js'\nimport * as a from './a.js'\nimport * as b from './b.js'\nlog(foo, Object.keys(a), b.foo)`,
        'a.js': `${log}log('a runs')\nexport * from './b.js'\nexport * from './c.js'`,
        'b.js': `${log}log('b runs')\nexport { foo } from './a.js'`,
        'c.js': `${log}log('c runs')\nexport let foo = 42`,
      },
      'import-of-an-async-cycle': {
        'index.js': `${log}import './root.js'\nimport './importer.js'\nlog('index')`,
        'root.js': `${log}import './leaf.js'\nlog('root start')\nawait 1\nlog('root end')`,
        'leaf.js': `${log}import './root.js'\nlog('leaf start')\nawait 1\nlog('leaf end')`,
        'importer.js': `${log}import './leaf.js'\nlog('importer')`,
      },
      'import-in-an-async-cycle': {
        'index.js': `${log}import './root.js'\nlog('index')`,
        'root.js': `${log}import './leaf.js'\nimport './importer.js'\nlog('root start')\nawait 1\nlog('root end')`,
        'leaf.js': `${log}import './root.js'\nlog('leaf start')\nawait 1\nlog('leaf end')`,
        'importer.js': `${log}import './leaf.js'\nlog('importer')`,
      },
      'nested-async-cycles': {
        'index.js': `${log}import './a.js'\nimport './importer.js'\nlog('index')`,
        'a.js': `${log}import './b.js'\nlog('a start')\nawait 1\nlog('a end')`,
        'b.js': `${log}import './c.js'\nimport './d.js'\nlog('b start')\nawait 1\nlog('b end')`,
        'c.js': `${log}import './b.js'\nlog('c start')\nawait 1\nlog('c end')`,
        'd.js': `${log}import './a.js'\nlog('d')`,
        'importer.js': `${log}import './c.js'\nlog('importer')`,
      },
      'read-in-an-async-cycle': {
        'index.js': `${log}import './reader.js'\nimport './async.js'\nexport const value = 1\nexport function fn() {}\nlog('index')`,
        'reader.js': `import { attempt, log } from '../log.js'\nimport { fn, value } from './index.js'\nlog(typeof fn, attempt(() => value))`,
        'async.js': `${log}await 1\nlog('async')`,
      },
      'read-of-a-module-with-top-level-await-in-a-cycle': {
        'index.js': `${log}import './reader.js'\nexport const value = 1\nexport function fn() {}\nawait 1\nlog('index')`,
        'reader.js': `import { attempt, log } from '../log.js'\nimport { fn, value } from './index.js'\nlog(typeof fn, attempt(() => value))`,
      },
      'sync-modules-of-an-async-cycle': {
        'index.js': `${log}import './a.js'\nimport './async.js'\nlog('index')`,
        'a.js': `${log}import './b.js'\nlog('a')`,
        'b.js': `${log}import './index.js'\nlog('b')`,
        'async.js': `${log}log('async start')\nawait 1\nlog('async end')`,
      },
      'import-of-an-async-cycle-that-fails': {
        'index.js': `${log}import './root.js'\nimport './importer.js'\nlog('index')`,
        'root.js': `${log}import './leaf.js'\nlog('root start')\nawait 1\nthrow new Error('root fails')`,
        'leaf.js': `${log}import './root.js'\nawait 1\nlog('leaf end')`,
        'importer.js': `${log}import './leaf.js'\nlog('importer')`,
      },
    },
    { pool },
  )
  expect(vitest).toEqual(node)
  expect(node).toMatchInlineSnapshot(`
    {
      "circular-reexport": [
        "SyntaxError: Detected cycle while resolving name 'x' in './b.js'",
      ],
      "circular-reexport-renamed": [
        "SyntaxError: Detected cycle while resolving name 'x' in './b.js'",
      ],
      "eager-star-and-circular-reexport": [
        "b runs",
        "c runs",
        "a runs",
        "42 foo 42",
      ],
      "import-in-an-async-cycle": [
        "leaf start",
        "leaf end",
        "importer",
        "root start",
        "root end",
        "index",
      ],
      "import-of-an-async-cycle": [
        "leaf start",
        "leaf end",
        "root start",
        "root end",
        "importer",
        "index",
      ],
      "import-of-an-async-cycle-that-fails": [
        "leaf end",
        "root start",
        "Error: root fails",
      ],
      "nested-async-cycles": [
        "c start",
        "d",
        "c end",
        "b start",
        "b end",
        "a start",
        "a end",
        "importer",
        "index",
      ],
      "read-in-an-async-cycle": [
        "function ReferenceError: Cannot access 'value' before initialization",
        "async",
        "index",
      ],
      "read-of-a-module-with-top-level-await-in-a-cycle": [
        "function ReferenceError: Cannot access 'value' before initialization",
        "index",
      ],
      "reexport-of-a-circular-star": [
        "SyntaxError: The requested module './a.js' does not provide an export named 'foo'",
      ],
      "reexport-of-itself": [
        "SyntaxError: Detected cycle while resolving name 'x' in './a.js'",
      ],
      "reexport-through-the-same-module": [
        "1",
      ],
      "star-and-circular-reexport": [
        "42 foo 42",
      ],
      "sync-modules-of-an-async-cycle": [
        "b",
        "a",
        "async start",
        "async end",
        "index",
      ],
    }
  `)
})

test('an async module that fails after another import failed is not an unhandled error', async () => {
  const { vitest, node } = await runCases({
    'two-errors': {
      'index.js': `import './async.js'\nimport './sync.js'`,
      'async.js': `await 1\nthrow new Error('async')`,
      'sync.js': `throw new Error('sync')`,
    },
  })
  expect(vitest).toEqual(node)
  expect(node).toMatchInlineSnapshot(`
    {
      "two-errors": [
        "Error: sync",
      ],
    }
  `)
})

test('a link error shows the import in the code frame', async () => {
  const missing = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/types.ts': `export interface Options { size: number }`,
    'src/dep.ts': `export const a = 1`,
    'src/index.ts': /* ts */ `
import type { Options } from './types'

// a comment
const options: Options = { size: 1 }

import {
  a,
  missing as local,
} from './dep'

export const value = a + options.size + local
`,
    'index.test.ts': /* ts */ `
import { test } from 'vitest'
import { value } from './src/index'

test('reads the value', () => {
  void value
})
`,
  })
  expect(missing.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  index.test.ts [ index.test.ts ]
    SyntaxError: The requested module '/src/dep.ts' does not provide an export named 'missing'
     ❯ src/index.ts:9:3
          7| import {
          8|   a,
          9|   missing as local,
           |   ^
         10| } from './dep'
         11|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)

  const conflict = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/s1.js': `export const dup = 1`,
    'src/s2.js': `export const dup = 2`,
    'src/star.js': `export * from './s1.js'\nexport * from './s2.js'`,
    'src/mid.js': `export const mid = 1\nexport * from './star.js'`,
    'src/outer.js': `export * from './mid.js'`,
    'index.test.js': /* js */ `
import { test } from 'vitest'
import { dup } from './src/outer.js'

test('reads dup', () => {
  void dup
})
`,
  })
  expect(conflict.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  index.test.js [ index.test.js ]
    SyntaxError: The requested module '/src/star.js' contains conflicting star exports for name 'dup'
     ❯ src/mid.js:2:8
          1| export const mid = 1
          2| export * from './star.js'
           |        ^

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
})

test('a mock can replace a module that does not exist or give a name that it does not export', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'dep.js': `export const a = 1`,
    'basic.test.js': /* js */ `
      import { expect, test, vi } from 'vitest'
      import { missing } from './dep.js'
      import { value } from './missing-file.js'

      vi.mock('./dep.js', () => ({ missing: 'mocked' }))
      vi.mock('./missing-file.js', () => ({ value: 'mocked' }))

      test('mocks', () => {
        expect(missing).toBe('mocked')
        expect(value).toBe('mocked')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "mocks": "passed",
      },
    }
  `)
})

test('an ES module package without an imported name fails when it loads', async () => {
  const { stderr } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/esm-pkg/package.json':
      '{ "name": "esm-pkg", "type": "module", "main": "index.js" }',
    'node_modules/esm-pkg/index.js': `export const a = 1`,
    'basic.test.js': /* js */ `
      import { test } from 'vitest'
      import { missing } from 'esm-pkg'

      test('never runs', () => {})
    `,
  })
  expect(stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  basic.test.js [ basic.test.js ]
    SyntaxError: The requested module '/node_modules/esm-pkg/index.js' does not provide an export named 'missing'
     ❯ basic.test.js:3:16
          1|
          2|       import { test } from 'vitest'
          3|       import { missing } from 'esm-pkg'
           |                ^
          4|
          5|       test('never runs', () => {})

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
})

test('a default export without a name is named "default" and a function is hoisted', async () => {
  const { vitest, node } = await runCases({
    'default-names': {
      'index.js': /* js */ `
        import { log } from '../log.js'
        import fn from './function.js'
        import Klass from './class.js'
        import arrow from './arrow.js'
        import parenthesized from './parenthesized.js'
        import generator from './generator.js'
        import named from './named.js'
        import custom from './custom.js'
        for (const value of [fn, Klass, arrow, parenthesized, generator, named, custom]) {
          log(typeof value, value.name)
        }
      `,
      'function.js': `export default function () {}`,
      'class.js': `export default class {}`,
      'arrow.js': `export default () => 1`,
      'parenthesized.js': `export default (function () {})`,
      'generator.js': `export default async function* () {}`,
      'named.js': `export default function named() {}`,
      'custom.js': `export default class { static name = 'custom' }`,
    },
    'default-function-in-cycle': {
      'index.js': `import { log } from '../log.js'\nimport { read } from './b.js'\nlog(read())`,
      'a.js': `import f from './b.js'\nexport const value = f()`,
      'b.js': `import { value } from './a.js'\nexport default function () { return 'hoisted' }\nexport const read = () => value`,
    },
  })
  expect(vitest).toEqual(node)
  expect(node).toMatchInlineSnapshot(`
    {
      "default-function-in-cycle": [
        "hoisted",
      ],
      "default-names": [
        "function default",
        "function default",
        "function default",
        "function default",
        "function default",
        "function named",
        "function custom",
      ],
    }
  `)
})

test('the scope of a module is the scope of an ES module', async () => {
  const scope = /* js */ `
    import { log } from '../log.js'
    log('this:', typeof this)
    log('commonjs:', typeof require, typeof module, typeof exports, typeof __filename, typeof __dirname)
    log('import.meta:', Object.keys(import.meta).sort().join())
  `
  const { vitest, node } = await runCases({
    'module-scope': { 'index.js': scope },
    'top-level-await-scope': {
      'index.js': `${scope}\nawait Promise.resolve()\nlog('after await:', typeof this)`,
    },
  })
  expect(vitest).toEqual(node)
  expect(node).toMatchInlineSnapshot(`
    {
      "module-scope": [
        "this: undefined",
        "commonjs: undefined undefined undefined undefined undefined",
        "import.meta: dirname,filename,main,resolve,url",
      ],
      "top-level-await-scope": [
        "this: undefined",
        "commonjs: undefined undefined undefined undefined undefined",
        "import.meta: dirname,filename,main,resolve,url",
        "after await: undefined",
      ],
    }
  `)
})

test('a re-export reads the spy and the mock of its source', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/source.js': `export function value() { return 'real' }`,
    'src/eager-barrel.js': `export { value } from './source.js'\nexport const eager = typeof window`,
    'src/lazy-barrel.js': `export { value } from './source.js'`,
    'spy.test.js': /* js */ `
      import { expect, test, vi } from 'vitest'
      import * as source from './src/source.js'
      import { value as eager } from './src/eager-barrel.js'
      import { value as lazy } from './src/lazy-barrel.js'

      test('spy', () => {
        vi.spyOn(source, 'value').mockReturnValue('spy')
        expect([eager(), lazy()]).toEqual(['spy', 'spy'])
      })
    `,
    'mock.test.js': /* js */ `
      import { expect, test, vi } from 'vitest'
      import { value as eager } from './src/eager-barrel.js'
      import { value as lazy } from './src/lazy-barrel.js'

      vi.mock('./src/source.js', () => ({ value: () => 'mock' }))

      test('mock', () => {
        expect([eager(), lazy()]).toEqual(['mock', 'mock'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "mock.test.js": {
        "mock": "passed",
      },
      "spy.test.js": {
        "spy": "passed",
      },
    }
  `)
})

test('a name of export * reads the spy and the mock of its source', async () => {
  const read = /* js */ `
    import { writeFileSync } from 'node:fs'
    import * as star from './src/star.js'
    import * as nested from './src/nested.js'
    import * as mixed from './src/mixed.js'

    export function read(file) {
      const values = [star, nested, mixed].map((namespace) => [
        namespace.value(),
        Object.keys(namespace).join(),
        namespace.other,
      ])
      writeFileSync(import.meta.dirname + '/' + file, JSON.stringify(values))
    }
  `
  const { stderr, testTree, fs } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/source.js': `export function value() { return 'real' }\nexport const other = 1`,
    'src/star.js': `export * from './source.js'`,
    'src/nested.js': `export * from './star.js'`,
    'src/mixed.js': `export * from './source.js'\nexport const local = 1`,
    'read.js': read,
    'spy.test.js': /* js */ `
      import { test, vi } from 'vitest'
      import * as source from './src/source.js'
      import { read } from './read.js'

      test('spy', () => {
        vi.spyOn(source, 'value').mockReturnValue('spy')
        read('spy.json')
      })
    `,
    'mock.test.js': /* js */ `
      import { test, vi } from 'vitest'
      import { read } from './read.js'

      vi.mock('./src/source.js', () => ({ value: () => 'mock' }))

      test('mock', () => {
        read('mock.json')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "mock.test.js": {
        "mock": "passed",
      },
      "spy.test.js": {
        "spy": "passed",
      },
    }
  `)
  expect({
    spy: JSON.parse(fs.readFile('spy.json')),
    mock: JSON.parse(fs.readFile('mock.json')),
  }).toMatchInlineSnapshot(`
    {
      "mock": [
        [
          "mock",
          "value",
          null,
        ],
        [
          "mock",
          "value",
          null,
        ],
        [
          "mock",
          "local,value",
          null,
        ],
      ],
      "spy": [
        [
          "spy",
          "other,value",
          1,
        ],
        [
          "spy",
          "other,value",
          1,
        ],
        [
          "spy",
          "local,other,value",
          1,
        ],
      ],
    }
  `)
})

test('benchmark mode counts the reads of export getters and names the source of a re-export', async () => {
  const { stderr } = await runInlineTests(
    {
      'src/value.ts': `export const value = 1\nexport const other = 2`,
      'src/barrel.ts': `export { value } from './value'`,
      'src/star.ts': `export * from './value'`,
      'getter-warning.bench.ts': /* ts */ `
        import { inject, test } from 'vitest'
        import { value } from './src/barrel'
        import * as star from './src/star'

        test('getter warning', async ({ bench }) => {
          await bench('read getters', () => {
            for (let i = 0; i < 1_000_001; i++) {
              void value
              void star.other
            }
          }).run(inject('options'))
        })
      `,
    },
    {
      experimental: { syncModuleRunner: { lazyImports: true } },
      benchmark: { enabled: true },
      provide: { options: { time: 0, iterations: 1, warmupTime: 0, warmupIterations: 0 } },
    },
  )
  expect(stderr).toMatchInlineSnapshot(`
    "stderr | getter-warning.bench.ts > getter warning
    Benchmark Warning
    Benchmark "getter warning" accessed module export getters too many times.

    This can make results unreliable because export getters add overhead.
    See https://vitest.dev/guide/benchmarking#module-runner-overhead

    Tracked exports:
      - src/barrel.ts > value (re-exported from src/value.ts > value)
      - src/value.ts > value
      - src/star.ts > other (re-exported from src/value.ts > other)
      - src/value.ts > other

    "
  `)
})

test('a JSON file that mentions CommonJS variables is an ES module', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'schema.json': JSON.stringify({ data: { text: 'module.exports and require(x)' } }),
    'basic.test.js': /* js */ `
      import { expect, test } from 'vitest'
      import schema, { data } from './schema.json'

      test('json', () => {
        expect(schema.data).toBe(data)
        expect(data.text).toBe('module.exports and require(x)')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "json": "passed",
      },
    }
  `)
})

test('a CommonJS module keeps the CommonJS variables, an ES module gets a hint', async () => {
  const { stderr, testTree, root } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'dep.cjs': `module.exports = { isExports: this === module.exports, file: typeof __filename }`,
    'esm.js': `export const dir = __dirname`,
    'basic.test.js': /* js */ `
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'
      import dep from './dep.cjs'

      test('commonjs', () => {
        expect(dep).toEqual({ isExports: true, file: 'string' })
      })

      test('es module', async () => {
        // the module is lazy, so it runs when the test reads its export
        const error = await import('./esm.js').then((module) => module.dir).catch((error) => error)
        writeFileSync(import.meta.dirname + '/error.txt', error.name + ': ' + error.message)
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "commonjs": "passed",
        "es module": "passed",
      },
    }
  `)
  expect(readFileSync(join(root, 'error.txt'), 'utf8')).toMatchInlineSnapshot(`
    "ReferenceError: __dirname is not defined

    "__dirname" is a CommonJS variable that is not available in ES modules. If this module is meant to be an ES module, use "import.meta.dirname" instead of "__dirname". If it is meant to be a CommonJS module, use the ".cjs" file extension, set "type": "commonjs" in the nearest package.json, or externalize it with "server.deps.external"."
  `)
})

async function readInterop(interopDefault: boolean) {
  const read = /* js */ `
      import esm, { named, fromDefault } from 'cjs-esm'
      import * as esmNamespace from 'cjs-esm'
      import plain, { named as plainNamed } from 'cjs-plain'
      export const result = {
        default: esm,
        named,
        fromDefault,
        namespaceDefault: esmNamespace.default,
        namespaceKeys: Object.keys(esmNamespace),
        plain,
        plainNamed,
      }
      export const dynamic = () =>
        import('cjs-esm').then((namespace) => ({ default: namespace.default, keys: Object.keys(namespace) }))
    `
  const { stderr, root } = await runInlineTests({
    'vitest.config.js': {
      test: {
        experimental: { syncModuleRunner: { lazyImports: true } },
        ...(interopDefault ? { deps: { interopDefault } } : {}),
      },
    },
    'node_modules/cjs-esm/package.json': '{ "name": "cjs-esm", "main": "index.js" }',
    'node_modules/cjs-esm/index.js': `Object.defineProperty(exports, '__esModule', { value: true })\nexports.default = { fromDefault: 'yes' }\nexports.named = 1`,
    'node_modules/cjs-plain/package.json': '{ "name": "cjs-plain", "main": "index.js" }',
    'node_modules/cjs-plain/index.js': `module.exports = { named: 2 }`,
    'without-type/package.json': '{}',
    'without-type/read.js': read,
    'node-mode/read.mjs': read,
    'basic.test.js': /* js */ `
        import { writeFileSync } from 'node:fs'
        import { test } from 'vitest'
        import * as withoutType from './without-type/read.js'
        import * as nodeMode from './node-mode/read.mjs'

        test('interop', async () => {
          const results = {}
          for (const [name, module] of Object.entries({ withoutType, nodeMode })) {
            results[name] = { ...module.result, dynamic: await module.dynamic() }
          }
          writeFileSync(
            import.meta.dirname + '/results.json',
            JSON.stringify(results, (_, value) => (value === undefined ? '<undefined>' : value), 2),
          )
        })
      `,
  })
  expect(stderr).toBe('')
  return JSON.parse(readFileSync(join(root, 'results.json'), 'utf8'))
}

test('CommonJS packages follow the interop of rolldown, interopDefault restores the interop of Vitest', async () => {
  expect({
    rolldown: await readInterop(false),
    interopDefault: await readInterop(true),
  }).toMatchInlineSnapshot(`
    {
      "interopDefault": {
        "nodeMode": {
          "default": {
            "fromDefault": "yes",
          },
          "dynamic": {
            "default": {
              "fromDefault": "yes",
            },
            "keys": [
              "default",
              "named",
            ],
          },
          "fromDefault": "yes",
          "named": 1,
          "namespaceDefault": {
            "fromDefault": "yes",
          },
          "namespaceKeys": [
            "default",
            "named",
          ],
          "plain": {
            "named": 2,
          },
          "plainNamed": 2,
        },
        "withoutType": {
          "default": {
            "fromDefault": "yes",
          },
          "dynamic": {
            "default": {
              "fromDefault": "yes",
            },
            "keys": [
              "default",
              "named",
            ],
          },
          "fromDefault": "yes",
          "named": 1,
          "namespaceDefault": {
            "fromDefault": "yes",
          },
          "namespaceKeys": [
            "default",
            "named",
          ],
          "plain": {
            "named": 2,
          },
          "plainNamed": 2,
        },
      },
      "rolldown": {
        "nodeMode": {
          "default": {
            "default": {
              "fromDefault": "yes",
            },
            "named": 1,
          },
          "dynamic": {
            "default": {
              "default": {
                "fromDefault": "yes",
              },
              "named": 1,
            },
            "keys": [
              "default",
              "named",
            ],
          },
          "fromDefault": "<undefined>",
          "named": 1,
          "namespaceDefault": {
            "default": {
              "fromDefault": "yes",
            },
            "named": 1,
          },
          "namespaceKeys": [
            "default",
            "named",
          ],
          "plain": {
            "named": 2,
          },
          "plainNamed": 2,
        },
        "withoutType": {
          "default": {
            "fromDefault": "yes",
          },
          "dynamic": {
            "default": {
              "fromDefault": "yes",
            },
            "keys": [
              "default",
              "named",
            ],
          },
          "fromDefault": "<undefined>",
          "named": 1,
          "namespaceDefault": {
            "fromDefault": "yes",
          },
          "namespaceKeys": [
            "default",
            "named",
          ],
          "plain": {
            "named": 2,
          },
          "plainNamed": 2,
        },
      },
    }
  `)
})

test.for(['forks', 'vmThreads'])(
  'bindings and namespaces behave like ES modules (%s)',
  async (pool) => {
    const { vitest, node } = await runCases(
      {
        'read-before-init': {
          'index.js': `import './a.js'`,
          'a.js': /* js */ `
        import { log } from '../log.js'
        import './b.js'
        export const value = 1
        export function fn() {}
        log('a runs')
      `,
          'b.js': /* js */ `
        import { inspect } from 'node:util'
        import * as a from './a.js'
        import { fn, value } from './a.js'
        import { attempt, log } from '../log.js'
        log('function:', attempt(() => typeof fn))
        log('const:', attempt(() => value))
        log(inspect(a))
      `,
        },
        'read-during-walk': {
          'index.js': `import { useA } from './a.js'\nimport { log } from '../log.js'\nlog('index:', useA())`,
          'a.js': /* js */ `
        import './b.js'
        export function fn() { return 'fn' }
        export var v = 1
        export const c = 2
        export { lazyValue } from './lazy.js'
        export { eagerValue } from './eager.js'
        export * from './star.js'
        export function useA() { return 'a' }
      `,
          'b.js': /* js */ `
        import { c, eagerValue, fn, lazyValue, starValue, v } from './a.js'
        import { attempt, log } from '../log.js'
        log('function:', attempt(() => typeof fn))
        log('var:', attempt(() => v))
        log('const:', attempt(() => c))
        log('lazy re-export:', attempt(() => lazyValue))
        log('eager re-export:', attempt(() => eagerValue))
        log('star:', attempt(() => starValue))
      `,
          'lazy.js': `export const lazyValue = 'lazy'`,
          'eager.js': `export const eagerValue = typeof window`,
          'star.js': `export const starValue = 'star'`,
        },
        're-export-after-the-source-ran': {
          'index.js': `import './s.js'\nimport './m.js'`,
          's.js': `import { log } from '../log.js'\nlog('s runs')\nexport const x = 'x'`,
          'm.js': `import { log } from '../log.js'\nexport { read } from './reader.js'\nexport { x } from './s.js'\nexport * as ns from './s.js'\nlog('m runs')`,
          'reader.js': `import { ns, x } from './m.js'\nimport { attempt, log } from '../log.js'\nlog('reader reads x:', attempt(() => x), typeof ns)\nexport const read = 1`,
        },
        're-export-before-the-source-runs': {
          'index.js': `import './m.js'`,
          's.js': `import { log } from '../log.js'\nlog('s runs')\nexport const x = 'x'`,
          'm.js': `import { log } from '../log.js'\nexport { read } from './reader.js'\nexport { x } from './s.js'\nexport * as ns from './s.js'\nlog('m runs')`,
          'reader.js': `import { ns, x } from './m.js'\nimport { attempt, log } from '../log.js'\nlog('reader reads x:', attempt(() => x), typeof ns)\nexport const read = 1`,
        },
        'namespace-keys': {
          'index.js': /* js */ `
        import { log } from '../log.js'
        import * as local from './local.js'
        import * as lazyStar from './lazy-star.js'
        import * as eagerStar from './eager-star.js'
        log(Object.keys(local).join())
        log(Object.keys(lazyStar).join())
        log(Object.keys(eagerStar).join())
      `,
          'local.js': `export const b = 1\nexport const a = 2\nexport function c() {}`,
          'lazy-star.js': `export const z = 1\nexport * from './local.js'\nexport const y = 2`,
          'eager-star.js': `export const w = typeof window\nexport * from './local.js'`,
        },
        'namespace-object': {
          'index.js': /* js */ `
        import { inspect, types } from 'node:util'
        import { attempt, log } from '../log.js'
        import * as lazy from './lazy.js'
        import * as eager from './eager.js'
        for (const [name, namespace] of [['lazy', lazy], ['eager', eager]]) {
          log(name, types.isModuleNamespaceObject(namespace), inspect(namespace))
          // the message depends on the version of Node
          log(name, attempt(() => {
            namespace.extra = 1
          }).split(':')[0])
          log(name, Object.isExtensible(namespace), Object.prototype.toString.call(namespace))
        }
      `,
          'lazy.js': `export const b = 2\nexport function a() {}`,
          'eager.js': `export const b = typeof window\nexport const a = 1`,
        },
        'star-conflict': {
          'index.js': /* js */ `
        import { log } from '../log.js'
        import * as lazy from './lazy.js'
        import * as eager from './eager.js'
        import * as same from './same.js'
        import * as own from './own.js'
        import * as external from './external.js'
        import * as nested from './nested.js'
        import * as reexport from './reexport.js'
        import * as swapped from './swapped.js'
        for (const namespace of [lazy, eager, same, own, external, nested, reexport, swapped]) {
          log(Object.keys(namespace).join(), namespace.dup)
        }
      `,
          's1.js': `export const dup = 1\nexport const one = 1`,
          's2.js': `export const dup = 2\nexport const two = 2\nexport default 2`,
          'lazy.js': `export * from './s1.js'\nexport * from './s2.js'`,
          'eager.js': `export * from './s1.js'\nexport * from './s2.js'\nexport const e = typeof window`,
          'shared.js': `export const dup = 'shared'`,
          'p1.js': `export * from './shared.js'`,
          'p2.js': `export * from './shared.js'`,
          'same.js': `export * from './p1.js'\nexport * from './p2.js'`,
          'own.js': `export * from './s1.js'\nexport * from './s2.js'\nexport const dup = 'own'`,
          'external.js': `export * from './s1.js'\nexport * from 'ext'`,
          'node_modules/ext/package.json':
            '{ "name": "ext", "type": "module", "main": "index.js" }',
          'node_modules/ext/index.js': `export const dup = 3\nexport const ext = 3`,
          'nested.js': `export * from './lazy.js'\nexport const n = 1`,
          'alias.js': `export { dup } from './s1.js'`,
          'reexport.js': `export * from './alias.js'\nexport * from './s1.js'`,
          'swap.js': `export { one as dup, dup as one } from './s1.js'`,
          'swapped.js': `export * from './swap.js'\nexport * from './s1.js'\nexport const s = 1`,
        },
      },
      { pool },
    )
    expect(vitest).toEqual(node)
    expect(node).toMatchInlineSnapshot(`
      {
        "namespace-keys": [
          "a,b,c",
          "a,b,c,y,z",
          "a,b,c,w",
        ],
        "namespace-object": [
          "lazy true [Module: null prototype] { a: [Function: a], b: 2 }",
          "lazy TypeError",
          "lazy false [object Module]",
          "eager true [Module: null prototype] { a: 1, b: 'undefined' }",
          "eager TypeError",
          "eager false [object Module]",
        ],
        "re-export-after-the-source-ran": [
          "s runs",
          "reader reads x: x object",
          "m runs",
        ],
        "re-export-before-the-source-runs": [
          "reader reads x: ReferenceError: Cannot access 'x' before initialization object",
          "s runs",
          "m runs",
        ],
        "read-before-init": [
          "function: function",
          "const: ReferenceError: Cannot access 'value' before initialization",
          "[Module: null prototype] { fn: [Function: fn], value: <uninitialized> }",
          "a runs",
        ],
        "read-during-walk": [
          "function: function",
          "var: ",
          "const: ReferenceError: Cannot access 'c' before initialization",
          "lazy re-export: ReferenceError: Cannot access 'lazyValue' before initialization",
          "eager re-export: ReferenceError: Cannot access 'eagerValue' before initialization",
          "star: ReferenceError: Cannot access 'starValue' before initialization",
          "index: a",
        ],
        "star-conflict": [
          "one,two ",
          "e,one,two ",
          "dup shared",
          "dup,one,two own",
          "ext,one ",
          "n,one,two ",
          "dup,one 1",
          "s ",
        ],
      }
    `)
  },
)
