import { readFileSync, rmSync } from 'node:fs'
import { relative } from 'pathe'
import { expect, test } from 'vitest'
import { runInlineTests, runVitest } from '../../test-utils'

const recorded = { cache: true, experimental: { recordDependencies: true, vcsProvider: 'mtime' } }
const sinceLastRun = { cache: true, $cliOptions: { sinceLastRun: true } }

function testFile(name: string, imports = '') {
  return `
    ${imports}
    import { test } from 'vitest'
    test('${name}', () => {})
  `
}

function affectedSummary(stdout: string) {
  return stdout.split('\n').find((line) => line.includes('Affected'))
}

const files = {
  'src/helper.js': 'export {}',
  'src/other.js': 'export {}',
  'a.test.js': testFile('a', `import './src/helper.js'`),
  'b.test.js': testFile('b', `import './src/other.js'`),
}

test('runs the tests that loaded a file modified after their last run', async () => {
  const { fs, stderr } = await runInlineTests(files, recorded)
  expect(stderr).toBe('')

  fs.editFile('src/helper.js', () => 'export const helper = 1')
  const changed = await runVitest({ root: fs.root, ...recorded, changed: true })
  expect(changed.stderr).toBe('')
  expect(changed.testTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "a": "passed",
      },
    }
  `)

  // the run above recorded the file again, so nothing is newer than the records
  const unchanged = await runVitest({ root: fs.root, ...recorded, changed: true })
  expect(unchanged.stderr).toBe('')
  expect(unchanged.ctx!._sourceFilterResult).toEqual({ affected: 0, total: 2, failed: 0 })
})

test('a deleted dependency and a modified config file are detected', async () => {
  const { fs, stderr } = await runInlineTests(
    { ...files, 'vitest.config.js': { test: recorded } },
    recorded,
  )
  expect(stderr).toBe('')

  rmSync(fs.resolveFile('src/other.js'))
  const deleted = await runVitest({ root: fs.root, ...recorded, changed: true })
  expect(deleted.errorTree()).toMatchInlineSnapshot(`
    {
      "b.test.js": {
        "__module_errors__": [
          "Cannot find module './src/other.js' imported from <root>/b.test.js",
        ],
      },
    }
  `)

  fs.editFile('vitest.config.js', (content) => `${content}\n`)
  const configChanged = await runVitest({ root: fs.root, ...recorded, changed: true })
  expect(Object.keys(configChanged.testTree()).sort()).toEqual(['a.test.js', 'b.test.js'])
})

test('a test file without a record runs', async () => {
  const { fs, stderr } = await runInlineTests(files, recorded)
  expect(stderr).toBe('')

  fs.createFile('c.test.js', testFile('c'))
  const changed = await runVitest({ root: fs.root, ...recorded, changed: true })
  expect(changed.stderr).toBe('')
  expect(Object.keys(changed.testTree())).toEqual(['c.test.js'])
})

test('every test runs without recorded dependencies', async () => {
  const { testTree, stderr } = await runInlineTests(files, {
    cache: true,
    experimental: { vcsProvider: 'mtime' },
    changed: true,
  })
  expect(stderr).toBe('')
  expect(Object.keys(testTree()).sort()).toEqual(['a.test.js', 'b.test.js'])
})

test('a custom provider receives the dependencies of the test files', async () => {
  const { fs, stderr } = await runInlineTests(
    {
      ...files,
      'vitest.config.js': `
        import { writeFileSync } from 'node:fs'
        import { relative, sep } from 'node:path'
        export default {
          test: {
            cache: true,
            experimental: {
              recordDependencies: true,
              vcsProvider: {
                async findChangedFiles({ root, resolver }) {
                  const dependencies = await resolver.getDependencies()
                  const files = dependencies
                    .map(({ file, recordedAt }) => [relative(root, file).split(sep).join('/'), typeof recordedAt])
                    .filter(([file]) => !file.startsWith('..'))
                    .sort()
                  writeFileSync(new URL('./dependencies.json', import.meta.url), JSON.stringify(files))
                  return []
                },
              },
            },
          },
        }
      `,
    },
    { cache: true },
  )
  expect(stderr).toBe('')

  const changed = await runVitest({ root: fs.root, cache: true, changed: true })
  expect(changed.stderr).toBe('')
  expect(changed.ctx!._sourceFilterResult).toEqual({ affected: 0, total: 2, failed: 0 })
  expect(JSON.parse(readFileSync(fs.resolveFile('dependencies.json'), 'utf-8')))
    .toMatchInlineSnapshot(`
      [
        [
          "a.test.js",
          "number",
        ],
        [
          "b.test.js",
          "number",
        ],
        [
          "src/helper.js",
          "number",
        ],
        [
          "src/other.js",
          "number",
        ],
        [
          "vitest.config.js",
          "number",
        ],
      ]
    `)
})

test('coverage of changed files uses the dependencies of the run', async () => {
  const coverage = { enabled: true, provider: 'v8', reporter: ['json'], changed: true } as const
  const { fs, stderr } = await runInlineTests(files, recorded)
  expect(stderr).toBe('')

  fs.editFile('src/helper.js', () => 'export const helper = 1')
  const changed = await runVitest({ root: fs.root, ...recorded, coverage })
  expect(changed.stderr).toBe('')
  const report = JSON.parse(readFileSync(fs.resolveFile('coverage/coverage-final.json'), 'utf-8'))
  expect(Object.keys(report).map((file) => relative(fs.root, file))).toEqual(['src/helper.js'])
})

test('--since-last-run records the dependencies and runs the affected tests', async () => {
  // the first run has no records, so every test runs
  const { fs, stderr, testTree } = await runInlineTests(files, sinceLastRun)
  expect(stderr).toBe('')
  expect(Object.keys(testTree()).sort()).toEqual(['a.test.js', 'b.test.js'])

  fs.editFile('src/other.js', () => 'export const other = 1')
  const changed = await runVitest({ root: fs.root, ...sinceLastRun })
  expect(changed.stderr).toBe('')
  expect(Object.keys(changed.testTree())).toEqual(['b.test.js'])

  const unchanged = await runVitest({ root: fs.root, ...sinceLastRun })
  expect(unchanged.stderr).toBe('')
  expect(unchanged.ctx!._sourceFilterResult).toEqual({ affected: 0, total: 2, failed: 0 })
})

test('--since-last-run reruns the suite when a forceRerunTriggers file changes', async () => {
  const config = { ...sinceLastRun, forceRerunTriggers: ['**/fixtures/**'] }
  const { fs, stderr } = await runInlineTests(
    {
      ...files,
      'fixtures/data.json': JSON.stringify({ expected: 1 }),
      'reads-fixture.test.js': `
        import { readFileSync } from 'node:fs'
        import { expect, test } from 'vitest'
        test('reads fixture', () => {
          const fixture = readFileSync(new URL('./fixtures/data.json', import.meta.url), 'utf-8')
          expect(JSON.parse(fixture).expected).toBe(1)
        })
      `,
    },
    config,
  )
  expect(stderr).toBe('')

  fs.editFile('fixtures/data.json', () => JSON.stringify({ expected: 2 }))
  const changed = await runVitest({ root: fs.root, ...config })
  expect(changed.errorTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "a": "passed",
      },
      "b.test.js": {
        "b": "passed",
      },
      "reads-fixture.test.js": {
        "reads fixture": [
          "expected 2 to be 1 // Object.is equality",
        ],
      },
    }
  `)
})

