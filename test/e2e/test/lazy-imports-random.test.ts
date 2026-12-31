import type { RandomSource } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

// Every graph runs with lazy imports, without them, in strict mode and in Node. The side effects have to happen
// in the same order, and the code has to read the same values. A module logs its side effects,
// so a graph also fails if a module with side effects is skipped.

interface Graph {
  files: Record<string, string>
  // the modules that are imported after the graph ran
  later: string[]
  // the modules that can be skipped
  pure: string[]
}

interface Module {
  path: string
  exports: string[]
  // the module and every module in its static graph have no side effects
  pureGraph: boolean
}

// each statement calls `log` in another way
const effects: ((tag: string, name: string) => string)[] = [
  (tag) => `log('${tag}')`,
  (tag, name) => `const ${name} = () => log('${tag}')\n${name}()`,
  (tag, name) => `function ${name}() { log('${tag}') }\nnew ${name}()`,
  (tag, name) => `const ${name} = { get value() { return log('${tag}') } }\n${name}.value`,
  (tag, name) => `const ${name} = { get value() { return log('${tag}') } }.value`,
  (tag, name) => `const { value: ${name} } = { get value() { return log('${tag}') } }`,
  (tag, name) => `const { ${name} = log('${tag}') } = {}`,
  (tag, name) => `const [${name}] = { *[Symbol.iterator]() { log('${tag}') } }`,
  (tag, name) => `const ${name} = [...{ *[Symbol.iterator]() { log('${tag}') } }]`,
  (tag, name) => `const ${name} = { ...{ get value() { return log('${tag}') } } }`,
  (tag, name) => `const ${name} = { [log('${tag}')]: 1 }`,
  (tag, name) => `class ${name} { static value = log('${tag}') }`,
  (tag, name) => `class ${name} { static { log('${tag}') } }`,
  (tag, name) => `class ${name} { [log('${tag}')]() {} }`,
  (tag, name) => `class ${name} extends (log('${tag}'), Object) {}`,
  (tag, name) => `const ${name} = new (class { constructor() { log('${tag}') } })()`,
  (tag, name) => `const ${name} = 'a' in new Proxy({}, { has: () => log('${tag}') })`,
  (tag, name) => `const ${name} = {} instanceof { [Symbol.hasInstance]: () => log('${tag}') }`,
  (tag, name) => `const ${name} = ((_, value) => value)\`\${log('${tag}')}\``,
  (tag, name) => `const ${name} = \`\${log('${tag}')}\``,
  (tag, name) => `const ${name} = true && log('${tag}')`,
  (tag, name) => `const ${name} = null ?? log('${tag}')`,
  (tag, name) => `const ${name} = false ? 1 : log('${tag}')`,
  (tag, name) => `const ${name} = (log('${tag}'), 1)`,
  (tag, name) => `const ${name} = { nested: [log('${tag}')] }`,
  (tag, name) => `const ${name} = Object.freeze({ value: log('${tag}') })`,
  (tag, name) => `const ${name} = new Map([[1, log('${tag}')]])`,
  (tag, name) => `const ${name} = new Set({ *[Symbol.iterator]() { log('${tag}') } })`,
  (tag, name) => `let ${name}\n${name} = log('${tag}')`,
  (tag, name) => `const ${name} = \`\${{ toString: () => log('${tag}') }}\``,
  (tag, name) =>
    `const o${name} = { toString: () => log('${tag}') }\nconst ${name} = o${name} + ''`,
  (tag, name) =>
    `const o${name} = { valueOf: () => (log('${tag}'), 1) }\nconst ${name} = -o${name}`,
  (tag) => `if (true) { log('${tag}') }`,
  (tag) => `for (const _ of [1]) log('${tag}')`,
  (tag) => `[1].forEach(() => log('${tag}'))`,
  (tag) => `void log('${tag}')`,
  (tag) => `await 0\nlog('${tag}')`,
]

const errors = [
  `null.property`,
  `missing`,
  `'a' in 1`,
  `1 instanceof 1`,
  `1n + 1`,
  `+1n`,
  `Symbol() + ''`,
  `new Map([1])`,
  `new (() => {})()`,
  `[...1]`,
  `(() => { throw new Error('call') })()`,
  `class { static a = missing }`,
]

