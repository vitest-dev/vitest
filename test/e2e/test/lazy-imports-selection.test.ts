import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

const evaluatedUtils = /* ts */ `
export function evaluated() {
  const modules = globalThis.__vitest_worker__.evaluatedModules.idToModuleMap
  return Array.from(modules.values())
    .filter((module) => module.evaluated && module.file.includes('/src/'))
    .map((module) => module.file.split('/src/')[1])
    .sort()
}
`

// prints the modules that ran before the test and the modules that the test ran
function testFile(name: string, imports: string, body: string, options = '') {
  return /* ts */ `
    import { expect, test, vi } from 'vitest'
    import { evaluated } from './utils'
    ${imports}
    ${options}
    test('${name}', async () => {
      const before = evaluated()
      ${body}
      const inTest = evaluated().filter((file) => !before.includes(file))
      console.log('STATE ${name} ' + JSON.stringify({ before, inTest }))
    })
  `
}

function readStates(stdout: string) {
  const states: Record<string, { before: string; inTest: string }> = {}
  for (const line of stdout.split('\n')) {
    const match = /STATE (\S+) (.*)/.exec(line)
    if (match) {
      const { before, inTest } = JSON.parse(match[2])
      states[match[1]] = { before: before.join(', '), inTest: inTest.join(', ') }
    }
  }
  return Object.fromEntries(Object.entries(states).sort(([a], [b]) => a.localeCompare(b)))
}

const sources = {
  'src/pdf.ts': `export function toPdf() { return 'pdf' }`,
  'src/csv.ts': `export function toCsv() { return 'csv' }`,
  'src/ui/index.ts': `export { Button } from './Button'\nexport { Table } from './Table'`,
  'src/ui/Button.ts': `export const Button = 'button'`,
  'src/ui/Table.ts': `export const Table = 'table'`,
  'utils.ts': evaluatedUtils,
}

test('the modules that the code refers to run before the tests', async () => {
  const { stderr, stdout } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    ...sources,
    'src/star/index.ts': `export * from './a'\nexport * from './b'`,
    'src/star/a.ts': `export const a = 'a'`,
    'src/star/b.ts': `export const b = 'b'`,
    'src/report.ts': /* ts */ `
      import { toPdf } from './pdf'
      import { toCsv } from './csv'
      export function summary() { return 'summary' }
      export function exportPdf() { return toPdf() }
      export function exportCsv(enabled: boolean) { return enabled ? toCsv() : '' }
    `,
    'src/service.ts': /* ts */ `
      import { toPdf } from './pdf'
      import { toCsv } from './csv'
      export class Report {
        summary() { return 'summary' }
        pdf() { return toPdf() }
      }
      export function csvOnly() { return toCsv() }
    `,
    'src/def.ts': /* ts */ `
      import { toPdf } from './pdf'
      export default function () { return toPdf() }
      export const other = 1
    `,
    'src/alias.ts': /* ts */ `
      import { toPdf } from './pdf'
      import { toCsv } from './csv'
      function a() { return toPdf() }
      function c() { return toCsv() }
      export { a as b, c }
    `,
    'src/pure-call.ts': /* ts */ `
      import { toPdf } from './pdf'
      function make() { return toPdf() }
      export const made = /*#__PURE__*/ make()
      export const x = 1
    `,
    'src/mocked.ts': `import { toPdf } from './pdf'\nexport function exportPdf() { return toPdf() }`,
    'src/tla.ts': `await 0\nexport const t = 1`,
    'src/uses-tla.ts': `import { t } from './tla'\nexport const u = t + 1`,
    'src/fx/index.ts': `export { used } from './used'\nexport { unused } from './unused'`,
    'src/fx/used.ts': `export const used = 1`,
    'src/fx/unused.ts': `import './effect'\nexport const unused = 1`,
    'src/fx/effect.ts': `(globalThis as any).effect = true`,
    'barrel.test.ts': testFile(
      'barrel',
      `import { Button } from './src/ui'`,
      `expect(Button).toBe('button')`,
    ),
    'star.test.ts': testFile('star', `import { a } from './src/star'`, `expect(a).toBe('a')`),
    'namespace-member.test.ts': testFile(
      'namespace-member',
      `import * as ui from './src/ui'`,
      `expect(ui.Button).toBe('button')`,
    ),
    'namespace-escape.test.ts': testFile(
      'namespace-escape',
      `import * as ui from './src/ui'`,
      `expect(Object.keys(ui)).toEqual(['Button', 'Table'])`,
    ),
    'unused-function.test.ts': testFile(
      'unused-function',
      `import { summary } from './src/report'`,
      `expect(summary()).toBe('summary')`,
    ),
    'branch.test.ts': testFile(
      'branch',
      `import { exportCsv } from './src/report'`,
      `expect(exportCsv(false)).toBe('')`,
    ),
    'class.test.ts': testFile(
      'class',
      `import { Report } from './src/service'`,
      `expect(new Report().summary()).toBe('summary')`,
    ),
    'default-unused.test.ts': testFile(
      'default-unused',
      `import { other } from './src/def'`,
      `expect(other).toBe(1)`,
    ),
    'default-used.test.ts': testFile(
      'default-used',
      `import render from './src/def'`,
      `expect(render()).toBe('pdf')`,
    ),
    'alias.test.ts': testFile(
      'alias',
      `import { b } from './src/alias'`,
      `expect(b()).toBe('pdf')`,
    ),
    'pure-call.test.ts': testFile(
      'pure-call',
      `import { x } from './src/pure-call'`,
      `expect(x).toBe(1)`,
    ),
    'dynamic.test.ts': testFile(
      'dynamic',
      ``,
      `const ui = await import('./src/ui')\n expect(ui.Button).toBe('button')`,
    ),
    'automock.test.ts': testFile(
      'automock',
      `import { exportPdf } from './src/mocked'`,
      `expect(exportPdf()).toBeUndefined()`,
      `vi.mock('./src/pdf')`,
    ),
    'tla.test.ts': testFile('tla', `import { u } from './src/uses-tla'`, `expect(u).toBe(2)`),
    'effect.test.ts': testFile(
      'effect',
      `import { used } from './src/fx'`,
      `expect(used).toBe(1)\n expect((globalThis as any).effect).toBe(true)`,
    ),
  })
  expect(stderr).toBe('')
  expect(readStates(stdout)).toMatchInlineSnapshot(`
    {
      "alias": {
        "before": "alias.ts, pdf.ts",
        "inTest": "",
      },
      "automock": {
        "before": "mocked.ts, pdf.ts",
        "inTest": "",
      },
      "barrel": {
        "before": "ui/Button.ts, ui/index.ts",
        "inTest": "",
      },
      "branch": {
        "before": "csv.ts, report.ts",
        "inTest": "",
      },
      "class": {
        "before": "pdf.ts, service.ts",
        "inTest": "",
      },
      "default-unused": {
        "before": "def.ts",
        "inTest": "",
      },
      "default-used": {
        "before": "def.ts, pdf.ts",
        "inTest": "",
      },
      "dynamic": {
        "before": "",
        "inTest": "ui/Button.ts, ui/Table.ts, ui/index.ts",
      },
      "effect": {
        "before": "fx/effect.ts, fx/index.ts, fx/used.ts",
        "inTest": "",
      },
      "namespace-escape": {
        "before": "ui/Button.ts, ui/Table.ts, ui/index.ts",
        "inTest": "",
      },
      "namespace-member": {
        "before": "ui/Button.ts, ui/index.ts",
        "inTest": "",
      },
      "pure-call": {
        "before": "pdf.ts, pure-call.ts",
        "inTest": "",
      },
      "star": {
        "before": "star/a.ts, star/index.ts",
        "inTest": "",
      },
      "tla": {
        "before": "tla.ts, uses-tla.ts",
        "inTest": "",
      },
      "unused-function": {
        "before": "report.ts",
        "inTest": "",
      },
    }
  `)
})

