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
  'by design': [
    // the module loader waits for its own promises
    'expressions/dynamic-import/import-defer/import-defer-transitive-async-module/promise-prototype-then-not-called.js',
    // `import()` in the code of `eval` is not transformed
    'expressions/dynamic-import/usage-from-eval.js',
    // the namespace has the key `util.inspect.custom`, so a log does not run the module
    'import/import-defer/deferred-namespace-object/exotic-object-behavior.js',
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

// text imports
const expectedFailuresWithoutImportAttributes = [
  'expressions/dynamic-import/import-attributes/2nd-param-with-type-text.js',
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

test.for([
  ['forks', true],
  ['forks', false],
  ['vmThreads', true],
  ['vmThreads', false],
] as const)('modules pass test262 (%s, lazyImports: %s)', async ([pool, lazyImports]) => {
  const failures = await runTest262(pool, lazyImports)
  const expected = [
    ...Object.values(expectedFailures).flat(),
    ...(rolldownVersion ? expectedVite8Failures : expectedVite7Failures),
    ...(supportsImportAttributes ? [] : expectedFailuresWithoutImportAttributes),
  ]
  const fixed = expected.filter((file) => !(file in failures))
  for (const file of expected) {
    delete failures[file]
  }
  expect(failures).toEqual({})
  expect(fixed, 'remove the tests that pass from the expected failures').toEqual([])
})

async function runTest262(pool: 'forks' | 'vmThreads', lazyImports: boolean) {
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
    experimental: { syncModuleRunner: { lazyImports } },
    // like in Node.js, JSON modules have only a default export
    $viteConfig: { experimental: importAttributes, json: { namedExports: false } },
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
