import { DecodedMap, getOriginalPosition } from '@vitest/utils/source-map'
import { normalize } from 'pathe'
import { transformWithOxc } from 'vite'
import { describe, expect, test } from 'vitest'
import { moduleLoaderTransform } from '../../../packages/vitest/src/node/moduleLoader/transform'
import { distDir } from '../../../packages/vitest/src/paths'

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

test('the code that the loader runs', () => {
  const output = Object.fromEntries(
    Object.entries(cases).map(([name, code]) => [
      name,
      moduleLoaderTransform(code, null, '/src/m.ts').code,
    ]),
  )
  expect(output).toMatchInlineSnapshot(`
    {
      "anonymous default class": "__module_runner_exports__(
      "default", () => __module_runner_export_default__,
    );
          const __module_runner_export_default__ = { default: class {} }.default",
      "anonymous default function": "__module_runner_exports__(
      "default", () => __module_runner_export_default__,
    );
          function __module_runner_export_default__() {}",
      "calls": "const __module_runner_import_0__ = __module_runner_import__(0);

    (0,__module_runner_import_0__.fn)(1, 2);
    (0,__module_runner_import_0__.fn)();
    (0,__module_runner_import_0__.fn)?.();
    __module_runner_import_0__.obj.m();
    new __module_runner_import_0__.fn()",
      "class extends an import": "__module_runner_exports__(
      "A", () => A,
    );
          const __module_runner_import_0__ = __module_runner_import__(0);

    const Base = __module_runner_import_0__.Base;
    class A extends Base {}
    ",
      "default expression in parentheses": "__module_runner_exports__(
      "default", () => __module_runner_export_default__,
    );
          const __module_runner_export_default__ = (1, 2)",
      "destructuring assignment": "const __module_runner_import_0__ = __module_runner_import__(0);

    let b;
    ({ a: b } = { a: __module_runner_import_0__.a });",
      "dynamic imports": "const m = __module_runner_dynamic_import__('./y');
    const n = __module_runner_dynamic_import__(name)",
      "exported destructuring": "__module_runner_exports__(
      "w", () => w,
      "x", () => x,
      "z", () => z,
    );
          let { x, y: [z] } = obj, w = 1",
      "hashbang": "#!/usr/bin/env node
    __module_runner_exports__(
      "b", () => b,
    );
          const __module_runner_import_0__ = __module_runner_import__(0);

    const b = __module_runner_import_0__.a",
      "import after code": "const __module_runner_import_0__ = __module_runner_import__(0);
    console.log(1);

    ",
      "import exported as default": "const __module_runner_import_0__ = __module_runner_import__(0);

    ",
      "import.meta": "__module_runner_exports__(
      "u", () => u,
    );
          const u = __module_runner_import_meta__.url",
      "labels": "const __module_runner_import_0__ = __module_runner_import__(0);

    a: for (;;) { break a }",
      "named default function": "__module_runner_exports__(
      "default", () => foo,
    );
          function foo() {};
    foo()",
      "named imports": "const __module_runner_import_0__ = __module_runner_import__(0);

    console.log((0,__module_runner_import_0__.a), (0,__module_runner_import_0__.b))",
      "re-exports": "const __module_runner_import_0__ = __module_runner_import__(0);
    ;const __module_runner_import_1__ = __module_runner_import__(1);
    ;__module_runner_export_all__(2);


    ",
      "shadowed imports": "__module_runner_exports__(
      "r", () => r,
    );
          const __module_runner_import_0__ = __module_runner_import__(0);

    function f(a) { return a }
    const g = () => { const a = 1; return a };
    const r = __module_runner_import_0__.a",
      "shorthand properties": "const __module_runner_import_0__ = __module_runner_import__(0);

    const o = { a: __module_runner_import_0__.a };
    const { b = __module_runner_import_0__.a } = o",
      "statements without semicolons": "const __module_runner_import_0__ = __module_runner_import__(0);

    const b = 1
    ;[__module_runner_import_0__.a].forEach(x => x)",
      "switch": "const __module_runner_import_0__ = __module_runner_import__(0);

    switch (__module_runner_import_0__.a) { case 1: __module_runner_import_0__.a; }",
      "top-level await": "const __module_runner_import_0__ = __module_runner_import__(0);

    await (0,__module_runner_import_0__.a)()",
    }
  `)
})

function analyze(code: string) {
  return moduleLoaderTransform(code, null, '/src/m.ts').analysis
}

