import type { RunVitestConfig } from '../../../test-utils'
import { expect, test } from 'vitest'
import { runInlineTests } from '../../../test-utils'

const slowImport = `await new Promise(resolve => setTimeout(resolve, 600))`

const files = {
  'a.test.js': `
    import { test } from 'vitest'
    test('first', { tags: ['unit'] }, () => {})
  `,
  'b.test.js': `
    import { test } from 'vitest'
    ${slowImport}
    test('second', () => {})
  `,
}

const filesWithOnly = {
  ...files,
  'a.test.js': `
    import { test } from 'vitest'
    test.only('first', () => {})
  `,
}

function runWithHints(structure: Record<string, string>, config: RunVitestConfig) {
  return runInlineTests(structure, {
    tags: [{ name: 'unit' }],
    experimental: { diagnostics: { preParse: true } },
    ...config,
  })
}

function getHint(stdout: string) {
  const lines = stdout.split('\n')
  const start = lines.findIndex((line) => line.includes('Pre-parse'))
  if (start === -1) {
    return null
  }
  return lines
    .slice(start, start + 3)
    .join('\n')
    .replace(/~\S+ faster/, '~<time> faster')
}

test('suggests preParse when -t does not match any test in a slow file', async () => {
  const { stdout, stderr } = await runWithHints(files, { testNamePattern: 'first' })

  expect(stderr).toBe('')
  expect(getHint(stdout)).toMatchInlineSnapshot(`
    "  Pre-parse  1 of 2 test files have no tests matching -t
                 ~<time> faster with --preParse — skips these files without running them
                 learn more: https://vitest.dev/config/preparse"
  `)
})

test('suggests preParse when --tags-filter does not match any test in a slow file', async () => {
  const { stdout, stderr } = await runWithHints(files, { tagsFilter: ['unit'] })

  expect(stderr).toBe('')
  expect(getHint(stdout)).toMatchInlineSnapshot(`
    "  Pre-parse  1 of 2 test files have no tests matching --tags-filter
                 ~<time> faster with --preParse — skips these files without running them
                 learn more: https://vitest.dev/config/preparse"
  `)
})

test('suggests preParse when .only is used in another file', async () => {
  const { stdout, stderr } = await runWithHints(filesWithOnly, { allowOnly: true })

  expect(stderr).toBe('')
  expect(getHint(stdout)).toMatchInlineSnapshot(`
    "  Pre-parse  1 of 2 test files have no tests matching .only
                 ~<time> faster with --preParse — skips these files without running them
                 learn more: https://vitest.dev/config/preparse"
  `)
})

test('suggests preParse only after the initial run in watch mode', async () => {
  const { vitest, fs, stderr } = await runWithHints(files, {
    testNamePattern: 'first',
    watch: true,
  })

  await vitest.waitForStdout('Waiting for file changes')
  expect(stderr).toBe('')
  expect(getHint(vitest.stdout)).not.toBe(null)

  vitest.resetOutput()
  fs.editFile('b.test.js', (content) => `${content}\n`)

  await vitest.waitForStdout('Waiting for file changes')
  expect(getHint(vitest.stdout)).toBe(null)
})

test.for<[name: string, structure: Record<string, string>, config: RunVitestConfig]>([
  ['there are no filters', files, {}],
  ['every file has a matching test', files, { testNamePattern: 'first|second' }],
  [
    'the skipped file is fast',
    { ...files, 'b.test.js': files['b.test.js'].replace(slowImport, '') },
    { testNamePattern: 'first' },
  ],
  ['preParse is enabled', files, { testNamePattern: 'first', preParse: true }],
  ['preParse is explicitly disabled', files, { testNamePattern: 'first', preParse: false }],
  [
    'the hint is disabled',
    files,
    { testNamePattern: 'first', experimental: { diagnostics: { preParse: false } } },
  ],
  [
    'all hints are disabled',
    files,
    { testNamePattern: 'first', experimental: { diagnostics: false } },
  ],
])('does not suggest preParse when %s', async ([, structure, config]) => {
  const { stdout, stderr } = await runWithHints(structure, config)

  expect(stderr).toBe('')
  expect(getHint(stdout)).toBe(null)
})
