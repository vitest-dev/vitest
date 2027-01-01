import type { DevEnvironment } from 'vite'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { cleanUrl } from '@vitest/utils/helpers'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import * as esModuleLexer from 'es-module-lexer'
import { dirname, extname, isAbsolute } from 'pathe'
import { isBuiltin } from '../../utils/modules'
import { getPackageSideEffects, isEsmFile, isSamePackage, listsSideEffects } from './sideEffects'

type Resolve = (id: string, importer: string) => Promise<string | undefined>

const moduleTypes = new Map<string, Promise<'module' | 'commonjs'>>()
const resolvers = new WeakMap<object, Resolve>()

function getResolver(environment: DevEnvironment): Resolve {
  const config = environment.getTopLevelConfig()
  let resolve = resolvers.get(config)
  if (!resolve) {
    const resolveFn = config.createResolver({ tryIndex: true })
    const resolved = new Map<string, Promise<string | undefined>>()
    resolve = (id, importer) => {
      const key = `${importer}\0${id}`
      let result = resolved.get(key)
      if (!result) {
        result = resolveFn(id, importer, false, true).catch(() => undefined)
        resolved.set(key, result)
      }
      return result
    }
    resolvers.set(config, resolve)
  }
  return resolve
}

/**
 * Like Node: the extension, then the `type` of the package, then the syntax of a `.js` file.
 */
export function getExternalModuleType(externalize: string): Promise<'module' | 'commonjs'> {
  const file = toFile(externalize)
  if (!file) {
    return Promise.resolve('module')
  }
  let result = moduleTypes.get(file)
  if (!result) {
    result = detectModuleType(file)
    moduleTypes.set(file, result)
  }
  return result
}

async function detectModuleType(file: string): Promise<'module' | 'commonjs'> {
  const extension = extname(file)
  if (extension === '.cjs' || extension === '.cts') {
    return 'commonjs'
  }
  if (extension !== '.js' && extension !== '') {
    return 'module'
  }
  const scope = lookupPackageScopeType(dirname(file))
  if (scope !== 'none') {
    return scope === 'esm' ? 'module' : 'commonjs'
  }
  try {
    await esModuleLexer.init()
    const [, , , hasModuleSyntax] = esModuleLexer.parse(await readFile(file, 'utf8'))
    return hasModuleSyntax ? 'module' : 'commonjs'
  } catch {
    return 'commonjs'
  }
}

function toFile(externalize: string): string | undefined {
  const file = externalize.startsWith('file://')
    ? fileURLToPath(externalize)
    : cleanUrl(externalize)
  return isAbsolute(file) ? file : undefined
}

export interface ExternalProvider {
  file: string
  // `*` is the namespace of the file
  name: string
}

interface FileExports {
  local: Set<string>
  reexports: Map<string, { specifier: string; name: string }>
  star: string[]
  // the specifiers of the static imports
  imports: string[]
}

const fileExports = new Map<string, Promise<FileExports | undefined>>()

/**
 * Finds the files that declare the imported names of an external module
 * that `package.json` declares without side effects, so the worker loads only those.
 * Returns undefined if a name cannot be found without running the code.
 */
export async function findExternalProviders(
  environment: DevEnvironment,
  externalize: string,
  names: string[],
): Promise<Record<string, ExternalProvider> | undefined> {
  const file = toFile(externalize)
  if (!file || !canSkip(file)) {
    return undefined
  }
  const resolve = getResolver(environment)
  const found = await Promise.all(names.map((name) => findProvider(file, name, resolve, new Set())))
  const providers: Record<string, ExternalProvider> = {}
  for (const [index, name] of names.entries()) {
    const provider = found[index]
    if (typeof provider !== 'object') {
      return undefined
    }
    providers[name] = provider
  }
  return providers
}

// the code of such a file does not have to run if no export of it is read
function canSkip(file: string): boolean {
  return isEsmFile(file) && getPackageSideEffects(file) === false
}

async function findProvider(
  file: string,
  name: string,
  resolve: Resolve,
  visited: Set<string>,
): Promise<ExternalProvider | 'missing' | 'unknown'> {
  if (!canSkip(file)) {
    return 'unknown'
  }
  if (visited.has(file)) {
    return 'missing'
  }
  visited.add(file)
  const exports = await readExports(file)
  if (!exports) {
    return 'unknown'
  }
  if (exports.local.has(name)) {
    return { file, name }
  }
  if (await importsSideEffects(file, exports, resolve)) {
    return 'unknown'
  }
  const reexport = exports.reexports.get(name)
  if (reexport) {
    const target = await resolveFile(reexport.specifier, file, resolve)
    if (!target) {
      return 'unknown'
    }
    if (reexport.name === '*' || !canSkip(target)) {
      return { file: target, name: reexport.name }
    }
    const provider = await findProvider(target, reexport.name, resolve, visited)
    return provider === 'missing' ? 'unknown' : provider
  }
  if (name === 'default') {
    return 'missing'
  }
  for (const specifier of exports.star) {
    const target = await resolveFile(specifier, file, resolve)
    if (!target) {
      return 'unknown'
    }
    const provider = await findProvider(target, name, resolve, visited)
    if (provider !== 'missing') {
      return provider
    }
  }
  return 'missing'
}

// the code of the file does not run, so it cannot import a file with side effects
// that `package.json` lists. Like in bundlers, the imports of the other files do not matter,
// because a file without side effects is not needed if no code reads its exports
async function importsSideEffects(
  file: string,
  exports: FileExports,
  resolve: Resolve,
): Promise<boolean> {
  if (!listsSideEffects(file)) {
    return false
  }
  const targets = await Promise.all(
    exports.imports.map((specifier) => resolveFile(specifier, file, resolve)),
  )
  return targets.some(
    (target) => target && isSamePackage(target, file) && getPackageSideEffects(target),
  )
}

async function resolveFile(
  specifier: string,
  importer: string,
  resolve: Resolve,
): Promise<string | undefined> {
  if (isBuiltin(specifier)) {
    return undefined
  }
  const resolved = await resolve(specifier, importer)
  return resolved && isAbsolute(cleanUrl(resolved)) ? cleanUrl(resolved) : undefined
}

function readExports(file: string): Promise<FileExports | undefined> {
  let exports = fileExports.get(file)
  if (!exports) {
    exports = Promise.all([readFile(file, 'utf-8'), esModuleLexer.init()])
      .then(([code]) => parseExports(code))
      .catch(() => undefined)
    fileExports.set(file, exports)
  }
  return exports
}

// `import { a } from './a'; export { a }` is a re-export of the binding of './a'
function parseExports(code: string): FileExports {
  const [imports, exported] = esModuleLexer.parse(code)
  const exports: FileExports = { local: new Set(), reexports: new Map(), star: [], imports: [] }
  for (const { type, specifier } of imports) {
    if (type !== 'dynamic' && specifier) {
      exports.imports.push(specifier)
    }
  }
  for (const entry of exported) {
    if (entry.type === 'reexport-all') {
      exports.star.push(entry.from)
      continue
    }
    if (entry.type === 'direct') {
      exports.local.add(entry.name)
      continue
    }
    const source = imports[entry.importIndex]
    // the value of `import source` or `import defer` is not a binding of that module, this file gives it
    if (source.type !== 'static' || source.phase) {
      exports.local.add(entry.name)
      continue
    }
    // an import without a name is the namespace
    exports.reexports.set(entry.name, { specifier: entry.from, name: entry.importName ?? '*' })
  }
  return exports
}