const pureValues = [
  `1`,
  `'text'`,
  '`template`',
  `[1, { a: 2 }]`,
  `{ a: 1, get b() { return 2 } }`,
  `() => 1`,
  `function () {}`,
  `class { static a = 1 }`,
  `/a/`,
  `-1`,
  `typeof missing`,
  `true ? 1 : 2`,
  `new Map([[1, 2]])`,
  `new Set()`,
  `Symbol('symbol')`,
  `Object.freeze({ a: 1 })`,
  `Math.max(1, 2)`,
  `/* @__PURE__ */ (() => 1)()`,
]

const logModule = `
export const lines = []
export function log(...values) {
  lines.push(values.join(' '))
  return 'logged'
}
export function read(fn) {
  try {
    return show(fn())
  } catch (error) {
    // Node has the name of the import in the message, and Vitest has the name of the export
    return error.name
  }
}
function show(value) {
  if (Array.isArray(value)) return '[' + value.map(show).join(', ') + ']'
  if (typeof value === 'function') return 'function ' + value.name
  if (typeof value !== 'object' || !value) return String(value)
  const tag = Object.prototype.toString.call(value)
  // in Node, the keys of a namespace throw before its module ran
  return tag === '[object Module]' ? tag : tag + Object.keys(value)
}
`