test('--since-last-run reruns the suite when a forceRerunTriggers file is deleted', async () => {
  const config = { ...sinceLastRun, forceRerunTriggers: ['**/fixtures/**'] }
  const { fs, stderr } = await runInlineTests(
    {
      ...files,
      'fixtures/data.json': JSON.stringify({ expected: 1 }),
      'reads-fixture.test.js': `
        import { readFileSync } from 'node:fs'
        import { test } from 'vitest'
        test('reads fixture', () => {
          readFileSync(new URL('./fixtures/data.json', import.meta.url), 'utf-8')
        })
      `,
    },
    config,
  )
  expect(stderr).toBe('')

  rmSync(fs.resolveFile('fixtures/data.json'))
  const changed = await runVitest({ root: fs.root, ...config })
  expect(Object.keys(changed.testTree()).sort()).toEqual([
    'a.test.js',
    'b.test.js',
    'reads-fixture.test.js',
  ])
  expect(changed.errorTree()['reads-fixture.test.js']).toMatchInlineSnapshot(`
    {
      "reads fixture": [
        "ENOENT: no such file or directory, open '<root>/fixtures/data.json'",
      ],
    }
  `)
})

test('--since-last-run ignores virtual modules with an absolute id', async () => {
  const { fs, stderr, testTree } = await runInlineTests(
    {
      'environment.js': `
        export default {
          name: 'client',
          viteEnvironment: 'client',
          setup: () => ({ teardown() {} }),
        }
      `,
      'vitest.config.js': `
        export default {
          plugins: [{
            name: 'virtual',
            resolveId: (id) => id === '/@virtual' ? id : undefined,
            load: (id) => id === '/@virtual' ? 'export {}' : undefined,
          }],
          test: { environment: './environment.js' },
        }
      `,
      'src/hot.js': 'if (import.meta.hot) import.meta.hot.accept()',
      'hot.test.js': testFile('hot', `import './src/hot.js'`),
      'virtual.test.js': testFile('virtual', `import '/@virtual'`),
    },
    sinceLastRun,
  )
  expect(stderr).toBe('')
  expect(Object.keys(testTree()).sort()).toEqual(['hot.test.js', 'virtual.test.js'])

  const unchanged = await runVitest({ root: fs.root, ...sinceLastRun })
  expect(unchanged.stderr).toBe('')
  expect(unchanged.ctx!._sourceFilterResult).toEqual({ affected: 0, total: 2, failed: 0 })

  fs.editFile('src/hot.js', (content) => `${content}\n`)
  const changed = await runVitest({ root: fs.root, ...sinceLastRun })
  expect(changed.stderr).toBe('')
  expect(Object.keys(changed.testTree())).toEqual(['hot.test.js'])
})

