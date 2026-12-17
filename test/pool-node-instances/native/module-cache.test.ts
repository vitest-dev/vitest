import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify, stripVTControlCharacters } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import {
  BY_NAME_CONFIG_SNIPPET,
  comparePools,
  poolConfigExpr,
  RECORD_PID,
  vitestBin,
} from './helpers.ts'

const execFileAsync = promisify(execFile)

let agedRoot: string

function writeFiles(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(base, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

async function runCliInPrebuiltDir(
  dir: string,
  pool: 'forks' | 'node-instances',
): Promise<{
  exitCode: number
  files: Record<string, string>
  tests: Record<string, string>
  pids: Set<string>
  stderr: string
}> {
  const reportFile = join(dir, `.report-${pool}.json`)
  const { VSCODE_INSPECTOR_OPTIONS: _, ...baseEnv } = process.env
  const { stderr } = await execFileAsync(
    process.execPath,
    [
      vitestBin,
      'run',
      '--configLoader',
      'runner',
      '--maxWorkers=1',
      '--reporter=json',
      `--outputFile.json=${reportFile}`,
    ],
    {
      cwd: dir,
      env: { ...baseEnv, NO_COLOR: '1', CI: 'true', POOL: pool },
      timeout: 110_000,
    },
  )
  const report = JSON.parse(readFileSync(reportFile, 'utf8')) as {
    testResults: {
      name: string
      status: string
      assertionResults: { fullName: string; status: string }[]
    }[]
  }
  const files: Record<string, string> = {}
  const tests: Record<string, string> = {}
  for (const f of report.testResults) {
    const rel = f.name.slice(dir.length + 1).replaceAll('\\', '/')
    files[rel] = f.status
    for (const tc of f.assertionResults) {
      tests[`${rel} > ${tc.fullName}`] = tc.status
    }
  }
  const pidsPath = join(dir, 'pids')
  const pids = new Set(
    (() => {
      try {
        return readFileSync(pidsPath, 'utf8').split('\n').filter(Boolean)
      } catch {
        return []
      }
    })(),
  )
  return { exitCode: 0, files, tests, pids, stderr }
}

const LOAD_CACHE_FILES: Record<string, string> = {
  'vitest.config.mjs': `
    import { fileURLToPath } from 'node:url'
    import { nodeInstances } from '@vitest/pool-node-instances'
    ${BY_NAME_CONFIG_SNIPPET}
    export default {
      test: {
        pool: ${poolConfigExpr()},
        maxWorkers: 1,
        sequence: { sequencer: ByName },
        execArgv: ['--require', fileURLToPath(new URL('./preload-hooks.cjs', import.meta.url))],
      },
    }
  `,
  'preload-hooks.cjs': `
    if (!process.env.VITEST_POOL_NODE_INSTANCES_HOST) {
      const { registerHooks } = require('node:module')
      const { join } = require('node:path')
      const { pathToFileURL } = require('node:url')
      const dataUrl = pathToFileURL(join(__dirname, 'node_modules/bom-shebang/data.json')).href
      const dualAUrl = pathToFileURL(join(__dirname, 'node_modules/dual-format/a.js')).href
      const dualBUrl = pathToFileURL(join(__dirname, 'node_modules/dual-format/b.js')).href
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === 'preload-json-attr') {
            return { url: dataUrl, format: 'json', importAttributes: { type: 'json' }, shortCircuit: true }
          }
          if (specifier === 'dual-format-a-as-cjs') return { url: dualAUrl, format: 'commonjs', shortCircuit: true }
          if (specifier === 'dual-format-b-as-cjs') return { url: dualBUrl, format: 'commonjs', shortCircuit: true }
          return nextResolve(specifier, context)
        },
        load(url, context, nextLoad) {
          if (context.importAttributes?.variant === 'alt') {
            return { format: 'module', source: 'export const value = "alt"\\n', shortCircuit: true }
          }
          return nextLoad(url, context)
        },
      })
    }
  `,
  'node_modules/bom-shebang/package.json': JSON.stringify({
    name: 'bom-shebang',
    type: 'module',
    exports: { '.': './index.js', './unicode': './unicode.js', './attributed': './attributed.js' },
  }),
  'node_modules/bom-shebang/index.js':
    '\uFEFF#!/usr/bin/env node\nexport const value = "ascii-bom-shebang"\n',
  'node_modules/bom-shebang/unicode.js':
    '\uFEFF#!/usr/bin/env node\nexport const value = "日本語-bom-shebang"\n',
  'node_modules/bom-shebang/attributed.js': 'export const value = "original"\n',
  'node_modules/bom-shebang/data.json': '{ "fromPreload": true }\n',
  'node_modules/dual-format/package.json': JSON.stringify({
    name: 'dual-format',
    type: 'module',
    exports: { './a': './a.js', './b': './b.js' },
  }),
  'node_modules/dual-format/a.js': 'if (typeof exports === "object") exports.mode = "cjs"\n',
  'node_modules/dual-format/b.js': 'if (typeof exports === "object") exports.mode = "cjs"\n',
  'node_modules/native-import/package.json': JSON.stringify({
    name: 'native-import',
    type: 'module',
    main: 'index.js',
  }),
  'node_modules/native-import/index.js':
    'export const load = (s, o) => (o === undefined ? import(s) : import(s, o))\n',
  'node_modules/typeless/package.json': JSON.stringify({ name: 'typeless', main: 'cjs.js' }),
  'node_modules/typeless/cjs.js':
    'module.exports = { kind: "typeless-cjs", dep: require("./dep.js") }\n',
  'node_modules/typeless/dep.js': 'module.exports = "typeless-dep"\n',
  'node_modules/typeless/esm.js': 'export const kind = "typeless-esm"\n',
  'node_modules/typeless/upgrade-cjs.js': 'module.exports = { kind: "upgrade-cjs" }\n',
  'node_modules/typeless/upgrade-esm.js': 'export const kind = "upgrade-esm"\n',
  'node_modules/typeless/custom-resolve.js': 'module.exports = { kind: "custom-resolve" }\n',
  'node_modules/typeless/data.json': '{ "kind": "json" }\n',
  'observe.ts': `
    import { createRequire, registerHooks } from 'node:module'
    import { pathToFileURL } from 'node:url'
    export const requireFromHere = createRequire(import.meta.url)
    export const usesNodeInstances = process.env.POOL === 'node-instances' && process.channel === undefined
    export const packageFileUrl = (s: string) => pathToFileURL(requireFromHere.resolve(s)).href
    export async function observeLoads<T>(fn: () => T | Promise<T>) {
      const loads: { url: string; format: string | null | undefined; shortCircuit: boolean | undefined }[] = []
      const hooks = registerHooks({
        load(url, context, nextLoad) {
          const result = nextLoad(url, context)
          if (url.includes('/node_modules/typeless/')) {
            loads.push({
              url: url.slice(url.lastIndexOf('/node_modules/typeless/') + '/node_modules/'.length),
              format: result.format,
              shortCircuit: result.shortCircuit,
            })
          }
          return result
        },
      })
      try {
        return { value: await fn(), loads }
      } finally {
        hooks.deregister()
      }
    }
  `,
  '1-populate.test.ts': `
    ${RECORD_PID}
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    import { observeLoads, requireFromHere } from './observe.ts'
    test('populates load and resolve caches', async () => {
      expect(() => requireFromHere('bom-shebang')).toThrow(SyntaxError)
      expect((await load('bom-shebang')).value).toBe('ascii-bom-shebang')
      expect((await load('bom-shebang/unicode')).value).toBe('日本語-bom-shebang')
      expect((await load('bom-shebang/attributed', { with: { variant: 'alt' } })).value).toBe('alt')
      expect((await load('preload-json-attr')).default).toEqual({ fromPreload: true })
      expect((await load('dual-format/a')).default).toBeUndefined()
      expect((await load('dual-format-b-as-cjs')).default).toEqual({ mode: 'cjs' })
      const { loads } = await observeLoads(() => {
        expect(requireFromHere('typeless')).toEqual({ kind: 'typeless-cjs', dep: 'typeless-dep' })
        expect({ ...requireFromHere('typeless/esm.js') }).toEqual({ kind: 'typeless-esm' })
        expect(requireFromHere('typeless/upgrade-cjs.js')).toEqual({ kind: 'upgrade-cjs' })
        expect({ ...requireFromHere('typeless/upgrade-esm.js') }).toEqual({ kind: 'upgrade-esm' })
        expect(requireFromHere('typeless/custom-resolve.js')).toEqual({ kind: 'custom-resolve' })
        expect(requireFromHere('typeless/data.json')).toEqual({ kind: 'json' })
      })
      expect(loads).toEqual([
        { url: 'typeless/cjs.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/dep.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/esm.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/upgrade-cjs.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/upgrade-esm.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/custom-resolve.js', format: undefined, shortCircuit: undefined },
        { url: 'typeless/data.json', format: 'json', shortCircuit: undefined },
      ])
    })
  `,
  '2-cached.test.ts': `
    ${RECORD_PID}
    import { registerHooks } from 'node:module'
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    import { observeLoads, packageFileUrl, requireFromHere, usesNodeInstances } from './observe.ts'
    test('reuses cached sources, enforces import attributes, and upgrades typeless entries', async () => {
      expect((await load('bom-shebang')).value).toBe('ascii-bom-shebang')
      expect((await load('bom-shebang/unicode')).value).toBe('日本語-bom-shebang')
      await expect(load('bom-shebang', { with: { type: 'json' } })).rejects.toMatchObject({
        code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
      })
      const { keys } = Object
      const { ownKeys } = Reflect
      const fail = () => { throw new Error('replaced') }
      let caught: unknown
      try {
        Object.keys = fail
        Reflect.ownKeys = fail
        try { await load('bom-shebang/unicode', { with: { type: 'json' } }) } catch (e) { caught = e }
      } finally {
        Object.keys = keys
        Reflect.ownKeys = ownKeys
      }
      expect(caught).toMatchObject({ code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' })
      expect((await load('bom-shebang/attributed')).value).toBe('original')
      expect((await load('preload-json-attr')).default).toEqual({ fromPreload: true })
      expect((await load('dual-format-a-as-cjs')).default).toEqual({ mode: 'cjs' })
      expect((await load('dual-format/b')).default).toBeUndefined()

      const hit = usesNodeInstances ? true : undefined
      const { loads: cjsLoads } = await observeLoads(() => {
        expect(requireFromHere('typeless')).toEqual({ kind: 'typeless-cjs', dep: 'typeless-dep' })
        expect({ ...requireFromHere('typeless/esm.js') }).toEqual({ kind: 'typeless-esm' })
      })
      expect(cjsLoads).toEqual([
        { url: 'typeless/cjs.js', format: undefined, shortCircuit: hit },
        { url: 'typeless/dep.js', format: undefined, shortCircuit: hit },
        { url: 'typeless/esm.js', format: undefined, shortCircuit: hit },
      ])

      const customUrl = packageFileUrl('typeless/custom-resolve.js')
      const resolveHook = registerHooks({
        resolve(s, ctx, next) {
          return s === 'custom:typeless' ? { url: customUrl, shortCircuit: true } : next(s, ctx)
        },
      })
      try {
        const { loads } = await observeLoads(async () => {
          expect((await load('typeless/upgrade-cjs.js')).default).toEqual({ kind: 'upgrade-cjs' })
          expect({ ...(await load('typeless/upgrade-esm.js')) }).toEqual({ kind: 'upgrade-esm' })
          expect((await load('custom:typeless')).default).toEqual({ kind: 'custom-resolve' })
          expect(requireFromHere('typeless/data.json')).toEqual({ kind: 'json' })
          expect((await load(packageFileUrl('typeless/data.json'), { with: { type: 'json' } })).default).toEqual({ kind: 'json' })
        })
        expect(loads).toEqual([
          { url: 'typeless/upgrade-cjs.js', format: 'commonjs', shortCircuit: undefined },
          { url: 'typeless/upgrade-esm.js', format: 'module', shortCircuit: undefined },
          { url: 'typeless/custom-resolve.js', format: 'commonjs', shortCircuit: undefined },
          { url: 'typeless/data.json', format: 'json', shortCircuit: undefined },
          { url: 'typeless/data.json', format: 'json', shortCircuit: undefined },
        ])
      } finally {
        resolveHook.deregister()
      }
    })
  `,
  '3-after-upgrade-import.test.ts': `
    ${RECORD_PID}
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    import { observeLoads, usesNodeInstances } from './observe.ts'
    test('reuses upgraded entries on import()', async () => {
      const hit = usesNodeInstances ? true : undefined
      const { loads } = await observeLoads(async () => {
        expect((await load('typeless/upgrade-cjs.js')).default).toEqual({ kind: 'upgrade-cjs' })
        expect({ ...(await load('typeless/upgrade-esm.js')) }).toEqual({ kind: 'upgrade-esm' })
      })
      expect(loads).toEqual([
        { url: 'typeless/upgrade-cjs.js', format: 'commonjs', shortCircuit: hit },
        { url: 'typeless/upgrade-esm.js', format: 'module', shortCircuit: hit },
      ])
    })
  `,
  '4-after-upgrade-require.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    import { observeLoads, requireFromHere, usesNodeInstances } from './observe.ts'
    test('reuses upgraded entries on require()', async () => {
      const hit = usesNodeInstances ? true : undefined
      const { loads } = await observeLoads(() => {
        expect(requireFromHere('typeless/upgrade-cjs.js')).toEqual({ kind: 'upgrade-cjs' })
        expect({ ...requireFromHere('typeless/upgrade-esm.js') }).toEqual({ kind: 'upgrade-esm' })
      })
      expect(loads).toEqual([
        { url: 'typeless/upgrade-cjs.js', format: usesNodeInstances ? 'commonjs' : undefined, shortCircuit: hit },
        { url: 'typeless/upgrade-esm.js', format: usesNodeInstances ? 'module' : undefined, shortCircuit: hit },
      ])
    })
  `,
}

const CHANGING_FILES: Record<string, string> = {
  'vitest.config.mjs': `
    import { nodeInstances } from '@vitest/pool-node-instances'
    ${BY_NAME_CONFIG_SNIPPET}
    export default { test: { pool: ${poolConfigExpr()}, sequence: { sequencer: ByName } } }
  `,
  'generated/node_modules/existing/index.cjs': 'module.exports = "old"\n',
  'generated/node_modules/existing-typeless/package.json': '{"name":"existing-typeless"}\n',
  'generated/node_modules/existing-typeless/index.js': 'module.exports = "old"\n',
  'generated/node_modules/moved/index.cjs': 'module.exports = "old"\n',
  'generated/node_modules/unchanged/index.cjs': 'module.exports = "kept"\n',
  'generated/staged/index.cjs': 'module.exports = "new"\n',
  'node-modules-existing.test.ts': `
    import { renameSync, writeFileSync } from 'node:fs'
    import { createRequire } from 'node:module'
    import { fileURLToPath } from 'node:url'
    import { expect, test } from 'vitest'
    test('reloads pre-existing node_modules files and moved directories when modified', () => {
      const require = createRequire(import.meta.url)
      expect(require('./generated/node_modules/unchanged/index.cjs')).toBe('kept')
      for (const rel of ['./generated/node_modules/existing/index.cjs', './generated/node_modules/existing-typeless/index.js']) {
        const p = fileURLToPath(new URL(rel, import.meta.url))
        expect(require(p)).toBe('old')
        writeFileSync(p, 'module.exports = "new"\\n')
        delete require.cache[p]
        expect(require(p)).toBe('new')
      }
      const gen = new URL('./generated/', import.meta.url)
      const movedPath = fileURLToPath(new URL('node_modules/moved/index.cjs', gen))
      expect(require(movedPath)).toBe('old')
      renameSync(new URL('node_modules/moved', gen), new URL('moved-old', gen))
      renameSync(new URL('staged', gen), new URL('node_modules/moved', gen))
      delete require.cache[movedPath]
      expect(require(movedPath)).toBe('new')
    })
  `,
  'node-modules-next.test.ts': `
    import { createRequire } from 'node:module'
    import { expect, test } from 'vitest'
    test('later files do not receive stale cached node_modules files', () => {
      const require = createRequire(import.meta.url)
      expect(require('./generated/node_modules/unchanged/index.cjs')).toBe('kept')
      expect(require('./generated/node_modules/existing/index.cjs')).toBe('new')
      expect(require('./generated/node_modules/existing-typeless/index.js')).toBe('new')
      expect(require('./generated/node_modules/moved/index.cjs')).toBe('new')
    })
  `,
  'node-modules.test.ts': `
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { createRequire } from 'node:module'
    import { fileURLToPath } from 'node:url'
    import { expect, test } from 'vitest'
    test('reloads newly created CJS and typeless node_modules files after delete require.cache', () => {
      const require = createRequire(import.meta.url)
      for (const [pkg, file, hasPkg] of [
        ['rewritten', 'index.cjs', false],
        ['rewritten-typeless', 'index.js', true],
      ] as const) {
        const dir = new URL(\`./generated/node_modules/\${pkg}/\`, import.meta.url)
        const target = new URL(file, dir)
        const path = fileURLToPath(target)
        mkdirSync(dir, { recursive: true })
        if (hasPkg) writeFileSync(new URL('package.json', dir), JSON.stringify({ name: pkg }))
        writeFileSync(target, 'module.exports = "old"\\n')
        expect(require(path)).toBe('old')
        writeFileSync(target, 'module.exports = "new"\\n')
        delete require.cache[path]
        expect(require(path)).toBe('new')
      }
    })
  `,
  ...Object.fromEntries(
    Array.from({ length: 3 }, (_, i) => [
      `write-${i + 1}.test.ts`,
      `
        import { mkdirSync, writeFileSync } from 'node:fs'
        import { createRequire } from 'node:module'
        import { expect, test } from 'vitest'
        test('does not cache files written after Vitest starts (${i + 1})', () => {
          const dir = new URL('./generated/node_modules/shared/', import.meta.url)
          mkdirSync(dir, { recursive: true })
          writeFileSync(new URL('index.cjs', dir), 'module.exports = ${i + 1}\\n')
          expect(createRequire(import.meta.url)('./generated/node_modules/shared/index.cjs')).toBe(${i + 1})
        })
      `,
    ]),
  ),
}

const MODULE_REGISTER_FILES: Record<string, string> = {
  'vitest.config.mjs': `
    import { fileURLToPath } from 'node:url'
    import { nodeInstances } from '@vitest/pool-node-instances'
    ${BY_NAME_CONFIG_SNIPPET}
    export default {
      test: {
        pool: ${poolConfigExpr()},
        sequence: { sequencer: ByName },
        execArgv: ['--require', fileURLToPath(new URL('./facade.cjs', import.meta.url))],
      },
    }
  `,
  'facade.cjs': `require('./facade.mjs')\n`,
  'facade.mjs': `import 'node:module'\n`,
  'no-type/package.json': '{}\n',
  'no-type/value.ts': 'export const value: number = 1\n',
  'node_modules/cached/package.json': JSON.stringify({
    name: 'cached',
    type: 'module',
    main: 'index.js',
  }),
  'node_modules/cached/index.js': 'export default "original"\n',
  'node_modules/changed/package.json': JSON.stringify({
    name: 'changed',
    type: 'module',
    main: 'index.js',
  }),
  'node_modules/changed/index.js': 'export default "original"\n',
  'node_modules/native-import/package.json': JSON.stringify({
    name: 'native-import',
    type: 'module',
    main: 'index.js',
  }),
  'node_modules/native-import/index.js': 'export const load = (s) => import(s)\n',
  'commonjs-format-hooks.mjs': `
    export async function resolve(specifier, context, nextResolve) {
      const result = await nextResolve(specifier, context)
      return result.url.includes('/no-type/value.ts?') ? { ...result, format: 'commonjs' } : result
    }
  `,
  'change-source-hooks.mjs': `
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context)
      const changed = url.endsWith('/node_modules/changed/index.js') || url.endsWith('/node_modules/cached/index.js')
      return changed ? { ...result, source: 'export default "changed"\\n' } : result
    }
  `,
  '1-commonjs-format.test.ts': `
    import Module from 'node:module'
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    test('imports .ts given commonjs format by module.register()', async () => {
      expect((await load('cached')).default).toBe('original')
      Module.register('./commonjs-format-hooks.mjs', import.meta.url)
      const ns = await load(new URL('./no-type/value.ts?namespace', import.meta.url).href)
      expect(ns.value ?? ns.default?.value).toBe(1)
    })
  `,
  '2-change-source.test.ts': `
    import Module from 'node:module'
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    test('module.register() load hook bypasses cached source', async () => {
      Module.register('./change-source-hooks.mjs', import.meta.url)
      expect((await load('changed')).default).toBe('changed')
      expect((await load('cached')).default).toBe('changed')
    })
  `,
  '3-original-source.test.ts': `
    import { load } from 'native-import'
    import { expect, test } from 'vitest'
    test('next file gets original module without earlier file hook', async () => {
      expect((await load('changed')).default).toBe('original')
    })
  `,
  '4-named-export.test.ts': `
    import Module, { register } from 'node:module'
    import { expect, test } from 'vitest'
    test('named export register stays synced with Module.register', () => {
      expect(register).toBe(Module.register)
      expect(register.name).toBe('register')
      expect(register.length).toBe(1)
    })
  `,
}

function setupApiDir(dir: string): void {
  const testCode = `
    import { createRequire, registerHooks } from 'node:module'
    import { test } from 'vitest'
    const require = createRequire(import.meta.url)
    const nativeImport = require('./native-import.cjs')
    const actualUrl = new URL('./node_modules/kind-actual/index.js', import.meta.url).href
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'kind-actual-untyped') return { url: actualUrl, format: undefined, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
    try { await nativeImport('kind-actual-untyped') } finally { hooks.deregister() }
    require('kind')
    test(\`got \${JSON.stringify({ dep: require('dep'), outer: require('outer'), kind: globalThis.__kind, actual: globalThis.__kindActual })}\`, () => {})
  `
  writeFiles(dir, {
    'node_modules/dep/package.json': JSON.stringify({ main: 'index.cjs' }),
    'node_modules/dep/index.cjs': 'module.exports = 1\n',
    'node_modules/outer/package.json': JSON.stringify({ main: 'index.cjs' }),
    'node_modules/outer/index.cjs': 'module.exports = require("pkg")\n',
    'node_modules/pkg/package.json': JSON.stringify({ exports: './a.cjs' }),
    'node_modules/pkg/a.cjs': 'module.exports = "a"\n',
    'node_modules/pkg/b.cjs': 'module.exports = "b"\n',
    'node_modules/kind/package.json': JSON.stringify({ main: 'index.js', type: 'commonjs' }),
    'node_modules/kind/index.js': 'globalThis.__kind = typeof module\n',
    'node_modules/kind-actual/package.json': JSON.stringify({ main: 'index.js', type: 'module' }),
    'node_modules/kind-actual/index.js': 'globalThis.__kindActual = typeof module\n',
    'native-import.cjs': 'module.exports = (u, o) => (o ? import(u, o) : import(u))\n',
    't1.test.ts': testCode,
    't2.test.ts': testCode,
    't3.test.ts': testCode,
    't4.test.ts': testCode,
  })
}

function setupWatchDir(dir: string): void {
  writeFiles(dir, {
    'loads.log': '',
    'track-loads.cjs': `
      const { appendFileSync } = require('node:fs')
      const { registerHooks } = require('node:module')
      const { join } = require('node:path')
      const log = join(__dirname, 'loads.log')
      registerHooks({
        load(url, context, nextLoad) {
          if (url.endsWith('/node_modules/unchanged/index.cjs')) appendFileSync(log, 'unchanged\\n')
          else if (url.endsWith('/node_modules/watched/index.cjs')) appendFileSync(log, 'watched\\n')
          return nextLoad(url, context)
        },
      })
    `,
    'vitest.config.mjs': `
      import { fileURLToPath } from 'node:url'
      import { nodeInstances } from '@vitest/pool-node-instances'
      export default {
        plugins: [
          {
            name: 'watch-ready',
            configureServer(server) {
              server.watcher.on('ready', () => {
                console.log('[watch-ready]')
              })
            },
          },
        ],
        server: {
          watch: process.platform === 'darwin' ? { useFsEvents: false, usePolling: false } : undefined,
        },
        test: {
          pool: ${poolConfigExpr()},
          maxWorkers: 1,
          execArgv: ['--require', fileURLToPath(new URL('./track-loads.cjs', import.meta.url))],
        },
      }
    `,
    'src/value.ts': 'export const value = 1\n',
    'value.test.ts': `import { expect, test } from 'vitest'\nimport { value } from './src/value'\ntest('value', () => { expect(value).toBe(1) })\n`,
    'lib/required.cjs': 'module.exports = 1\n',
    'required.test.ts': `import { createRequire } from 'node:module'\nimport { expect, test } from 'vitest'\ntest('required', () => { expect(createRequire(import.meta.url)('./lib/required.cjs')).toBe(1) })\n`,
    'modules.test.ts': `import { createRequire } from 'node:module'\nimport { expect, test } from 'vitest'\ntest('node_modules', () => { const r = createRequire(import.meta.url); expect(r('./node_modules/unchanged/index.cjs')).toBe('unchanged'); expect(r('./node_modules/watched/index.cjs')).toBe(1) })\n`,
    'node_modules/unchanged/index.cjs': 'module.exports = "unchanged"\n',
    'node_modules/watched/index.cjs': 'module.exports = 1\n',
  })
}

const RESOLVE_PACKAGES: Record<string, string> = {
  'node_modules/importer/package.json': JSON.stringify({
    name: 'importer',
    type: 'commonjs',
    main: 'index.js',
  }),
  'node_modules/importer/index.js': `
    exports.resolve = (req, opts) => require.resolve(req, opts)
    exports.paths = module.paths
    exports.require = (req) => require(req)
  `,
  'node_modules/importer/node_modules/dep/package.json': JSON.stringify({
    name: 'dep',
    type: 'commonjs',
    main: 'index.js',
  }),
  'node_modules/importer/node_modules/dep/index.js': 'module.exports = "near"\n',
  'node_modules/importer/node_modules/dep/thing.coffee': 'module.exports = "coffee"\n',
  'node_modules/importer/node_modules/cond/package.json': JSON.stringify({
    name: 'cond',
    type: 'commonjs',
    exports: { custom: './custom.js', default: './default.js' },
  }),
  'node_modules/importer/node_modules/cond/custom.js': 'module.exports = "custom"\n',
  'node_modules/importer/node_modules/cond/default.js': 'module.exports = "default"\n',
  'node_modules/other/item.js': 'module.exports = "other"\n',
  'node_modules/other/node_modules/dep/package.json': JSON.stringify({
    name: 'dep',
    type: 'commonjs',
    main: 'index.js',
  }),
  'node_modules/other/node_modules/dep/index.js': 'module.exports = "other"\n',
}

const RESOLVE_CACHE_FILES: Record<string, string> = {
  ...RESOLVE_PACKAGES,
  'vitest.config.mjs': `
    import { nodeInstances } from '@vitest/pool-node-instances'
    ${BY_NAME_CONFIG_SNIPPET}
    export default {
      test: {
        pool: ${poolConfigExpr()},
        sequence: { sequencer: ByName },
      },
    }
  `,
  'fixture.ts': `
    import { createRequire } from 'node:module'
    import { join } from 'node:path'
    export const importer = createRequire(import.meta.url)('importer')
    const packages = join(import.meta.dirname, 'node_modules/importer/node_modules')
    export const near = join(packages, 'dep/index.js')
    export const thing = join(packages, 'dep/thing.coffee')
    export const condCustom = join(packages, 'cond/custom.js')
    export const condDefault = join(packages, 'cond/default.js')
    export const otherDir = join(import.meta.dirname, 'node_modules/other')
    export const other = join(otherDir, 'node_modules/dep/index.js')
    export const written = join(import.meta.dirname, 'node_modules/written')
    export const generated = join(import.meta.dirname, 'generated')
    export const lookupPaths = [join(import.meta.dirname, 'node_modules/importer'), generated, otherDir]
    export const otherItem = join(otherDir, 'item.js')
  `,
  '1-replace.test.ts': `
    ${RECORD_PID}
    import Module from 'node:module'
    import { expect, test } from 'vitest'
    import { importer, near, other } from './fixture.ts'
    test('require.resolve() with replaced _resolveFilename and _findPath', () => {
      for (const key of ['_resolveFilename', '_findPath']) {
        const orig = Reflect.get(Module, key)
        Reflect.set(Module, key, function (req, ...rest) {
          return req === 'dep' ? other : Reflect.apply(orig, this, [req, ...rest])
        })
        try { expect(importer.resolve('dep')).toBe(other) } finally { Reflect.set(Module, key, orig) }
        expect(importer.resolve('dep')).toBe(near)
      }
    })
  `,
  '2-after-replace.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    import { importer, near } from './fixture.ts'
    test('require.resolve() in next file', () => { expect(importer.resolve('dep')).toBe(near) })
  `,
  '3-change.test.ts': `
    ${RECORD_PID}
    import Module, { registerHooks } from 'node:module'
    import { expect, test } from 'vitest'
    import { condCustom, importer, thing } from './fixture.ts'
    test('require.resolve() with custom condition and extension', () => {
      const hooks = registerHooks({
        resolve: (s, ctx, next) => next(s, { ...ctx, conditions: [...ctx.conditions, 'custom'] }),
      })
      try { expect(importer.resolve('cond')).toBe(condCustom) } finally { hooks.deregister() }
      const exts = Reflect.get(Module, '_extensions')
      Reflect.set(exts, '.coffee', Reflect.get(exts, '.js'))
      try { expect(importer.resolve('dep/thing')).toBe(thing) } finally { Reflect.deleteProperty(exts, '.coffee') }
    })
  `,
  '4-after-change.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    import { condDefault, importer } from './fixture.ts'
    test('require.resolve() without condition or extension', () => {
      expect(importer.resolve('cond')).toBe(condDefault)
      expect(() => importer.resolve('dep/thing')).toThrow(expect.objectContaining({ code: 'MODULE_NOT_FOUND' }))
    })
  `,
  '5-hit.test.ts': `
    ${RECORD_PID}
    import { registerHooks } from 'node:module'
    import { expect, test } from 'vitest'
    import { condCustom, condDefault, importer } from './fixture.ts'
    test('require() while built-ins are replaced and require.resolve() with another condition', () => {
      const { includes, endsWith } = String.prototype
      const { join } = Array.prototype
      const { isArray } = Array
      const { keys } = Object
      const { forEach, has, add } = Set.prototype
      const { get, set } = Reflect
      const fail = () => { throw new Error('replaced') }
      let resolved
      try {
        String.prototype.includes = fail
        String.prototype.endsWith = fail
        Array.prototype.join = fail
        Array.isArray = fail
        Object.keys = fail
        Set.prototype.forEach = fail
        Set.prototype.has = fail
        Set.prototype.add = fail
        Reflect.get = fail
        Reflect.set = fail
        resolved = importer.require('dep')
      } finally {
        String.prototype.includes = includes
        String.prototype.endsWith = endsWith
        Array.prototype.join = join
        Array.isArray = isArray
        Object.keys = keys
        Set.prototype.forEach = forEach
        Set.prototype.has = has
        Set.prototype.add = add
        Reflect.get = get
        Reflect.set = set
      }
      expect(resolved).toBe('near')
      expect(importer.resolve('cond')).toBe(condDefault)
      const hooks = registerHooks({
        resolve: (s, ctx, next) => next(s, { ...ctx, conditions: [...ctx.conditions, 'custom'] }),
      })
      try { expect(importer.resolve('cond')).toBe(condCustom) } finally { hooks.deregister() }
    })
  `,
  '6-write.test.ts': `
    ${RECORD_PID}
    import fs, { mkdirSync, rmSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { expect, test } from 'vitest'
    import { generated, importer, lookupPaths, near, other, otherItem, written } from './fixture.ts'
    test('require.resolve() of written packages, external lookup paths, and replaced realpathSync', () => {
      rmSync(written, { recursive: true, force: true })
      mkdirSync(written, { recursive: true })
      writeFileSync(join(written, 'package.json'), '{ "main": "a.js" }\\n')
      writeFileSync(join(written, 'a.js'), 'module.exports = "a"\\n')
      expect(importer.resolve(written)).toBe(join(written, 'a.js'))
      rmSync(generated, { recursive: true, force: true })
      expect(importer.resolve('./item', { paths: lookupPaths })).toBe(otherItem)
      const orig = fs.realpathSync
      Reflect.set(fs, 'realpathSync', (p, ...rest) => (p === near ? other : Reflect.apply(orig, fs, [p, ...rest])))
      try { expect(importer.resolve('dep')).toBe(other) } finally { Reflect.set(fs, 'realpathSync', orig) }
    })
  `,
  '7-after-write.test.ts': `
    ${RECORD_PID}
    import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { afterAll, expect, test } from 'vitest'
    import { generated, importer, lookupPaths, near, written } from './fixture.ts'
    afterAll(() => {
      rmSync(written, { recursive: true, force: true })
      rmSync(generated, { recursive: true, force: true })
    })
    test('require.resolve() sees updated package and new lookup path', () => {
      writeFileSync(join(written, 'package.json'), '{ "main": "b.js" }\\n')
      writeFileSync(join(written, 'b.js'), 'module.exports = "b"\\n')
      rmSync(join(written, 'a.js'))
      expect(importer.resolve(written)).toBe(join(written, 'b.js'))
      mkdirSync(generated, { recursive: true })
      writeFileSync(join(generated, 'item.js'), 'module.exports = "generated"\\n')
      expect(importer.resolve('./item', { paths: lookupPaths })).toBe(join(generated, 'item.js'))
      expect(importer.resolve('dep')).toBe(near)
    })
  `,
  '8-require.test.ts': `
    ${RECORD_PID}
    import Module from 'node:module'
    import { expect, test } from 'vitest'
    import { importer, other } from './fixture.ts'
    test('require() with replaced _resolveFilename is not cached', () => {
      const orig = Reflect.get(Module, '_resolveFilename')
      Reflect.set(Module, '_resolveFilename', function (req, ...rest) {
        return req === 'dep' ? other : Reflect.apply(orig, this, [req, ...rest])
      })
      try { expect(importer.require('dep')).toBe('other') } finally { Reflect.set(Module, '_resolveFilename', orig) }
    })
  `,
  '9-after-require.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    import { importer } from './fixture.ts'
    test('require() in next file resolves near', () => { expect(importer.require('dep')).toBe('near') })
  `,
  'paths.test.ts': `
    ${RECORD_PID}
    import { registerHooks } from 'node:module'
    import { join } from 'node:path'
    import { expect, test } from 'vitest'
    import { importer, near, other, otherDir } from './fixture.ts'
    test('require.resolve() respects paths, module.paths, and clears mark on Node cache hit', () => {
      expect(importer.resolve('dep')).toBe(near)
      expect(importer.resolve('dep', { paths: [otherDir] })).toBe(other)
      importer.paths.unshift(join(otherDir, 'node_modules'))
      try { expect(importer.resolve('dep')).toBe(other) } finally { importer.paths.shift() }
      const hooks = registerHooks({
        resolve: (s, ctx, next) => next(s, { ...ctx, conditions: ['node', 'default'] }),
      })
      try { expect(importer.resolve('dep', { paths: [otherDir] })).toBe(other) } finally { hooks.deregister() }
      expect(importer.require('dep')).toBe('near')
      expect(importer.require('dep')).toBe('near')
      expect(importer.resolve('dep', { paths: [otherDir] })).toBe(other)
    })
  `,
}

const HOOK_GLOBALS_FILES: Record<string, string> = {
  'vitest.config.mjs': `
    import { nodeInstances } from '@vitest/pool-node-instances'
    ${BY_NAME_CONFIG_SNIPPET}
    export default {
      test: {
        pool: ${poolConfigExpr()},
        sequence: { sequencer: ByName },
      },
    }
  `,
  'local-module.ts': `export const value = 'local'\n`,
  'node_modules/hook-globals-cjs/package.json': JSON.stringify({
    name: 'hook-globals-cjs',
    type: 'commonjs',
    main: 'index.js',
  }),
  'node_modules/hook-globals-cjs/index.js': `exports.value = 'cjs'\n`,
  'node_modules/hook-globals-esm/package.json': JSON.stringify({
    name: 'hook-globals-esm',
    type: 'module',
    exports: './index.js',
  }),
  'node_modules/hook-globals-esm/index.js': `export const value = 'esm'\n`,
  'node_modules/hook-globals-require/package.json': JSON.stringify({
    name: 'hook-globals-require',
    type: 'commonjs',
    main: 'index.js',
  }),
  'node_modules/hook-globals-require/dep.js': `exports.value = 'require'\n`,
  'node_modules/hook-globals-require/index.js': `module.exports = require('./dep.js')\n`,
  'prototype-methods.test.ts': `
    ${RECORD_PID}
    import { createRequire } from 'node:module'
    import { expect, test } from 'vitest'
    const requireFromHere = createRequire(import.meta.url)
    test('requires from node_modules while built-in prototype methods are replaced', () => {
      const { startsWith, includes } = String.prototype
      const { join } = Array.prototype
      const { stringify } = JSON
      const iterator = Uint8Array.prototype[Symbol.iterator]
      const { subarray, slice } = Buffer.prototype
      const fail = () => { throw new Error('replaced method') }
      let loaded
      try {
        String.prototype.startsWith = fail
        String.prototype.includes = fail
        Array.prototype.join = fail
        JSON.stringify = fail
        Uint8Array.prototype[Symbol.iterator] = fail
        Buffer.prototype.subarray = fail
        Buffer.prototype.slice = fail
        loaded = requireFromHere('hook-globals-require')
      } finally {
        String.prototype.startsWith = startsWith
        String.prototype.includes = includes
        Array.prototype.join = join
        JSON.stringify = stringify
        Uint8Array.prototype[Symbol.iterator] = iterator
        Buffer.prototype.subarray = subarray
        Buffer.prototype.slice = slice
      }
      expect(loaded).toEqual({ value: 'require' })
    })
  `,
  'structured-clone.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    test('receives RPC after globalThis.structuredClone is deleted', async () => {
      Reflect.set(globalThis, 'structuredClone', undefined)
      const { value } = await import('./local-module.ts')
      expect(value).toBe('local')
    })
  `,
  'text-decoder.test.ts': `
    ${RECORD_PID}
    import { expect, test } from 'vitest'
    test('imports from node_modules after globalThis.TextDecoder is deleted', async () => {
      Reflect.set(globalThis, 'TextDecoder', undefined)
      const esm = await import('hook-globals-esm')
      const cjs = await import('hook-globals-cjs')
      expect(esm.value).toBe('esm')
      expect(cjs.value).toBe('cjs')
    })
  `,
}

beforeAll(async () => {
  agedRoot = mkdtempSync(join(import.meta.dirname, '..', 'vitest-test-aged-'))
  for (const pool of ['forks', 'node-instances'] as const) {
    writeFiles(join(agedRoot, `resolve-cache-${pool}`), RESOLVE_CACHE_FILES)
    writeFiles(join(agedRoot, `hook-globals-${pool}`), HOOK_GLOBALS_FILES)
    writeFiles(join(agedRoot, `load-cache-${pool}`), LOAD_CACHE_FILES)
    writeFiles(join(agedRoot, `changing-${pool}`), CHANGING_FILES)
    writeFiles(join(agedRoot, `module-register-${pool}`), MODULE_REGISTER_FILES)
    setupApiDir(join(agedRoot, `api-${pool}`))
    setupWatchDir(join(agedRoot, `watch-${pool}`))
  }
  // One single wait covers all pre-aged cache tests so ctimeMs < performance.timeOrigin - 2000.
  await delay(2200)
})

afterAll(() => {
  rmSync(agedRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
})

test('caches require() resolution in node_modules without caching require.resolve(), custom paths, or replaced resolvers, and respects resolveCache: false', async () => {
  for (const [name, expectedHosts] of [
    ['resolve-cache', 1],
    ['hook-globals', 1],
  ] as const) {
    const forks = await runCliInPrebuiltDir(join(agedRoot, `${name}-forks`), 'forks')
    const ni = await runCliInPrebuiltDir(join(agedRoot, `${name}-node-instances`), 'node-instances')
    expect(ni.files).toEqual(forks.files)
    expect(ni.tests).toEqual(forks.tests)
    expect(ni.stderr).not.toContain('Using the "forks" pool instead.')
    expect(ni.stderr).not.toContain('A child process exited')
    expect(ni.pids.size).toBe(expectedHosts)
  }

  await comparePools(
    {
      ...RESOLVE_PACKAGES,
      'vitest.config.mjs': `
        import { nodeInstances } from '@vitest/pool-node-instances'
        ${BY_NAME_CONFIG_SNIPPET}
        export default {
          test: {
            sequence: { sequencer: ByName },
            projects: [
              { extends: true, test: { name: 'cached', pool: ${poolConfigExpr()}, include: ['1-cached.test.ts'] } },
              { extends: true, test: { name: 'uncached', pool: ${poolConfigExpr('{ resolveCache: false }')}, include: ['*-uncached*.test.ts'] } },
            ],
          },
        }
      `,
      'fixture.ts': `
        import { createRequire } from 'node:module'
        import { join } from 'node:path'
        export const importer = createRequire(import.meta.url)('importer')
        export const otherModules = join(import.meta.dirname, 'node_modules/other/node_modules')
      `,
      '1-cached.test.ts': `import { expect, test } from 'vitest'\nimport { importer } from './fixture.ts'\ntest('cached', () => { expect(importer.require('dep')).toBe('near') })\n`,
      '2-uncached.test.ts': `import { expect, test } from 'vitest'\nimport { importer } from './fixture.ts'\ntest('uncached', () => { expect(importer.require('dep')).toBe('near') })\n`,
      '3-uncached-paths.test.ts': `
        import { expect, test } from 'vitest'
        import { importer, otherModules } from './fixture.ts'
        test('require() after module.paths mutation works with resolveCache: false', () => {
          importer.paths.unshift(otherModules)
          try { expect(importer.require('dep')).toBe('other') } finally { importer.paths.shift() }
        })
      `,
    },
    { config: { maxWorkers: 1 } },
  )
})

test('caches pre-existing node_modules sources, upgrades typeless entries, invalidates changed files, and disables hooks on module.register()', async () => {
  for (const [name, expectedHosts] of [
    ['load-cache', 1],
    ['changing', undefined],
    ['module-register', undefined],
  ] as const) {
    const forks = await runCliInPrebuiltDir(join(agedRoot, `${name}-forks`), 'forks')
    const ni = await runCliInPrebuiltDir(join(agedRoot, `${name}-node-instances`), 'node-instances')
    expect(ni.files).toEqual(forks.files)
    expect(ni.tests).toEqual(forks.tests)
    expect(ni.stderr).not.toContain('Using the "forks" pool instead.')
    expect(ni.stderr).not.toContain('A child process exited')
    if (expectedHosts !== undefined) {
      expect(ni.pids.size).toBe(expectedHosts)
    }
  }
})

test('revalidates node_modules source, exports, and package type changes across programmatic API runs and collects', async () => {
  const steps = [1, 2, 3, 4]
  const outer = (s: number) => (s % 2 === 0 ? 'b' : 'a')
  const kind = (s: number) => (s % 2 === 0 ? 'undefined' : 'object')
  const actual = (s: number) => (s % 2 === 0 ? 'object' : 'undefined')

  const expected = steps.map((step) =>
    Array.from(
      { length: 4 },
      () =>
        `got {"dep":${step},"outer":"${outer(step)}","kind":"${kind(step)}","actual":"${actual(step)}"}: ${step === 2 ? 'collected' : 'passed'}`,
    ),
  )

  for (const pool of ['forks', 'node-instances'] as const) {
    const dir = join(agedRoot, `api-${pool}`)
    const driver = `
      import { writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { createVitest } from 'vitest/node'
      import { nodeInstances } from '@vitest/pool-node-instances'
      const dir = ${JSON.stringify(dir)}
      const poolName = ${JSON.stringify(pool)}
      function writeStep(step) {
        const outer = step % 2 === 0 ? 'b' : 'a'
        const kindPkg = step === 1 ? { main: 'index.js', type: 'commonjs' } : step === 3 ? { main: 'index.js' } : { main: 'index.js', type: 'module' }
        const actualPkg = { main: 'index.js', type: step % 2 === 0 ? 'commonjs' : 'module' }
        writeFileSync(join(dir, 'node_modules/dep/index.cjs'), \`module.exports = \${step}\\n\`)
        writeFileSync(join(dir, 'node_modules/pkg/package.json'), JSON.stringify({ exports: \`./\${outer}.cjs\` }))
        writeFileSync(join(dir, 'node_modules/kind/package.json'), JSON.stringify(kindPkg))
        writeFileSync(join(dir, 'node_modules/kind-actual/package.json'), JSON.stringify(actualPkg))
      }
      const vitest = await createVitest('test', {
        root: dir,
        config: false,
        watch: false,
        reporters: [{}],
        maxWorkers: 1,
        pool: poolName === 'node-instances' ? nodeInstances({ fallback: 'error' }) : 'forks',
      })
      const specs = await vitest.globTestSpecifications()
      const out = []
      for (const step of [1, 2, 3, 4]) {
        if (step > 1) writeStep(step)
        const collect = step === 2
        const { testModules, unhandledErrors } = collect
          ? await vitest.collectTests(specs)
          : await vitest.runTestSpecifications(specs)
        const tests = testModules.flatMap((m) => [...m.children.allTests()])
        out.push([
          ...tests.map((t) => \`\${t.name}: \${collect ? 'collected' : t.result().state}\`).sort(),
          ...unhandledErrors.map((e) => \`error: \${e.message}\`),
        ])
      }
      await vitest.close()
      process.stdout.write(JSON.stringify(out) + '\\n')
    `
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', driver],
      {
        cwd: import.meta.dirname,
        timeout: 110_000,
      },
    )
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toEqual(expected)
  }
})

test('keeps unchanged node_modules cached without disk reads across watch reruns and invalidates modified files', async () => {
  const requiredTest = (step: number) =>
    `import { createRequire } from 'node:module'\nimport { expect, test } from 'vitest'\n// step ${step}\ntest('required', () => { expect(createRequire(import.meta.url)('./lib/required.cjs')).toBe(1) })\n`
  const modulesTest = (val: number) =>
    `import { createRequire } from 'node:module'\nimport { expect, test } from 'vitest'\n// val ${val}\ntest('node_modules', () => { const r = createRequire(import.meta.url); expect(r('./node_modules/unchanged/index.cjs')).toBe('unchanged'); expect(r('./node_modules/watched/index.cjs')).toBe(${val}) })\n`

  const steps: [[string, string][], string, string[]][] = [
    [[], 'Tests  3 passed', ['unchanged', 'watched']],
    [[['src/value.ts', 'export const value = 2\n']], 'Tests  1 failed', []],
    [[['src/value.ts', 'export const value = 1\n']], 'Tests  1 passed', []],
    [
      [
        ['lib/required.cjs', 'module.exports = 2\n'],
        ['required.test.ts', requiredTest(2)],
      ],
      'Tests  1 failed',
      [],
    ],
    [
      [
        ['lib/required.cjs', 'module.exports = 1\n'],
        ['required.test.ts', requiredTest(1)],
      ],
      'Tests  1 passed',
      [],
    ],
    [[['modules.test.ts', modulesTest(1)]], 'Tests  1 passed', []],
    [
      [
        ['node_modules/watched/index.cjs', 'module.exports = 2\n'],
        ['modules.test.ts', modulesTest(2)],
      ],
      'Tests  1 passed',
      ['watched'],
    ],
    [
      [
        ['node_modules/watched/index.cjs', 'module.exports = 3\n'],
        ['modules.test.ts', modulesTest(3)],
      ],
      'Tests  1 passed',
      ['watched'],
    ],
  ]

  async function runWatch(pool: 'forks' | 'node-instances') {
    const dir = join(agedRoot, `watch-${pool}`)
    const loadsLog = join(dir, 'loads.log')
    const { VSCODE_INSPECTOR_OPTIONS: _, ...baseEnv } = process.env
    const child = spawn(
      process.execPath,
      [vitestBin, 'watch', '--configLoader', 'runner', '--reporter=default', '--no-color'],
      {
        cwd: dir,
        env: { ...baseEnv, POOL: pool, CI: '', AI_AGENT: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    let output = ''
    let errors = ''
    let watcherReady = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (!watcherReady && stripVTControlCharacters(output).includes('[watch-ready]')) {
        watcherReady = true
      }
    })
    child.stderr.on('data', (chunk: string) => {
      errors += chunk
    })

    const waitSummary = async () => {
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `Watch exited early (${pool}, code=${child.exitCode}, signal=${child.signalCode}):\n${output}\n${errors}`,
          )
        }
        const text = stripVTControlCharacters(output)
        if (watcherReady && /(?:Waiting|Watching) for file changes\.\.\./.test(text)) {
          const line = text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .findLast((l) => l.startsWith('Tests '))
          if (line) {
            return line.replace(/\s*\(\d+\)$/, '')
          }
        }
        await delay(40)
      }
      throw new Error(
        `Watch timed out (${pool}, watcherReady=${watcherReady}):\n${output}\n${errors}`,
      )
    }

    const summaries: string[] = []
    const loads: string[][] = []
    try {
      for (const [writes] of steps) {
        if (writes.length > 0) {
          output = ''
          writeFileSync(loadsLog, '')
          for (const [file, content] of writes) {
            writeFileSync(join(dir, file), content)
          }
        }
        summaries.push(await waitSummary())
        loads.push(readFileSync(loadsLog, 'utf8').split('\n').filter(Boolean).sort())
      }
    } finally {
      child.kill()
      await new Promise((resolve) => child.once('close', resolve))
    }
    return { summaries, loads, errors }
  }

  const forks = await runWatch('forks')
  const ni = await runWatch('node-instances')

  const expectedSummaries = steps.map((s) => s[1])
  expect(forks.summaries).toEqual(expectedSummaries)
  expect(ni.summaries).toEqual(expectedSummaries)
  expect(ni.errors).not.toContain('Using the "forks" pool instead.')
  expect(ni.loads).toEqual(steps.map((s) => s[2]))
})
