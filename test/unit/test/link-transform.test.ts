import { DecodedMap, getOriginalPosition } from '@vitest/utils/source-map'
import { moduleRunnerTransform, transformWithOxc } from 'vite'
import { describe, expect, test } from 'vitest'
import { linkTransform } from '../../../packages/vitest/src/node/environments/linkTransform'

const cases: Record<string, string> = {
  'named imports': `import { a, b as c } from './x'\nconsole.log(a, c)`,
  'shorthand properties': `import { a } from './x'\nconst o = { a }\nconst { b = a } = o`,
  'destructuring assignment': `import { a } from './x'\nlet b;\n({ a: b } = { a });`,
  'class extends an import': `import { Base } from './x'\nclass A extends Base {}\nexport { A }`,
  calls: `import { fn, obj } from './x'\nfn(1, 2)\nfn()\nfn?.()\nobj.m()\nnew fn()`,
  'shadowed imports': `import { a } from './x'\nfunction f(a) { return a }\nconst g = () => { const a = 1; return a }\nexport const r = a`,
  'default expression in parentheses': `export default (1, 2)`,
  'named default function': `export default function foo() {}\nfoo()`,
  'anonymous default function': `export default function () {}`,
  'anonymous default class': `export default class {}`,
  'import exported as default': `import { a } from './x'\nexport { a as default, a as b }`,
  're-exports': `export { "a b" as c, d } from './x'\nexport * as ns from './y'\nexport * from './z'`,
  'import.meta': `export const u = import.meta.url`,
  'dynamic imports': `const m = import('./y')\nconst n = import(name)`,
  hashbang: `#!/usr/bin/env node\nimport { a } from './x'\nexport const b = a`,
  'top-level await': `import { a } from './x'\nawait a()`,
  'import after code': `console.log(1)\nimport { a } from './x'\nexport { a }`,
  'exported destructuring': `export let { x, y: [z] } = obj, w = 1`,
  labels: `import { a } from './x'\na: for (;;) { break a }`,
  'statements without semicolons': `import { a } from './x'\nconst b = 1\n;[a].forEach(x => x)`,
  switch: `import { a } from './x'\nswitch (a) { case 1: a; }`,
}

const EXPORT_NAME_RE = /^__vite_ssr_exportName__\(("(?:[^"\\]|\\.)*")/

const IMPORT_RE =
  /const (__vite_ssr_import_\d+__) = await __vite_ssr_import__\(("(?:[^"\\]|\\.)*")/g