test('a module that reads a value that a test changes later runs before the test', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/random.ts': `export const random = Math.random`,
    'src/config.ts': `export const config = { x: 1 }`,
    'src/frozen.ts': `import { config } from './config'\nexport const frozen = Object.freeze(config)`,
    'spy.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { random } from './src/random'

      test('captures the original Math.random', () => {
        vi.spyOn(Math, 'random')
        expect(vi.isMockFunction(random)).toBe(false)
      })
    `,
    'frozen.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { config } from './src/config'
      import { frozen } from './src/frozen'

      test('config is frozen at import', () => {
        expect(Object.isFrozen(config)).toBe(true)
        expect(frozen).toBe(config)
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "frozen.test.ts": {
        "config is frozen at import": "passed",
      },
      "spy.test.ts": {
        "captures the original Math.random": "passed",
      },
    }
  `)
})

test('a file of a package that a later test file of the worker reads runs before its tests', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': `
      import { BaseSequencer } from 'vitest/node'
      class Sequencer extends BaseSequencer {
        async sort(files) {
          return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId))
        }
      }
      export default {
        test: {
          experimental: { syncModuleRunner: { lazyImports: true } },
          isolate: false,
          fileParallelism: false,
          sequence: { sequencer: Sequencer },
        },
      }
    `,
    'node_modules/pure-lib/package.json': JSON.stringify({
      name: 'pure-lib',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/pure-lib/index.js': `export * from './a.js'\nexport * from './b.js'`,
    'node_modules/pure-lib/a.js': `(globalThis.loaded ??= []).push('a')\nexport const a = 'a'`,
    'node_modules/pure-lib/b.js': `(globalThis.loaded ??= []).push('b')\nexport const b = 'b'`,
    'src/letters.ts': /* ts */ `
      import { a, b } from 'pure-lib'
      export function getA() { return a }
      export function getB() { return b }
    `,
    'a.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { getA } from './src/letters'

      test('a', () => {
        expect(globalThis.loaded).toEqual(['a'])
        expect(getA()).toBe('a')
      })
    `,
    'b.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { getB } from './src/letters'

      test('b', () => {
        expect(globalThis.loaded).toEqual(['a', 'b'])
        expect(getB()).toBe('b')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "a.test.ts": {
        "a": "passed",
      },
      "b.test.ts": {
        "b": "passed",
      },
    }
  `)
})

test('a module that a later test file of the worker refers to runs before its tests', async () => {
  const { stderr, stdout } = await runInlineTests({
    'vitest.config.js': `
      import { BaseSequencer } from 'vitest/node'
      class Sequencer extends BaseSequencer {
        async sort(files) {
          return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId))
        }
      }
      export default {
        test: {
          experimental: { syncModuleRunner: { lazyImports: true } },
          isolate: false,
          fileParallelism: false,
          sequence: { sequencer: Sequencer },
        },
      }
    `,
    ...sources,
    'a.test.ts': testFile(
      'a',
      `import { Button } from './src/ui'`,
      `expect(Button).toBe('button')`,
    ),
    'b.test.ts': testFile('b', `import { Table } from './src/ui'`, `expect(Table).toBe('table')`),
  })
  expect(stderr).toBe('')
  expect(readStates(stdout)).toMatchInlineSnapshot(`
    {
      "a": {
        "before": "ui/Button.ts, ui/index.ts",
        "inTest": "",
      },
      "b": {
        "before": "ui/Button.ts, ui/Table.ts, ui/index.ts",
        "inTest": "",
      },
    }
  `)
})
