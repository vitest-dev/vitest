import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

type Cases = Record<string, Record<string, string>>

// each case runs once with Node and once with the module loader of Vitest
async function runCases(cases: Cases) {
  const names = Object.keys(cases)
  const structure: Record<string, string | object> = {
    'package.json': '{ "type": "module" }',
    'vitest.config.js': { test: { experimental: { lazyImports: true } } },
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
          lines.push(error.name + ': ' + error.message)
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

test('bindings and namespaces behave like ES modules', async () => {
  const { vitest, node } = await runCases({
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
          log(name, attempt(() => {
            namespace.extra = 1
          }))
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
        for (const namespace of [lazy, eager, same, own, external]) {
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
      'node_modules/ext/package.json': '{ "name": "ext", "type": "module", "main": "index.js" }',
      'node_modules/ext/index.js': `export const dup = 3\nexport const ext = 3`,
    },
  })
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
        "lazy TypeError: Cannot add property extra, object is not extensible",
        "lazy false [object Module]",
        "eager true [Module: null prototype] { a: 1, b: 'undefined' }",
        "eager TypeError: Cannot add property extra, object is not extensible",
        "eager false [object Module]",
      ],
      "read-before-init": [
        "function: function",
        "const: ReferenceError: Cannot access 'value' before initialization",
        "[Module: null prototype] { fn: [Function: fn], value: <uninitialized> }",
        "a runs",
      ],
      "star-conflict": [
        "one,two ",
        "e,one,two ",
        "dup shared",
        "dup,one,two own",
        "ext,one ",
      ],
    }
  `)
})
