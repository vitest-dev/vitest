import type { Vitest } from 'vitest/node'
import { readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

const pools = ['forks', 'threads', 'vmThreads'] as const

const ui = {
  'package.json': JSON.stringify({ type: 'module' }),
  'src/ui/package.json': JSON.stringify({ type: 'module', sideEffects: false }),
  'src/ui/index.ts': /* ts */ `
    export { a, readB } from './a'
    export { b } from './b'
    export { c as renamed } from './c'
    export * as d from './d'
    export * from './more'
  `,
  'src/ui/a.ts': `import { b } from './b'\nexport const a = 'a'\nexport const readB = () => b`,
  'src/ui/b.ts': `export const b = 'b'`,
  'src/ui/c.ts': `export const c = () => 'c'`,
  'src/ui/d.ts': `export const value = 'd'`,
  'src/ui/more.ts': `export { e } from './e'\nexport const local = 'local'`,
  'src/ui/e.ts': `export const e = 'e'`,
}

function getTransformed(ctx: Vitest | undefined): string[] {
  const { idToModuleMap } = ctx!.vite.environments.ssr.moduleGraph
  return Array.from(idToModuleMap)
    .filter(([id, node]) => node.transformResult && /\/src\//.test(id))
    .map(([id]) => basename(id))
    .sort()
}

async function run(files: Record<string, string>, config: Record<string, unknown> = {}) {
  const result = await runInlineTests(
    { ...ui, ...files },
    { ...config, experimental: { syncModuleRunner: { lazyImports: true } } },
  )
  return { ...result, transformed: getTransformed(result.ctx) }
}

test.for(pools)(
  'transforms only the re-exported modules that the code reads (%s)',
  async (pool) => {
    const { stderr, testTree, transformed } = await run(
      {
        'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { a, e } from './src/ui'
        test('reads', () => expect([a, e]).toEqual(['a', 'e']))
      `,
      },
      { pool },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.ts': { reads: 'passed' } })
    expect(transformed).toEqual(['a.ts', 'e.ts', 'index.ts', 'more.ts'])
  },
)

test('an import is needed only if the code reads the export that uses it', async () => {
  const { stderr, testTree, transformed } = await run({
    'src/ui/components.ts': /* ts */ `
      import { a } from './a'
      import { c } from './c'
      import * as d from './d'
      import { e } from './e'
      const useC = () => c()
      const table = { e }
      export const Button = () => a
      export const Menu = () => useC() + d.value
      export const Table = () => table.e
    `,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { Button } from './src/ui/components'
      test('reads', () => expect(Button()).toBe('a'))
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { reads: 'passed' } })
  expect(transformed).toEqual(['a.ts', 'components.ts', 'e.ts'])
})

test.for(pools)('loads every module for a namespace and import() (%s)', async (pool) => {
  const { stderr, testTree, transformed } = await run(
    {
      'basic.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { b } from './src/ui'
        const names = ['a', 'b', 'd', 'e', 'local', 'readB', 'renamed']
        test('import()', async () => {
          const ui = await import('./src/ui')
          expect(b).toBe('b')
          expect(Object.keys(ui)).toEqual(names)
          expect(ui.renamed()).toBe('c')
          expect(ui.d.value).toBe('d')
          vi.spyOn(ui, 'renamed').mockReturnValue('spy')
          expect(ui.renamed()).toBe('spy')
        })
      `,
      'namespace.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import * as ui from './src/ui'
        test('namespace', () => expect(JSON.stringify({ ...ui })).toBe(
          '{"a":"a","b":"b","d":{"value":"d"},"e":"e","local":"local"}'
        ))
      `,
    },
    { pool },
  )
  expect(stderr).toBe('')
  expect(testTree()).toEqual({
    'basic.test.ts': { 'import()': 'passed' },
    'namespace.test.ts': { namespace: 'passed' },
  })
  expect(transformed).toHaveLength(7)
})

test.for([
  { pool: 'forks', isolate: false },
  { pool: 'threads', isolate: false },
  { pool: 'vmForks', isolate: true },
])('the next file in the worker reads other exports ($pool)', async (options) => {
  const file = (name: string, value: string) => /* ts */ `
    import { expect, test } from 'vitest'
    import { shared } from './src/shared'
    import { ${name} as value } from './src/ui'
    test('reads', () => {
      expect(typeof value === 'function' ? value() : value).toEqual(${JSON.stringify(value)})
      expect(shared()).toBe('b')
    })
  `
  const { stderr, testTree } = await run(
    {
      'src/shared.ts': `import * as all from './ui'\nexport const shared = () => all.b`,
      '1.test.ts': file('a', 'a'),
      '2.test.ts': file('renamed', 'c'),
      '3.test.ts': file('e', 'e'),
      '4.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import * as ui from './src/ui'
        test('all', () => expect([ui.a, ui.b, ui.renamed(), ui.d.value, ui.e]).toEqual(['a', 'b', 'c', 'd', 'e']))
      `,
    },
    { ...options, maxWorkers: 1 },
  )
  expect(stderr).toBe('')
  expect(testTree()).toEqual({
    '1.test.ts': { reads: 'passed' },
    '2.test.ts': { reads: 'passed' },
    '3.test.ts': { reads: 'passed' },
    '4.test.ts': { all: 'passed' },
  })
})

test.for(pools)('mocks of modules that the code does not read (%s)', async (pool) => {
  const { stderr, testTree } = await run(
    {
      'automock.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { a, renamed } from './src/ui'
        vi.mock('./src/ui')
        test('automock', async () => {
          const ui = await import('./src/ui')
          expect(a).toBe('a')
          expect(vi.isMockFunction(renamed)).toBe(true)
          expect(Object.keys(ui)).toEqual(['a', 'b', 'd', 'e', 'local', 'readB', 'renamed'])
          expect(vi.isMockFunction(ui.readB)).toBe(true)
        })
      `,
      'spy.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { b, renamed } from './src/ui'
        vi.mock('./src/ui', { spy: true })
        test('spy', () => {
          expect([b, renamed()]).toEqual(['b', 'c'])
          expect(renamed).toHaveBeenCalledOnce()
        })
      `,
      'original.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { a, e, renamed } from './src/ui'
        vi.mock('./src/ui', async (importOriginal) => ({ ...(await importOriginal()), a: 'mocked' }))
        test('original', () => expect([a, e, renamed()]).toEqual(['mocked', 'e', 'c']))
      `,
      'sync.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { a, e, renamed } from './src/ui'
        vi.mock('./src/ui', (importOriginal) => ({ ...importOriginal.sync(), a: 'mocked' }))
        test('sync', () => expect([a, e, renamed()]).toEqual(['mocked', 'e', 'c']))
      `,
      'leaf.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { b, readB, renamed } from './src/ui'
        vi.mock('./src/ui/b', () => ({ b: 'mocked' }))
        vi.mock('./src/ui/c')
        vi.mock('./src/ui/e')
        test('leaf', () => {
          expect([b, readB()]).toEqual(['mocked', 'mocked'])
          expect(renamed()).toBeUndefined()
        })
      `,
      'doMock.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { a } from './src/ui'
        test('doMock', async () => {
          vi.doMock('./src/ui/c')
          vi.resetModules()
          const ui = await import('./src/ui')
          expect(a).toBe('a')
          expect(vi.isMockFunction(ui.renamed)).toBe(true)
          const mock = await vi.importMock('./src/ui')
          expect(vi.isMockFunction(mock.readB)).toBe(true)
        })
      `,
    },
    { pool },
  )
  expect(stderr).toBe('')
  expect(testTree()).toEqual({
    'automock.test.ts': { automock: 'passed' },
    'doMock.test.ts': { doMock: 'passed' },
    'leaf.test.ts': { leaf: 'passed' },
    'original.test.ts': { original: 'passed' },
    'spy.test.ts': { spy: 'passed' },
    'sync.test.ts': { sync: 'passed' },
  })
})

test('two "export *" that lead to the same binding do not conflict', async () => {
  const { stderr, testTree } = await run({
    'src/ui/index.ts': `export * from './one'\nexport * from './two'`,
    'src/ui/one.ts': `export { b, e } from './b-and-e'`,
    'src/ui/b-and-e.ts': `export { b } from './b'\nexport { e } from './e'`,
    'src/ui/two.ts': `export { b } from './b'\nexport { a } from './a'`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { a, b } from './src/ui'
      test('reads', () => expect([a, b]).toEqual(['a', 'b']))
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { reads: 'passed' } })
})

test('only the errors of the modules that the code reads are reported', async () => {
  const files = {
    'src/ui/b.ts': `export const other = 'b'`,
    'src/ui/c.ts': `export const c = = 1`,
    'src/ui/a.ts': `export const a = 'a'\nexport const readB = 1`,
    'unused.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { a } from './src/ui'
      test('reads', () => expect(a).toBe('a'))
    `,
    'missing.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { b } from './src/ui'
      test('reads', () => expect(b).toBe('b'))
    `,
    'syntax.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { renamed } from './src/ui'
      test('reads', () => expect(renamed).toBe(1))
    `,
  }
  const { errorTree } = await run(files)
  // the other lines of a syntax error depend on the version of Vite
  const errors = JSON.stringify(errorTree(), (_, value) =>
    typeof value === 'string' ? value.split('\n')[0] : value,
  )
  expect(JSON.parse(errors)).toMatchInlineSnapshot(`
    {
      "missing.test.ts": {
        "__module_errors__": [
          "The requested module '/src/ui/b.ts' does not provide an export named 'b'",
        ],
      },
      "syntax.test.ts": {
        "__module_errors__": [
          "Transform failed with 1 error:",
        ],
      },
      "unused.test.ts": {
        "reads": "passed",
      },
    }
  `)
})

test('top-level await in a module that a later import needs', async () => {
  const { stderr, testTree } = await run({
    'src/ui/c.ts': `const value = await Promise.resolve('c')\nexport const c = () => value`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { a } from './src/ui'
      test('reads', async () => {
        expect(a).toBe('a')
        const ui = await import('./src/ui')
        expect(ui.renamed()).toBe('c')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { reads: 'passed' } })
})

test.for([
  { pool: 'forks', isolate: true },
  { pool: 'threads', isolate: false },
  { pool: 'vmThreads', isolate: true },
])('a rerun in watch mode gets the new code ($pool)', async ({ pool, isolate }) => {
  const file = (name: string) => /* ts */ `
    import { test } from 'vitest'
    import { a, b } from './src/ui'
    import { value } from './src/value'
    test('logs', () => console.log('${name}:', a, b, value))
  `
  const { fs, vitest } = await runInlineTests(
    {
      ...ui,
      'src/value.ts': `import { inner } from './inner'\nexport const value = inner`,
      'src/inner.ts': `export const inner = 'inner'`,
      'first.test.ts': file('first'),
      'second.test.ts': file('second'),
    },
    {
      watch: true,
      pool,
      isolate,
      reporters: ['default'],
      experimental: { syncModuleRunner: { lazyImports: true } },
    },
  )
  const getLogs = () => vitest.stdout.match(/(?:first|second): .+/g)?.sort()
  await vitest.waitForStdout('Waiting for file changes')
  expect(getLogs()).toEqual(['first: a b inner', 'second: a b inner'])

  vitest.resetOutput()
  fs.editFile('src/inner.ts', (code) => code.replace(`'inner'`, `'edited'`))
  await vitest.waitForStdout('Waiting for file changes')
  expect(getLogs()).toEqual(['first: a b edited', 'second: a b edited'])

  // the barrel gets the name from another module, that was not transformed before
  vitest.resetOutput()
  fs.editFile('src/ui/index.ts', (code) =>
    code
      .replace(`export { b } from './b'`, `export { value as b } from './d'`)
      .replace(`export * as d from './d'`, ''),
  )
  await vitest.waitForStdout('Waiting for file changes')
  expect(getLogs()).toEqual(['first: a d edited', 'second: a d edited'])
  expect(vitest.stderr).toBe('')
})

test('the file with the code does not keep the old code in watch mode', async () => {
  const { ctx, fs, vitest } = await runInlineTests(
    {
      'src/value.ts': `export const value = '0'\n// ${'a'.repeat(10_000)}`,
      'basic.test.ts': /* ts */ `
        import { test } from 'vitest'
        import { value } from './src/value'
        test('logs', () => console.log('value:', value))
      `,
    },
    {
      watch: true,
      reporters: ['default'],
      experimental: { syncModuleRunner: { lazyImports: true } },
    },
  )
  await vitest.waitForStdout('Waiting for file changes')
  const { tmpDir } = ctx!.projects[0]
  const getFiles = () => readdirSync(tmpDir).filter((file) => file.startsWith('modules-'))
  const size = statSync(join(tmpDir, getFiles()[0])).size

  for (let run = 1; run <= 8; run++) {
    vitest.resetOutput()
    fs.editFile('src/value.ts', (code) => code.replace(/'\d'/, `'${run}'`))
    await vitest.waitForStdout('Waiting for file changes')
    expect(vitest.stdout).toContain(`value: ${run}`)
  }
  expect(vitest.stderr).toBe('')
  expect(getFiles()).toHaveLength(1)
  expect(statSync(join(tmpDir, getFiles()[0])).size).toBeLessThan(size * 4)
})
