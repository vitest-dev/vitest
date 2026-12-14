import { expect, test } from 'vitest'
import { runInlineTests, runVitest } from '#test-utils'

const structure = {
  'vitest.config.js': {
    test: {
      fsModuleCache: true,
      fsModuleCachePath: './node_modules/.vitest-fs-cache',
    },
  },
  'src/a.ts': /* ts */ `
    import { value } from './b'
    export const double = value * 2
  `,
  'src/b.ts': `export const value = 1`,
  'src/a.test.ts': /* ts */ `
    import { expect, test } from 'vitest'
    import { double } from './a'
    test('doubles', () => {
      expect(double).toBe(2)
    })
  `,
}

function cacheRow(stdout: string) {
  return stdout
    .split('\n')
    .find((line) => line.trimStart().startsWith('Cache '))
    ?.trim()
}

test('the summary shows how many modules were read from the cache', async () => {
  const cold = await runInlineTests(structure)
  expect(cold.stderr).toBe('')
  expect(cacheRow(cold.stdout)).toMatchInlineSnapshot(
    `"Cache  3 transformed · saved to node_modules/.vitest-fs-cache"`,
  )
  await cold.ctx?.close()

  const warm = await runVitest({ root: cold.root })
  expect(warm.stderr).toBe('')
  expect(cacheRow(warm.stdout)).toMatchInlineSnapshot(`"Cache  3 from disk"`)
  await warm.ctx?.close()

  cold.fs.editFile('src/b.ts', (content) => `${content}\n`)
  const edited = await runVitest({ root: cold.root })
  expect(edited.stderr).toBe('')
  expect(cacheRow(edited.stdout)).toMatchInlineSnapshot(`"Cache  2 from disk, 1 transformed"`)
})

test('the summary does not say where the cache is saved after a lockfile change', async () => {
  const first = await runInlineTests({
    ...structure,
    'node_modules/.pnpm/lock.yaml': 'lockfile generation 1',
  })
  expect(first.stderr).toBe('')
  await first.ctx?.close()

  first.fs.editFile('node_modules/.pnpm/lock.yaml', () => 'lockfile generation 2')
  const second = await runVitest({ root: first.root })
  expect(second.stderr).toBe('')
  expect(cacheRow(second.stdout)).toMatchInlineSnapshot(`"Cache  3 transformed"`)
})

test('the summary has no cache row when the cache is disabled', async () => {
  const { stderr, stdout, errorTree } = await runInlineTests(structure, { fsModuleCache: false })
  expect(stderr).toBe('')
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "doubles": "passed",
      },
    }
  `)
  expect(cacheRow(stdout)).toBeUndefined()
})

test('a rerun in watch mode counts only the modules of the rerun', async () => {
  const { fs, vitest } = await runInlineTests(structure, { watch: true })
  await vitest.waitForStdout('Waiting for file changes')
  vitest.resetOutput()

  fs.editFile('src/b.ts', (content) => `${content}\n`)
  await vitest.waitForStdout('Waiting for file changes')
  expect(cacheRow(vitest.stdout)).toMatchInlineSnapshot(`"Cache  2 from disk, 1 transformed"`)
})