test('the analysis lists imports and exports', () => {
  const code = `import { a } from './a'\nexport * from './b'\nexport { c } from './c'\nexport const d = a`
  expect(analyze(code)).toMatchInlineSnapshot(`
    {
      "exports": {
        "from": {
          "c": [
            2,
            "c",
          ],
        },
        "names": [
          "c",
          "d",
        ],
        "star": [
          1,
        ],
      },
      "exportsEnd": 46,
      "imports": [
        {
          "names": [
            "a",
          ],
          "specifier": "./a",
        },
        {
          "namespace": true,
          "specifier": "./b",
        },
        {
          "names": [
            "c",
          ],
          "specifier": "./c",
        },
      ],
      "sideEffects": false,
      "uses": {
        "always": [
          "0:a",
        ],
      },
    }
  `)
})

test('the analysis lists the imports that the module and each export read', () => {
  const code = [
    `import { a } from './a'`,
    `import { b } from './b'`,
    `import * as c from './c'`,
    `import * as d from './d'`,
    `function helper() { return b }`,
    `export const first = a`,
    `export function second() { return helper() }`,
    `export function third() { return [a, c.value] }`,
    `export function fourth() { return Object.keys(d) }`,
    `export function fifth() { return 1 }`,
    `function unused() { return d }`,
  ].join('\n')
  expect(analyze(code).uses).toEqual({
    always: ['0:a'],
    exports: { second: ['1:b'], third: ['2:value'], fourth: ['3*'] },
  })
  // a statement with side effects reads everything when the module runs
  expect(analyze(`import { a } from './a'\nregister(() => a)`).uses).toEqual({ always: ['0:a'] })
})

test('a module with only import and export-from declarations is not compiled', () => {
  expect(
    analyze(
      `import './a'\nimport { b } from './b'\nexport { b }\nexport * from './c'\nexport { d } from './d'`,
    ).reexportOnly,
  ).toBe(true)
  expect(analyze(`export * from './a'\nexport const b = 1`).reexportOnly).toBeUndefined()
  expect(analyze(`export * from './a'\nconsole.log(1)`).reexportOnly).toBeUndefined()
  expect(analyze(`import { b } from './b'\nconst c = b\nexport { c }`).reexportOnly).toBeUndefined()
})