const IMPORT_READ_RE = /^(__vite_ssr_import_\d+__)(?:\.([\w$]+)|\[("(?:[^"\\]|\\.)*")\])?$/

// the loader evaluates the static imports before the module, so they have no `await`,
// the exports are defined in sorted order, their getters do not catch errors,
// and a re-export reads the source module before the line of the import runs
function toLinkedCode(code: string): string {
  const specifiers = new Map(
    Array.from(code.matchAll(IMPORT_RE), ([, id, specifier]) => [id, specifier]),
  )
  const lines = code
    .replace(/const (__vite_ssr_import_\d+__ = )await /g, 'var $1')
    .replace(/\(\) => \{ try \{ return (.+?) \} catch \{\} \}/g, (_, value: string) => {
      const read = IMPORT_READ_RE.exec(value)
      if (!read) {
        return `() => ${value}`
      }
      const [, id, member, quoted] = read
      const specifier = specifiers.get(id)
      if (member === undefined && quoted === undefined) {
        return `() => ${id} ?? __vitest_reexport__(${specifier}, null)`
      }
      const name = JSON.stringify(member ?? JSON.parse(quoted))
      return `() => ${id} ? ${value} : __vitest_reexport__(${specifier}, ${name})`
    })
    .split('\n')
  const isExport = (line: string) => EXPORT_NAME_RE.test(line)
  const start = lines.findIndex(isExport)
  if (start === -1) {
    return lines.join('\n')
  }
  let end = start
  while (end < lines.length && isExport(lines[end])) {
    end++
  }
  const name = (line: string): string => JSON.parse(EXPORT_NAME_RE.exec(line)![1])
  const sorted = lines.slice(start, end).sort((a, b) => (name(a) < name(b) ? -1 : 1))
  lines.splice(start, end - start, ...sorted)
  // the space for `yield;` after the export definitions
  lines[end] = `      ${lines[end]}`
  return lines.join('\n')
}

describe('the code is the same as the output of Vite in the form of the loader', () => {
  test.for(Object.entries(cases))('%s', async ([, code]) => {
    const vite = await moduleRunnerTransform(code, null, '/src/m.ts', code)
    expect(linkTransform(code, null, '/src/m.ts').code).toBe(toLinkedCode(vite!.code))
  })
})

function analyze(code: string) {
  return linkTransform(code, null, '/src/m.ts').analysis
}

test('the analysis lists imports and exports', () => {
  const code = `import { a } from './a'\nexport * from './b'\nexport { c } from './c'\nexport const d = a`
  expect(analyze(code)).toMatchInlineSnapshot(`
    {
      "exports": {
        "from": {
          "c": [
            "./c",
            "c",
          ],
        },
        "names": [
          "c",
          "d",
        ],
        "star": [
          "./b",
        ],
      },
      "exportsEnd": 158,
      "hoisted": false,
      "importedNames": {
        "./a": [
          "a",
        ],
        "./b": null,
        "./c": [
          "c",
        ],
      },
      "imports": [
        "./a",
        "./b",
        "./c",
      ],
      "readsGlobals": false,
      "requiredNames": {
        "./a": [
          "a",
        ],
        "./c": [
          "c",
        ],
      },
      "sideEffects": false,
      "topLevelAwait": false,
    }
  `)
})

test('top-level await is found outside of functions only', () => {
  expect(analyze(`await a()`).topLevelAwait).toBe(true)
  expect(analyze(`for await (const x of y) {}`).topLevelAwait).toBe(true)
  expect(analyze(`async function f() { await a() }`).topLevelAwait).toBe(false)
  expect(analyze(`const f = async () => { for await (const x of y) {} }`).topLevelAwait).toBe(false)
})

test('side effects', () => {
  expect(
    analyze(`export const a = 1\nexport function f() {}\nexport class C { static x = 1 }`)
      .sideEffects,
  ).toBe(false)
  expect(analyze(`export const a = /* @__PURE__ */ create()`).sideEffects).toBe(false)
  expect(analyze(`export const a = Symbol('a')`).sideEffects).toBe(false)
  expect(analyze(`export const a = create()`).sideEffects).toBe(true)
  expect(analyze(`register()`).sideEffects).toBe(true)
  expect(analyze(`export default create()`).sideEffects).toBe(true)
  expect(analyze(`class C { static { run() } }`).sideEffects).toBe(true)
})

test('global reads at the top level', () => {
  expect(analyze(`export const now = Date.now`).readsGlobals).toBe(true)
  expect(analyze(`export const isBrowser = typeof window !== 'undefined'`).readsGlobals).toBe(true)
  // like in ES modules, the top-level `this` is `undefined`
  expect(analyze(`export const self = this`).readsGlobals).toBe(false)
  expect(analyze(`export function now() { return Date.now() }`).readsGlobals).toBe(false)
  expect(analyze(`export class C { now = Date.now() }`).readsGlobals).toBe(false)
  expect(
    analyze(`import { a } from './a'\nconst b = 1\nexport const c = [a, b, Object.keys]`)
      .readsGlobals,
  ).toBe(false)
})

test('CommonJS variables make the export names unknown', () => {
  expect(analyze(`module.exports = {}`).exports).toBe(null)
  expect(analyze(`exports.a = 1`).exports).toBe(null)
  expect(analyze(`function f(module) { return module }\nexport { f }`).exports).not.toBe(null)
})

test('a parse error has the location and the code frame', () => {
  let error: any
  try {
    linkTransform(`const a = 1\nconst b = ;\nconst c = 3\n`, null, '/src/m.ts')
  } catch (thrown) {
    error = thrown
  }
  expect({
    name: error.name,
    message: error.message,
    loc: error.loc,
    frame: error.frame,
  }).toMatchInlineSnapshot(`
    {
      "frame": "1  |  const a = 1
    2  |  const b = ;
       |            ^
    3  |  const c = 3
    4  |  ",
      "loc": {
        "column": 10,
        "file": "/src/m.ts",
        "line": 2,
      },
      "message": "Unexpected token",
      "name": "SyntaxError",
    }
  `)
})

test('the source map is the same as the map of Vite', async () => {
  const source = [
    `import { describe, test } from 'vitest'`,
    `import { helper } from './helper'`,
    ``,
    `interface Options { name: string }`,
    `const options: Options = { name: 'value' }`,
    ``,
    `describe('suite', () => {`,
    `  test('uses helper', () => {`,
    `    helper(options.name as string)`,
    `  })`,
    `})`,
  ].join('\n')
  const plugin = await transformWithOxc(source, '/src/m.test.ts')
  const inMap = JSON.parse(JSON.stringify(plugin.map))
  const vite = await moduleRunnerTransform(plugin.code, inMap, '/src/m.test.ts', source)
  const linked = linkTransform(plugin.code, inMap, '/src/m.test.ts')
  expect(linked.code).toBe(toLinkedCode(vite!.code))
  const viteMap = new DecodedMap(JSON.parse(JSON.stringify(vite!.map)), '/src/m.test.ts')
  const linkedMap = new DecodedMap(JSON.parse(JSON.stringify(linked.map)), '/src/m.test.ts')
  const helperCall = linked.code.split('\n').findIndex((line) => line.includes('helper)('))
  const position = {
    line: helperCall + 1,
    column: linked.code.split('\n')[helperCall].indexOf('(0,'),
  }
  expect(getOriginalPosition(linkedMap, position)).toEqual(getOriginalPosition(viteMap, position))
  expect(getOriginalPosition(linkedMap, position)).toMatchObject({ line: 9, column: 4 })
  expect(linked.tests.map((test) => [test.name, test.location])).toEqual([
    ['suite', { line: 7, column: 1 }],
    ['uses helper', { line: 8, column: 3 }],
  ])
})

test('the analysis of exports', () => {
  expect(
    analyze(
      `export * as ns from './a'\nexport { default } from './b'\nexport { default as c } from './c'`,
    ).exports,
  ).toEqual({
    names: ['ns', 'default', 'c'],
    star: [],
    from: { ns: ['./a', null], default: ['./b', 'default'], c: ['./c', 'default'] },
  })
  expect(
    analyze(
      `import { a } from './a'\nimport * as b from './b'\nexport { a as x, b }\nexport const c = 1`,
    ).exports,
  ).toEqual({
    names: ['x', 'b', 'c'],
    star: [],
    from: { x: ['./a', 'a'], b: ['./b', null] },
  })
  expect(analyze(`export default function named() {}\nexport class C {}`).exports).toEqual({
    names: ['default', 'C'],
    star: [],
  })
})

test('global reads that make a module eager', () => {
  expect(analyze(`export const url = import.meta.url`).readsGlobals).toBe(false)
  expect(analyze(`export class C { static now = Date.now() }`).readsGlobals).toBe(true)
  expect(analyze(`export const label = \`\${process.env.NAME}\``).readsGlobals).toBe(true)
  expect(analyze(`const Date = 1\nexport const d = Date`).readsGlobals).toBe(false)
  expect(analyze(`export function f(process) { return process }`).readsGlobals).toBe(false)
  expect(analyze(`if (true) { const window = 1; console.log(window) }`).readsGlobals).toBe(true)
})

describe('vi.mock', () => {
  function transform(code: string) {
    const result = linkTransform(code, null, '/src/m.test.ts', { root: '/' })
    return {
      code: result.code,
      staticMocks: result.staticMocks,
      hoisted: result.analysis.hoisted,
      topLevelAwait: result.analysis.topLevelAwait,
    }
  }

  test('the mocks run before the imports, which stay static and wait', () => {
    const code = [
      `import { vi } from 'vitest'`,
      `import { a } from './a'`,
      `const mocks = vi.hoisted(() => ({ a: 1 }))`,
      `vi.mock('./a', () => mocks)`,
      `vi.mock(import('./b'))`,
      `export const b = a`,
    ].join('\n')
    expect(transform(code)).toMatchInlineSnapshot(`
      {
        "code": "var __vite_ssr_import_0__ = __vite_ssr_import__("vitest", {"importedNames":["vi"]});
      __vite_ssr_exportName__("b", () => b);
            const mocks = __vite_ssr_import_0__.vi.hoisted(() => ({ a: 1 }));
      __vite_ssr_import_0__.vi.mock('./a', () => mocks);
      __vite_ssr_import_0__.vi.mock('./b');
      var __vite_ssr_import_1__ = await __vite_ssr_import__("./a", {"importedNames":["a"],"wait":true});


      const b = __vite_ssr_import_1__.a",
        "hoisted": true,
        "staticMocks": [
          {
            "automock": false,
            "factoryLoadsOriginal": false,
            "hasFactory": true,
            "method": "mock",
            "specifier": "./a",
          },
          {
            "automock": true,
            "factoryLoadsOriginal": false,
            "hasFactory": false,
            "method": "mock",
            "specifier": "./b",
          },
        ],
        "topLevelAwait": true,
      }
    `)
  })

  test('the vitest import moves before a mock at the start of the file', () => {
    const code = `vi.mock('node:path', () => ({}))\nimport { vi } from 'vitest'\nimport * as path from 'node:path'\nexport { path }`
    expect(transform(code).code).toMatchInlineSnapshot(`
      "var __vite_ssr_import_0__ = __vite_ssr_import__("vitest", {"importedNames":["vi"]});
      __vite_ssr_exportName__("path", () => __vite_ssr_import_1__ ?? __vitest_reexport__("node:path", null));
            __vite_ssr_import_0__.vi.mock('node:path', () => ({}));
      var __vite_ssr_import_1__ = await __vite_ssr_import__("node:path", {"wait":true});


      "
    `)
  })

  test('the file imports vi if it does not', () => {
    expect(transform(`vi.mock('./a')\nimport { a } from './a'\nexport { a }`).code)
      .toMatchInlineSnapshot(`
        "var __vite_ssr_import_0__ = __vite_ssr_import__("vitest", {"importedNames":["vi"]});
        __vite_ssr_exportName__("a", () => __vite_ssr_import_1__ ? __vite_ssr_import_1__.a : __vitest_reexport__("./a", "a"));
              __vite_ssr_import_0__.vi.mock('./a');
        var __vite_ssr_import_1__ = await __vite_ssr_import__("./a", {"importedNames":["a"],"wait":true});

        "
      `)
  })

  test('a mock outside of the top level throws', () => {
    expect(() =>
      transform(`import { test, vi } from 'vitest'\ntest('a', () => {\n  vi.mock('./a')\n})`),
    ).toThrowErrorMatchingInlineSnapshot(`
      [Error: 1 call in "src/m.test.ts" was defined outside of the module's top level scope:

      - vi.mock('./a')

      Although it appears nested, it will be hoisted and executed before anything in this file. Move it to the top level to reflect its actual execution order.
      See: https://vitest.dev/guide/mocking/modules#how-it-works]
    `)
  })
})
