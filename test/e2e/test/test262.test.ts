import { globSync } from 'node:fs'
import { join } from 'pathe'
import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests } from '#test-utils'

// The module tests of ECMAScript, `node scripts/update-test262.js` updates them.
const fixtures = join(import.meta.dirname, '../fixtures/test262')
const files = globSync('**/*.js', { cwd: join(fixtures, 'language') })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => !file.includes('_FIXTURE'))
  .sort()

const expectedFailures = {
  // `vi.spyOn` needs configurable exports, so a namespace is an object with getters,
  // and `import()` in the code of `eval` is not transformed
  'by design': [
    'expressions/dynamic-import/namespace/await-ns-define-own-property.js',
    'expressions/dynamic-import/namespace/await-ns-delete-exported-init-strict.js',
    'expressions/dynamic-import/namespace/await-ns-get-nested-namespace-dflt-direct.js',
    'expressions/dynamic-import/namespace/await-ns-get-nested-namespace-dflt-indirect.js',
    'expressions/dynamic-import/namespace/await-ns-get-own-property-str-found-init.js',
    'expressions/dynamic-import/namespace/await-ns-prop-descs.js',
    'expressions/dynamic-import/usage-from-eval.js',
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
  bug: ['import/import-attributes/json-invalid.js'],
  // `import defer`, text and bytes imports, the options of `import()`,
  // and JSON modules without named exports
  'not supported yet': [
    'expressions/dynamic-import/import-attributes/2nd-param-evaluation-abrupt-return.js',
    'expressions/dynamic-import/import-attributes/2nd-param-evaluation-abrupt-throw.js',
    'expressions/dynamic-import/import-attributes/2nd-param-get-with-error.js',
    'expressions/dynamic-import/import-attributes/2nd-param-non-object.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-enumeration-abrupt.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-enumeration-enumerable.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-non-object.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-type-text.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-value-abrupt.js',
    'expressions/dynamic-import/import-attributes/2nd-param-with-value-non-string.js',
    'expressions/dynamic-import/import-defer/import-defer-async-module/main.js',
    'expressions/dynamic-import/import-defer/import-defer-transitive-async-module/main.js',
    'expressions/dynamic-import/import-defer/import-defer-transitive-async-module/promise-prototype-then-not-called.js',
    'expressions/dynamic-import/import-defer/sync-dependency-of-deferred-async-module/main.js',
    'expressions/dynamic-import/import-defer/sync/main.js',
    'import/import-attributes/json-named-bindings.js',
    'import/import-attributes/text-empty.js',
    'import/import-attributes/text-javascript.js',
    'import/import-attributes/text-self.js',
    'import/import-attributes/text-string.js',
    'import/import-attributes/text-via-namespace.js',
    'import/import-bytes/bytes-from-empty.js',
    'import/import-bytes/bytes-from-js.js',
    'import/import-bytes/bytes-from-json.js',
    'import/import-bytes/bytes-from-png.js',
    'import/import-bytes/bytes-from-txt.js',
    'import/import-defer/deferred-namespace-object/exotic-object-behavior.js',
    'import/import-defer/deferred-namespace-object/identity.js',
    'import/import-defer/deferred-namespace-object/json-module.js',
    'import/import-defer/deferred-namespace-object/reexport-deferred-ns-evaluation.js',
    'import/import-defer/deferred-namespace-object/to-string-tag.js',
    'import/import-defer/errors/get-other-while-dep-evaluating-async/main.js',
    'import/import-defer/errors/get-other-while-dep-evaluating/main.js',
    'import/import-defer/errors/get-other-while-evaluating-async/main.js',
    'import/import-defer/errors/get-other-while-evaluating/main.js',
    'import/import-defer/errors/get-self-while-defer-evaluating/main.js',
    'import/import-defer/errors/get-self-while-evaluating-async/main.js',
    'import/import-defer/errors/get-self-while-evaluating.js',
    'import/import-defer/errors/module-throws/defer-import-after-evaluation.js',
    'import/import-defer/errors/module-throws/third-party-evaluation-after-defer-import.js',
    'import/import-defer/errors/module-throws/trigger-evaluation.js',
    'import/import-defer/evaluation-sync/import-defer-does-not-evaluate.js',
    'import/import-defer/evaluation-sync/module-imported-defer-and-eager.js',
    'import/import-defer/evaluation-top-level-await/async-cycle-dependency-of-deferred-module/main.js',
    'import/import-defer/evaluation-top-level-await/flattening-order/main.js',
    'import/import-defer/evaluation-top-level-await/import-defer-transitive-async-module/main.js',
    'import/import-defer/evaluation-top-level-await/sync-dependency-of-deferred-async-module/main.js',
  ],
}

// Node.js creates these promises outside of the VM context
const expectedVmFailures = [
  'expressions/dynamic-import/always-create-new-promise.js',
  'expressions/dynamic-import/indirect-resolution.js',
]

// the parser of Rollup reads the first `await` before a regular expression as a variable
const expectedVite7Failures = ['module-code/top-level-await/await-expr-regexp.js']

test.for(['forks', 'vmThreads'] as const)('modules pass test262 (%s)', async (pool) => {
  const failures = await runTest262(pool)
  const expected = [
    ...Object.values(expectedFailures).flat(),
    ...(pool === 'vmThreads' ? expectedVmFailures : []),
    ...(rolldownVersion ? [] : expectedVite7Failures),
  ]
  const fixed = expected.filter((file) => !(file in failures))
  for (const file of expected) {
    delete failures[file]
  }
  expect(failures).toEqual({})
  expect(fixed, 'remove the tests that pass from the expected failures').toEqual([])
})

async function runTest262(pool: 'forks' | 'vmThreads') {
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
    experimental: { lazyImports: true },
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