test('top-level await is found outside of functions only', () => {
  expect(analyze(`await a()`).topLevelAwait).toBe(true)
  expect(analyze(`for await (const x of y) {}`).topLevelAwait).toBe(true)
  expect(analyze(`async function f() { await a() }`).topLevelAwait).toBeUndefined()
  expect(
    analyze(`const f = async () => { for await (const x of y) {} }`).topLevelAwait,
  ).toBeUndefined()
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

function hasSideEffects(
  code: string,
  options?: { propertyReadSideEffects?: boolean; unknownGlobalSideEffects?: boolean },
) {
  return moduleLoaderTransform(code, null, '/src/m.ts', options).analysis.sideEffects
}

// like Rolldown
test('a conversion has no side effects only for primitive values', () => {
  const object = `const o = { toString() { run() }, valueOf() { run() } }\n`
  const pure = [
    `export const a = \`\${1 + 2}\``,
    `const p = 'a'\nexport const a = \`\${p}-b\``,
    `const p = 'a'\nexport const a = p + '-b'`,
    `const second = 1000\nconst minute = second * 60\nexport const a = -minute`,
    `export const a = true ? 'a' : 'b'\nexport const b = a + 1`,
    `export const a = Math.PI * 2`,
    `export const a = 1n * 2n`,
    `${object}export const a = [!o, typeof o, void o, o === 1]`,
    `import { p } from './p'\nexport const a = p === 1`,
  ]
  const impure = [
    `${object}export const a = \`\${o}\``,
    `${object}export const a = o + 1`,
    `${object}export const a = -o`,
    `const f = () => {}\nexport const a = \`\${f}\``,
    `import { p } from './p'\nexport const a = \`\${p}\``,
    `import { p } from './p'\nexport const a = p * 2`,
    `const s = Symbol()\nexport const a = \`\${s}\``,
    `export const a = Symbol() + ''`,
    `export const a = 1n + 1`,
    `export const a = 1n / 0n`,
    `export const a = +1n`,
    `let p = 'a'\np = o\nexport const a = \`\${p}\``,
  ]
  expect(pure.filter((code) => hasSideEffects(code))).toEqual([])
  expect(impure.filter((code) => !hasSideEffects(code))).toEqual([])
})

test('a call of a global has no side effects only with safe arguments', () => {
  expect(hasSideEffects(`export const a = Symbol('a')`)).toBe(false)
  expect(hasSideEffects(`export const a = Math.max(1, 2)`)).toBe(false)
  expect(hasSideEffects(`export const a = Date.now()`)).toBe(false)
  expect(hasSideEffects(`export const a = new Error('message')`)).toBe(false)
  // the module declares the name, so the callee is not the global
  expect(hasSideEffects(`function Symbol() {}\nexport const a = Symbol('a')`)).toBe(true)
  expect(hasSideEffects(`import { Map } from './map'\nexport const a = new Map()`)).toBe(true)
  // the constructor iterates the argument
  expect(hasSideEffects(`export const a = new Set([1, 2])`)).toBe(false)
  expect(hasSideEffects(`export const a = new Map([['a', 1]])`)).toBe(false)
  expect(hasSideEffects(`export const a = new Map([1])`)).toBe(true)
  expect(hasSideEffects(`import { items } from './items'\nexport const a = new Set(items)`)).toBe(
    true,
  )
  // other code has the object
  expect(hasSideEffects(`export const a = Object.freeze({ a: 1 })`)).toBe(false)
  expect(
    hasSideEffects(`import { config } from './config'\nexport const a = Object.freeze(config)`),
  ).toBe(true)
  // a pattern that is not valid throws
  expect(hasSideEffects(`export const a = new RegExp('a+', 'g')`)).toBe(false)
  expect(hasSideEffects(`export const a = new RegExp('[')`)).toBe(true)
})

test('a read of a property is a side effect', () => {
  const read = `import { config } from './config'\nexport const a = config.value`
  expect(hasSideEffects(read)).toBe(true)
  expect(hasSideEffects(read, { propertyReadSideEffects: false })).toBe(false)
  expect(hasSideEffects(`export function f(config) { return config.value }`)).toBe(false)
  // the properties of globals that have no getter
  expect(hasSideEffects(`export const a = Math.PI`)).toBe(false)
  expect(hasSideEffects(`export const a = Symbol.iterator`)).toBe(false)
  expect(hasSideEffects(`export const a = Object.prototype.hasOwnProperty`)).toBe(false)
  expect(hasSideEffects(`const Math = {}\nexport const a = Math.PI`)).toBe(true)
  expect(hasSideEffects(`export const a = import.meta.url`)).toBe(false)
})

test('a read of a global that is not known is a side effect', () => {
  expect(hasSideEffects(`export const a = missing`)).toBe(true)
  expect(hasSideEffects(`export const a = missing`, { unknownGlobalSideEffects: false })).toBe(
    false,
  )
  expect(hasSideEffects(`export const a = window`)).toBe(false)
  expect(hasSideEffects(`export const a = process`)).toBe(false)
  expect(hasSideEffects(`const missing = 1\nexport const a = missing`)).toBe(false)
  // `typeof` does not throw
  expect(hasSideEffects(`export const a = typeof missing !== 'undefined'`)).toBe(false)
  // the code does not run when the module runs
  expect(hasSideEffects(`export function f() { return missing }`)).toBe(false)
  expect(hasSideEffects(`export class C { value = missing }`)).toBe(false)
  expect(hasSideEffects(`export class C { static value = missing }`)).toBe(true)
  // like in ES modules, the top-level `this` is `undefined`
  expect(hasSideEffects(`export const self = this`)).toBe(false)
})

test('a module without ES module syntax that reads a CommonJS variable is CommonJS', () => {
  expect(analyze(`module.exports = { a: 1 }`).commonjs).toBe(true)
  expect(analyze(`exports.a = 1`).commonjs).toBe(true)
  expect(analyze(`const fs = require('node:fs')`).commonjs).toBe(true)
  expect(analyze(`console.log(__dirname)`).commonjs).toBe(true)
  expect(analyze(`const __dirname = '/root'\nconsole.log(__dirname)`).commonjs).toBeUndefined()
  expect(analyze(`console.log(1)`).commonjs).toBeUndefined()
  // the code of a JSON file can mention the names in strings
  expect(
    analyze(`export const data = { text: 'module exports require' }\nexport default { data }`)
      .commonjs,
  ).toBeUndefined()
  expect(analyze(`import fs from 'node:fs'\nmodule.exports = fs`).commonjs).toBeUndefined()
  expect(analyze(`module.exports = import.meta.url`).commonjs).toBeUndefined()
})

test('CommonJS variables make the export names unknown', () => {
  expect(analyze(`module.exports = {}`).exports).toBe(null)
  expect(analyze(`exports.a = 1`).exports).toBe(null)
  expect(analyze(`function f(module) { return module }\nexport { f }`).exports).not.toBe(null)
})

test('a parse error has the location and the code frame', () => {
  let error: any
  try {
    moduleLoaderTransform(`const a = 1\nconst b = ;\nconst c = 3\n`, null, '/src/m.ts')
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

test('the source map maps the code to the original source', async () => {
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
  const transformed = moduleLoaderTransform(plugin.code, inMap, '/src/m.test.ts')
  const transformedMap = new DecodedMap(
    JSON.parse(JSON.stringify(transformed.map)),
    '/src/m.test.ts',
  )
  const helperCall = transformed.code.split('\n').findIndex((line) => line.includes('helper)('))
  const position = {
    line: helperCall + 1,
    column: transformed.code.split('\n')[helperCall].indexOf('(0,'),
  }
  expect(getOriginalPosition(transformedMap, position)).toMatchObject({ line: 9, column: 4 })
  expect(transformed.tests.map((test) => [test.name, test.location])).toEqual([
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
    names: ['c', 'default', 'ns'],
    star: [],
    from: { ns: [0, null], default: [1, 'default'], c: [2, 'default'] },
  })
  expect(
    analyze(
      `import { a } from './a'\nimport * as b from './b'\nexport { a as x, b }\nexport const c = 1`,
    ).exports,
  ).toEqual({
    names: ['b', 'c', 'x'],
    star: [],
    from: { x: [0, 'a'], b: [1, null] },
  })
  expect(analyze(`export default function named() {}\nexport class C {}`).exports).toEqual({
    names: ['C', 'default'],
    star: [],
  })
})

describe('vi.mock', () => {
  // Vite imports it from the root if the root has it in `node_modules`
  test('the import of Vitest in the root runs before the mocks', () => {
    const dist = normalize(distDir)
    const root = dist.slice(0, dist.indexOf('/packages/'))
    const vitest = `${dist.slice(root.length)}/index.js`
    const code = `import { a } from './a'\nimport { vi } from '${vitest}'\nconst value = vi.hoisted(() => 1)\nconsole.log(a, value)`
    expect(moduleLoaderTransform(code, null, '/a.test.ts', { root }).code).toMatchInlineSnapshot(`
      "const __module_runner_import_0__ = __module_runner_import__(0);
      const value = __module_runner_import_0__.vi.hoisted(() => 1);
      const __module_runner_import_1__ = await __module_runner_import__(1, true);


      console.log((0,__module_runner_import_1__.a), value)"
    `)
  })

  function transform(code: string) {
    const result = moduleLoaderTransform(code, null, '/src/m.test.ts', { root: '/' })
    return {
      code: result.code,
      staticMocks: result.staticMocks,
      hoistedMocks: result.analysis.hoistedMocks,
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
        "code": "const __module_runner_import_0__ = __module_runner_import__(0);
      __module_runner_exports__(
        "b", () => b,
      );
            const mocks = __module_runner_import_0__.vi.hoisted(() => ({ a: 1 }));
      __module_runner_import_0__.vi.mock('./a', () => mocks);
      __module_runner_import_0__.vi.mock('./b');
      const __module_runner_import_1__ = await __module_runner_import__(1, true);


      const b = __module_runner_import_1__.a",
        "hoistedMocks": true,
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

  test('the static paths of vi.requireActual and vi.requireMock', () => {
    const code = [
      `import { vi } from 'vitest'`,
      `const path = './c'`,
      `export const a = vi.requireActual('./a')`,
      `export const b = vi.requireMock(\`./b\`)`,
      `export const c = vi.requireMock(path)`,
    ].join('\n')
    expect(transform(code).staticMocks).toMatchInlineSnapshot(`
      [
        {
          "factoryLoadsOriginal": false,
          "hasFactory": false,
          "method": "requireActual",
          "specifier": "./a",
        },
        {
          "factoryLoadsOriginal": false,
          "hasFactory": false,
          "method": "requireMock",
          "specifier": "./b",
        },
      ]
    `)
  })

  test('the vitest import moves before a mock at the start of the file', () => {
    const code = `vi.mock('node:path', () => ({}))\nimport { vi } from 'vitest'\nimport * as path from 'node:path'\nexport { path }`
    expect(transform(code).code).toMatchInlineSnapshot(`
      "const __module_runner_import_0__ = __module_runner_import__(0);
      __module_runner_import_0__.vi.mock('node:path', () => ({}));
      const __module_runner_import_1__ = await __module_runner_import__(1, true);


      "
    `)
  })

  test('the file imports vi if it does not', () => {
    expect(transform(`vi.mock('./a')\nimport { a } from './a'\nexport { a }`).code)
      .toMatchInlineSnapshot(`
        "const __module_runner_import_0__ = __module_runner_import__(0);
        __module_runner_import_0__.vi.mock('./a');
        const __module_runner_import_1__ = await __module_runner_import__(1, true);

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