function createGraph(random: RandomSource, name: string): Graph {
  const count = random.int(2, 8)
  const files: Record<string, string> = { 'log.js': logModule }
  const modules: Module[] = []
  const hasCycles = random.bool(0.4)
  const packageNames = createPackage(random, name, files)

  // a module is created after the modules that it can re-export
  for (let index = count - 1; index >= 0; index--) {
    modules[index] = random.span(`module ${index}`, () => createModule(index))
  }

  function createModule(index: number): Module {
    const next = modules.filter((_, position) => position > index)
    // the package of these modules declares that they have no side effects
    const declared = index > 0 && random.bool(0.3)
    const pure = declared || random.bool(0.5)
    const path = declared ? `pure/m${index}.js` : `m${index}.js`
    const prefix = declared ? '../' : './'
    const targets = declared ? next.filter((module) => module.pureGraph) : next
    const lines = [`import { log, read } from '${prefix}log.js'`]
    const exports = [`x${index}`, `f${index}`]
    const reads: string[] = []
    const calls: string[] = []
    let pureGraph = pure

    random.many(
      'imports',
      (position) => {
        const local = `i${index}_${position}`
        if (packageNames.length && random.bool(0.15)) {
          const imported = random.pick(packageNames)
          lines.push(`import { ${imported} as ${local} } from '${name}'`)
          reads.push(local)
          return
        }
        if (hasCycles && !declared && random.bool(0.3)) {
          const target = random.int(0, count - 1)
          // the path of a module that does not exist yet
          pureGraph = false
          lines.push(`import { x${target} as ${local} } from '#m${target}'`)
          reads.push(local)
          return
        }
        if (!targets.length) {
          return
        }
        const target = random.pick(targets)
        const from = `'${prefix}${target.path}'`
        pureGraph &&= target.pureGraph
        const imported = random.pick(target.exports)
        const kind = random.pick([
          'named',
          'namespace',
          'bare',
          'reexport',
          'star',
          'namespace export',
        ])
        if (kind === 'named') {
          lines.push(`import { ${imported} as ${local} } from ${from}`)
          ;(imported[0] === 'f' ? calls : reads).push(local)
        } else if (kind === 'namespace') {
          lines.push(`import * as ${local} from ${from}`)
          reads.push(`${local}.${imported}`)
          calls.push(`Object.keys(${local}).join`)
        } else if (kind === 'bare') {
          lines.push(`import ${from}`)
        } else if (kind === 'reexport') {
          const exported = `${imported[0]}${index}_${position}`
          lines.push(`export { ${imported} as ${exported} } from ${from}`)
          exports.push(exported)
        } else if (kind === 'star') {
          lines.push(`export * from ${from}`)
          exports.push(...target.exports)
        } else {
          lines.push(`export * as n${local} from ${from}`)
          exports.push(`n${local}`)
        }
      },
      { max: 4 },
    )

    lines.push(`export const x${index} = ${random.pick(pureValues)}`)
    if (!pure) {
      random.many(
        'effects',
        (position) => {
          const tag = `m${index}.${position}`
          if (reads.length && random.bool(0.4)) {
            lines.push(`log('${tag}', read(() => ${random.pick(reads)}))`)
          } else {
            lines.push(random.pick(effects)(tag, `e${index}_${position}`))
          }
          if (random.bool(0.03)) {
            lines.push(`throw new Error('${tag}')`)
          }
        },
        { min: 1, max: 3 },
      )
    }
    const values = [...reads, ...calls.map((call) => `${call}()`)]
    lines.push(
      `export function f${index}() { return [${values.map((value) => `read(() => ${value})`).join(', ')}] }`,
    )
    files[path] = lines.join(';\n')
    return { path, exports: Array.from(new Set(exports)), pureGraph: pureGraph && pure }
  }

  for (const file in files) {
    const prefix = file.startsWith('pure/') ? '../' : './'
    files[file] = files[file].replace(/#m(\d+)/g, (_, index) => prefix + modules[index].path)
  }
  return {
    files,
    later: random.subset(modules.slice(1).map((module) => module.path)).slice(0, 2),
    pure: modules.filter((module) => module.pureGraph).map((module) => module.path),
  }
}

// a package without side effects, Node runs its files
function createPackage(
  random: RandomSource,
  name: string,
  files: Record<string, string>,
): string[] {
  const count = random.int(0, 3)
  const names: string[] = []
  const index: string[] = []
  for (let file = 0; file < count; file++) {
    const isStar = random.bool()
    const next = file + 1 < count && random.bool()
    files[`../node_modules/${name}/p${file}.js`] = `${
      next ? `import { p${file + 1} } from './p${file + 1}.js'\n` : ''
    }export const p${file} = ${next ? `[p${file + 1}]` : random.pick(pureValues)}`
    index.push(
      isStar ? `export * from './p${file}.js'` : `export { p${file} } from './p${file}.js'`,
    )
    names.push(`p${file}`)
  }
  files[`../node_modules/${name}/index.js`] = index.join('\n')
  files[`../node_modules/${name}/package.json`] = JSON.stringify({
    name,
    type: 'module',
    sideEffects: false,
    exports: './index.js',
  })
  return names
}

const runner = /* js */ `
import graphs from './graphs.js'
export async function run() {
  const results = {}
  for (const { name, load, later } of graphs) {
    const { lines, read } = await import('./' + name + '/log.js')
    const result = (results[name] = [])
    for (const load of [graph => graph.load, ...later.map((_, index) => graph => graph.later[index])]) {
      try {
        const module = await load(graphs.find((graph) => graph.name === name))()
        const call = Object.keys(module).find((name) => /^f\\d+$/.test(name))
        result.push(...lines.splice(0), 'read ' + read(() => module[call]()))
      } catch (error) {
        result.push(...lines.splice(0), error.name + ': ' + error.message)
        // in Node, the other modules of a cycle with an error have the same error
        break
      }
    }
  }
  return results
}
`

async function runGraphs(graphs: Record<string, Graph>, pool: string) {
  const structure: Record<string, string | object> = {
    'package.json': JSON.stringify({ type: 'module' }),
    'run.js': runner,
    'graphs.js': `export default [${Object.entries(graphs)
      .map(
        ([name, { later }]) =>
          `{ name: '${name}', load: () => import('./${name}/m0.js'), later: [${later
            .map((path) => `() => import('./${name}/${path}')`)
            .join(', ')}] }`,
      )
      .join(',\n')}]`,
    'node.js': `import { run } from './run.js'\nconsole.log(JSON.stringify(await run()))`,
    'graphs.test.js': /* js */ `
      import { writeFileSync } from 'node:fs'
      import { inject, test } from 'vitest'
      import { run } from './run.js'

      test('graphs', async () => {
        const results = await run()
        const modules = Array.from(globalThis.__vitest_worker__.evaluatedModules.idToModuleMap.values())
        const ran = modules.flatMap((module) => module.evaluated ? [module.file] : [])
        writeFileSync(inject('output'), JSON.stringify({ results, ran }))
      })
    `,
    'vitest.config.js': `
      export default {
        test: {
          pool: '${pool}',
          projects: ['lazy', 'sync', 'strict'].map((name) => ({
            extends: true,
            test: {
              name,
              provide: { output: import.meta.dirname + '/' + name + '.json' },
              experimental: { syncModuleRunner: { lazyImports: name !== 'sync', strict: name === 'strict' } },
            },
          })),
        },
      }
    `,
  }
  for (const [name, graph] of Object.entries(graphs)) {
    structure[`${name}/pure/package.json`] = JSON.stringify({ type: 'module', sideEffects: false })
    for (const [file, content] of Object.entries(graph.files)) {
      structure[join(name, file)] = content
    }
  }
  const { stderr, root } = await runInlineTests(structure)
  expect(stderr).toBe('')
  const read = (name: string): { results: Record<string, string[]>; ran: string[] } =>
    JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'))
  const node: Record<string, string[]> = JSON.parse(
    execFileSync(process.execPath, [join(root, 'node.js')], { encoding: 'utf8' }),
  )
  return { lazy: read('lazy'), sync: read('sync'), strict: read('strict'), node }
}

function isRun({ ran }: { ran: string[] }, name: string, path: string): boolean {
  return ran.some((file) => file.endsWith(`/${name}/${path}`))
}

test('an unused module runs only if it can have side effects', async () => {
  const createFiles = (statements: string[]) => {
    const files: Record<string, string> = { 'log.js': logModule }
    const imports = statements.map((statement, index) => {
      files[`m${index + 1}.js`] = `import { log } from './log.js'\n${statement}\nexport const x = 1`
      return `import { x as x${index} } from './m${index + 1}.js'`
    })
    files['m0.js'] = `${imports.join('\n')}\nexport function f0() { return [] }`
    return files
  }
  const graphs: Record<string, Graph> = {
    effects: {
      files: createFiles(effects.map((effect, index) => effect(`effect ${index}`, 'value'))),
      later: [],
      pure: [],
    },
    values: {
      files: createFiles(pureValues.map((value) => `export const value = ${value}`)),
      later: [],
      pure: pureValues.map((_, index) => `m${index + 1}.js`),
    },
  }
  errors.forEach((error, index) => {
    graphs[`error${index}`] = {
      files: createFiles([`export const value = ${error}`]),
      later: [],
      pure: [],
    }
  })
  const { lazy, sync, strict, node } = await runGraphs(graphs, 'forks')
  expect(node.effects).toHaveLength(effects.length + 1)
  expect(sync.results).toEqual(node)
  expect(lazy.results).toEqual(node)
  expect(strict.results).toEqual(node)
  expect(graphs.values.pure.filter((path) => isRun(lazy, 'values', path))).toEqual([])
})

test('random module graphs run like in Node', { repeats: 9, shrink: true }, async ({ random }) => {
  const pool = random.pick(['forks', 'threads', 'vmThreads'])
  const graphs: Record<string, Graph> = {}
  random.many(
    'graphs',
    (index) => {
      graphs[`graph${index}`] = createGraph(random, `graph${index}`)
    },
    { min: 1, max: 20 },
  )
  const { lazy, sync, strict, node } = await runGraphs(graphs, pool)
  for (const [name, { files, pure }] of Object.entries(graphs)) {
    const { 'log.js': _, ...modules } = files
    // modules that wait for the same top-level `await` can run in another order than in Node
    const isAsync = Object.values(modules).some((code) => code.includes('await '))
    const getResult = (results: Record<string, string[]>) => ({
      modules,
      result: isAsync ? results[name].toSorted() : results[name],
    })
    expect(getResult(sync.results)).toEqual(getResult(node))
    expect(getResult(lazy.results)).toEqual(getResult(node))
    expect(getResult(strict.results)).toEqual(getResult(node))
    const skipped = pure.filter((path) => !isRun(lazy, name, path))
    expect.sometimes(skipped.length > 0, 'a module that does not run')
  }
})
