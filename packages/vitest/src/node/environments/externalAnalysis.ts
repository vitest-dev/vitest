import type { DevEnvironment, ESTree } from 'vite'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { cleanUrl } from '@vitest/utils/helpers'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import * as esModuleLexer from 'es-module-lexer'
import { dirname, extname, isAbsolute } from 'pathe'
import { parseSync } from 'vite'
import { isBuiltin } from '../../utils/modules'
import { declaresNoSideEffects, isEsmFile } from './moduleSideEffects'

type Resolve = (id: string, importer: string) => Promise<string | undefined>

const results = new Map<string, Promise<boolean>>()
const moduleTypes = new Map<string, Promise<'module' | 'commonjs'>>()
const resolvers = new WeakMap<object, Resolve>()

export interface ExternalAnalysisStore {
  get: (file: string) => Promise<boolean | undefined>
  set: (file: string, topLevelAwait: boolean) => void
}

/**
 * Reads the ES module graph of an external module without a transform.
 * `require` cannot load a graph with top-level `await`.
 */
export function hasTopLevelAwait(
  environment: DevEnvironment,
  externalize: string,
  store?: ExternalAnalysisStore,
): Promise<boolean> {
  const file = toFile(externalize)
  if (!file) {
    return Promise.resolve(false)
  }
  let result = results.get(file)
  if (!result) {
    result = (async () => {
      const stored = await store?.get(file)
      if (stored !== undefined) {
        return stored
      }
      const topLevelAwait = await checkGraph(file, getResolver(environment))
      store?.set(file, topLevelAwait)
      return topLevelAwait
    })()
    results.set(file, result)
  }
  return result
}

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
    await esModuleLexer.init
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

// the result of every file in a walked graph, so the next graphs stop at these files
const graphResults = new WeakMap<Resolve, Map<string, boolean>>()

async function checkGraph(root: string, resolve: Resolve): Promise<boolean> {
  let known = graphResults.get(resolve)
  if (!known) {
    known = new Map()
    graphResults.set(resolve, known)
  }
  const imports = new Map<string, string[]>()
  const own = new Set<string>()
  const discover = async (file: string): Promise<void> => {
    if (known.has(file) || imports.has(file)) {
      return
    }
    imports.set(file, [])
    const node = await readGraphNode(file, resolve)
    if (node.topLevelAwait) {
      own.add(file)
    }
    imports.set(file, node.imports)
    await Promise.all(node.imports.map(discover))
  }
  await discover(root)
  return findTopLevelAwait(root, imports, own, known)
}

async function readGraphNode(
  file: string,
  resolve: Resolve,
): Promise<{ topLevelAwait: boolean; imports: string[] }> {
  const analysis = isEsmFile(file) ? await analyzeFile(file) : undefined
  if (!analysis || analysis.topLevelAwait) {
    return { topLevelAwait: !!analysis?.topLevelAwait, imports: [] }
  }
  const resolved = await Promise.all(
    analysis.specifiers.map((specifier) =>
      isBuiltin(specifier) ? undefined : resolve(specifier, file),
    ),
  )
  return {
    topLevelAwait: false,
    imports: resolved.flatMap((id) => (id ? [cleanUrl(id)] : [])),
  }
}

// Tarjan's algorithm: the files of an import cycle get the same result
function findTopLevelAwait(
  root: string,
  imports: Map<string, string[]>,
  own: Set<string>,
  known: Map<string, boolean>,
): boolean {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const frames: { file: string; next: number }[] = []
  const visit = (file: string) => {
    const order = index.size
    index.set(file, order)
    low.set(file, order)
    stack.push(file)
    frames.push({ file, next: 0 })
  }
  if (!known.has(root)) {
    visit(root)
  }
  while (frames.length) {
    const frame = frames[frames.length - 1]
    const children = imports.get(frame.file)!
    if (frame.next < children.length) {
      const child = children[frame.next++]
      if (known.has(child)) {
        continue
      }
      if (index.has(child)) {
        // the child is on the stack, it is in the same cycle
        low.set(frame.file, Math.min(low.get(frame.file)!, index.get(child)!))
      } else {
        visit(child)
      }
      continue
    }
    frames.pop()
    const parent = frames[frames.length - 1]
    if (parent) {
      low.set(parent.file, Math.min(low.get(parent.file)!, low.get(frame.file)!))
    }
    if (low.get(frame.file) === index.get(frame.file)) {
      const component = stack.splice(stack.lastIndexOf(frame.file))
      const result = component.some(
        (file) => own.has(file) || imports.get(file)!.some((child) => known.get(child) === true),
      )
      for (const file of component) {
        known.set(file, result)
      }
    }
  }
  return known.get(root)!
}

