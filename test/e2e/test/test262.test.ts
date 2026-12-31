import { globSync } from 'node:fs'
import { join } from 'pathe'
import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests } from '#test-utils'
import { importAttributes, supportsImportAttributes } from '../fixtures/import-attributes'

// The module tests of ECMAScript, `node scripts/update-test262.js` updates them.
const fixtures = join(import.meta.dirname, '../fixtures/test262')
const files = globSync('**/*.js', { cwd: join(fixtures, 'language') })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => !file.includes('_FIXTURE'))
  .sort()

const expectedFailures = {
  // `vi.spyOn` needs configurable exports, so a namespace is an object with getters,
  // `import()` in the code of `eval` is not transformed,
  // and the module loader waits for its own promises
  'by design': [
    'expressions/dynamic-import/import-defer/import-defer-transitive-async-module/promise-prototype-then-not-called.js',
    'expressions/dynamic-import/namespace/await-ns-define-own-property.js',
    'expressions/dynamic-import/namespace/await-ns-delete-exported-init-strict.js',
    'expressions/dynamic-import/namespace/await-ns-get-nested-namespace-dflt-direct.js',
    'expressions/dynamic-import/namespace/await-ns-get-nested-namespace-dflt-indirect.js',
    'expressions/dynamic-import/namespace/await-ns-get-own-property-str-found-init.js',
    'expressions/dynamic-import/namespace/await-ns-prop-descs.js',
    'expressions/dynamic-import/usage-from-eval.js',
    'import/import-defer/deferred-namespace-object/exotic-object-behavior.js',
    'module-code/export-expname-binding-index.js',
    'module-code/namespace/internals/define-own-property.js',
    'module-code/namespace/internals/delete-exported-init.js',
    'module-code/namespace/internals/delete-exported-uninit.js',
    'module-code/namespace/internals/enumerate-binding-uninit.js',
    'module-code/namespace/internals/get-own-property-str-found-init.js',
    'module-code/namespace/internals/get-own-property-str-found-uninit.js',
    'module-code/namespace/internals/object-hasOwnProperty-binding-uninit.js',
    'module-code/namespace/internals/object-keys-binding-uninit.js',
    'module-code/namespace/internals/object-propertyIsEnumerable-binding-uninit.js',
  ],
  // the bytes of Vite are not in an immutable `ArrayBuffer`
  'not supported yet': [
    'import/import-bytes/bytes-from-empty.js',
    'import/import-bytes/bytes-from-js.js',
    'import/import-bytes/bytes-from-json.js',
    'import/import-bytes/bytes-from-png.js',
    'import/import-bytes/bytes-from-txt.js',
  ],
}

// Node.js creates these promises outside of the VM context
const expectedVmFailures = [
  'expressions/dynamic-import/always-create-new-promise.js',
  'expressions/dynamic-import/indirect-resolution.js',
]

// text imports, and JSON modules without named exports
const expectedFailuresWithoutImportAttributes = [
  'expressions/dynamic-import/import-attributes/2nd-param-with-type-text.js',
  'import/import-attributes/json-named-bindings.js',
  'import/import-attributes/text-empty.js',
  'import/import-attributes/text-javascript.js',
  'import/import-attributes/text-self.js',
  'import/import-attributes/text-string.js',
  'import/import-attributes/text-via-namespace.js',
]

// `import('')` is an error in Vite 8
const expectedVite8Failures = [
  'expressions/dynamic-import/import-attributes/2nd-param-evaluation-abrupt-return.js',
  'expressions/dynamic-import/import-attributes/2nd-param-evaluation-abrupt-throw.js',
]

// the parser of Rollup reads the first `await` before a regular expression as a variable
const expectedVite7Failures = ['module-code/top-level-await/await-expr-regexp.js']

// `strict` does not support `vi.spyOn` for the exports of modules, and JSON modules
// have only a default export
const expectedStrictPasses = [
  ...expectedFailures['by design'].filter(
    (file) =>
      !file.endsWith('/promise-prototype-then-not-called.js') &&
      !file.endsWith('/usage-from-eval.js'),
  ),
  ...expectedVmFailures,
  'import/import-attributes/json-named-bindings.js',
]

test.for([
  ['forks', { lazyImports: true }],
  ['forks', {}],
  ['forks', { strict: true }],
  ['vmThreads', { lazyImports: true }],
  ['vmThreads', {}],
  ['vmThreads', { strict: true, lazyImports: true }],
] as const)('modules pass test262 (%s, %o)', async ([pool, options]) => {
  const failures = await runTest262(pool, options)
  const isStrict = 'strict' in options
  const expected = [
    ...Object.values(expectedFailures).flat(),
    ...(pool === 'vmThreads' ? expectedVmFailures : []),
    ...(rolldownVersion ? expectedVite8Failures : expectedVite7Failures),
    ...(supportsImportAttributes ? [] : expectedFailuresWithoutImportAttributes),
  ].filter((file) => !isStrict || !expectedStrictPasses.includes(file))
  const fixed = expected.filter((file) => !(file in failures))
  for (const file of expected) {
    delete failures[file]
  }
  expect(failures).toEqual({})
  expect(fixed, 'remove the tests that pass from the expected failures').toEqual([])
})

async function runTest262(
  pool: 'forks' | 'vmThreads',
  options: { lazyImports?: boolean; strict?: boolean },
) {
  // every test has its own file, because some of them change global objects or their imports
  const wrappers = files.map((file, index) => {
    const root = '../../fixtures/test262'
    const code = `
      import { test } from 'vitest'
      import { runCase } from '${root}/run-case.js'
      test(${JSON.stringify(file)}, { timeout: 20_000 }, () =>
        runCase(${JSON.stringify(fixtures)}, ${JSON.stringify(file)}, () => import('${root}/language/${file}')))
    `
    return [`tests/${index}.test.js`, code]
  })
  const { results } = await runInlineTests(Object.fromEntries(wrappers), {
    pool,
    maxWorkers: 4,
    experimental: { syncModuleRunner: options },
    $viteConfig: { experimental: importAttributes },
    // the tests reject promises on purpose
    dangerouslyIgnoreUnhandledErrors: true,
  })
  const failures: Record<string, string> = {}
  let count = 0
  for (const module of results) {
    for (const testCase of module.children.allTests()) {
      count++
      const result = testCase.result()
      if (result.state !== 'passed') {
        failures[testCase.name] = result.errors?.[0].message ?? result.state
      }
    }
  }
  expect(count).toBe(files.length)
  return failures
}
