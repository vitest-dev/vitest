import { DecodedMap, getOriginalPosition } from '@vitest/utils/source-map'
import { transformWithOxc } from 'vite'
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

test('the code that the loader runs', () => {
  const output = Object.fromEntries(
    Object.entries(cases).map(([name, code]) => [
      name,
      linkTransform(code, null, '/src/m.ts').code,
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
      "exportsEnd": 46,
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
  const linked = linkTransform(plugin.code, inMap, '/src/m.test.ts')
  const linkedMap = new DecodedMap(JSON.parse(JSON.stringify(linked.map)), '/src/m.test.ts')
  const helperCall = linked.code.split('\n').findIndex((line) => line.includes('helper)('))
  const position = {
    line: helperCall + 1,
    column: linked.code.split('\n')[helperCall].indexOf('(0,'),
  }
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
    names: ['c', 'default', 'ns'],
    star: [],
    from: { ns: ['./a', null], default: ['./b', 'default'], c: ['./c', 'default'] },
  })
  expect(
    analyze(
      `import { a } from './a'\nimport * as b from './b'\nexport { a as x, b }\nexport const c = 1`,
    ).exports,
  ).toEqual({
    names: ['b', 'c', 'x'],
    star: [],
    from: { x: ['./a', 'a'], b: ['./b', null] },
  })
  expect(analyze(`export default function named() {}\nexport class C {}`).exports).toEqual({
    names: ['C', 'default'],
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
        "code": "const __module_runner_import_0__ = __module_runner_import__(0);
      __module_runner_exports__(
        "b", () => b,
      );
            const mocks = __module_runner_import_0__.vi.hoisted(() => ({ a: 1 }));
      __module_runner_import_0__.vi.mock('./a', () => mocks);
      __module_runner_import_0__.vi.mock('./b');
      const __module_runner_import_1__ = await __module_runner_import__(1, true);


      const b = __module_runner_import_1__.a",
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