function hasOwnTopLevelAwait(program: ESTree.Program): boolean {
  let found = false
  const visit = (node: unknown): void => {
    if (found || typeof node !== 'object' || node === null) {
      return
    }
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (!('type' in node)) {
      return
    }
    const type = node.type
    if (
      type === 'FunctionDeclaration' ||
      type === 'FunctionExpression' ||
      type === 'ArrowFunctionExpression'
    ) {
      return
    }
    if (
      type === 'AwaitExpression' ||
      (type === 'ForOfStatement' && Reflect.get(node, 'await') === true) ||
      (type === 'VariableDeclaration' && Reflect.get(node, 'kind') === 'await using')
    ) {
      found = true
      return
    }
    for (const key in node) {
      if (key !== 'parent') {
        visit(Reflect.get(node, key))
      }
    }
  }
  visit(program.body)
  return found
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
}

interface FileAnalysis {
  exports: FileExports
  // the sources of static imports and re-exports
  specifiers: string[]
  topLevelAwait: boolean
}

const fileAnalyses = new Map<string, Promise<FileAnalysis | undefined>>()

/**
 * Finds the files that declare the imported names of an external module
 * whose package declares `"sideEffects": false`, so the worker loads only those.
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
  return isEsmFile(file) && declaresNoSideEffects(file)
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
  const exports = (await analyzeFile(file))?.exports
  if (!exports) {
    return 'unknown'
  }
  if (exports.local.has(name)) {
    return { file, name }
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

// both analyses read the same files, so each file is parsed once
function analyzeFile(file: string): Promise<FileAnalysis | undefined> {
  let analysis = fileAnalyses.get(file)
  if (!analysis) {
    analysis = readFile(file, 'utf-8').then(
      (code) => parseFile(file, code),
      () => undefined,
    )
    fileAnalyses.set(file, analysis)
  }
  return analysis
}

function parseFile(file: string, code: string): FileAnalysis {
  // es-module-lexer plus a separate top-level `await` check would be faster than a full parse
  const parsed = parseSync(file, code, { lang: 'js', sourceType: 'module' })
  const module = parsed.module
  const specifiers = new Set<string>()
  // `import { a } from './a'; export { a }` re-exports the binding of './a'
  const imports = new Map<string, { specifier: string; name: string }>()
  for (const statement of module.staticImports) {
    specifiers.add(statement.moduleRequest.value)
    for (const entry of statement.entries) {
      imports.set(entry.localName.value, {
        specifier: statement.moduleRequest.value,
        name:
          entry.importName.kind === 'NamespaceObject'
            ? '*'
            : entry.importName.kind === 'Default'
              ? 'default'
              : (entry.importName.name ?? ''),
      })
    }
  }
  const exports: FileExports = { local: new Set(), reexports: new Map(), star: [] }
  for (const statement of module.staticExports) {
    for (const entry of statement.entries) {
      const exportName = entry.exportName.kind === 'Default' ? 'default' : entry.exportName.name
      if (entry.moduleRequest) {
        specifiers.add(entry.moduleRequest.value)
        if (entry.importName.kind === 'AllButDefault') {
          exports.star.push(entry.moduleRequest.value)
        } else if (exportName) {
          exports.reexports.set(exportName, {
            specifier: entry.moduleRequest.value,
            name: entry.importName.kind === 'All' ? '*' : (entry.importName.name ?? ''),
          })
        }
      } else if (exportName) {
        const imported = entry.localName.name ? imports.get(entry.localName.name) : undefined
        if (imported) {
          exports.reexports.set(exportName, imported)
        } else {
          exports.local.add(exportName)
        }
      }
    }
  }
  return {
    exports,
    specifiers: Array.from(specifiers),
    // the AST is read only if the code can have top-level `await`
    topLevelAwait: code.includes('await') && hasOwnTopLevelAwait(parsed.program),
  }
}