test('--since-last-run runs a failed test file until it passes', async () => {
  const database = { DATABASE_URL: 'postgres://localhost:5432/test' }
  const { fs, errorTree } = await runInlineTests(
    {
      ...files,
      'b.test.js': `
        import { expect, test } from 'vitest'
        test('b', () => {
          expect(process.env.DATABASE_URL).toBeDefined()
        })
      `,
    },
    sinceLastRun,
  )
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "a": "passed",
      },
      "b.test.js": {
        "b": [
          "expected undefined to be defined",
        ],
      },
    }
  `)

  const failed = await runVitest({ root: fs.root, ...sinceLastRun })
  expect(failed.exitCode).toBe(1)
  expect(failed.errorTree()).toMatchInlineSnapshot(`
    {
      "b.test.js": {
        "b": [
          "expected undefined to be defined",
        ],
      },
    }
  `)
  expect(affectedSummary(failed.stdout)).toMatchInlineSnapshot(
    `"   Affected  1 of 2 test files (related to 0 changed files, 1 previously failed)"`,
  )

  // --related does not compare with the last run, so the failed file does not run
  const related = await runVitest({ root: fs.root, ...recorded, related: ['src/helper.js'] })
  expect(related.stderr).toBe('')
  expect(Object.keys(related.testTree())).toEqual(['a.test.js'])

  const fixed = await runVitest({ root: fs.root, ...sinceLastRun, env: database })
  expect(fixed.stderr).toBe('')
  expect(fixed.testTree()).toMatchInlineSnapshot(`
    {
      "b.test.js": {
        "b": "passed",
      },
    }
  `)

  const passed = await runVitest({ root: fs.root, ...sinceLastRun, env: database })
  expect(passed.stderr).toBe('')
  expect(passed.ctx!._sourceFilterResult).toEqual({ affected: 0, total: 2, failed: 0 })
})

test('--since-last-run requires the cache', async () => {
  const { stderr } = await runInlineTests(files, { ...sinceLastRun, cache: false })
  expect(stderr.split('\n')[0]).toMatchInlineSnapshot(
    `"Error: The "--since-last-run" flag requires the "cache" option to store the dependencies of the test files."`,
  )
})
