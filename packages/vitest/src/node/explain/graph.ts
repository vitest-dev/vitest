import type { StaticMockCall } from '@vitest/mocker/node'
import type { DevEnvironment } from 'vite'
import type { TestProject } from '../project'
import type { ExternalizeReason } from '../resolver'
import os from 'node:os'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { isObject, unwrapId } from '@vitest/utils/helpers'
import { getCachedVitestImport } from '../../runtime/moduleRunner/cachedResolver'
import { limitConcurrency } from '../../utils/limit-concurrency'
import { isBuiltin } from '../../utils/modules'
import { getStaticMocks, resolveStaticMocks } from '../environments/staticMocks'
import { getMockKey } from './utils'

interface ModuleImport {
  id: string
  /** Every import of the module is a dynamic `import()`. */
  dynamic: boolean
  /** `null` if it's not known which exports are used, for example, in `import * as ns`. */
  names: string[] | null
  /** Loaded by `vi.mock` or `vi.importActual`, there is no import statement. */
  implicit?: boolean
}

type ModuleExport = { local: true } | { local: false; id: string; name: string | null }

export interface GraphModule {
  id: string
  external: boolean
  error?: string
  code?: string
  imports: ModuleImport[]
  /** Positions of import statements in `code`. */
  positions: { id: string; index: number }[]
  mocks: StaticMockCall[]
  /** Keys of the modules passed down to `vi.mock`. */
  mocked: Set<string>
  /** Keys of the modules that are never loaded because this module mocks them. */
  replaced: Set<string>
  exports: Map<string, ModuleExport>
  exportAll: string[]
}

export interface ImportLocation {
  specifier: string
  line: number
}

export type ResolveImport = (importer: GraphModule, imported: ModuleImport) => string[]

// matches `import x from ''`, `import ''`, `export * from ''` and `import('')`
const IMPORT_STATEMENT_RE = /^(?:await\s+)?(?:import|export)\b[^'"`;=]*(['"`])([^'"`]+)\1/

export class ModuleGraph {
  private modules = new Map<string, Promise<GraphModule>>()
  private loaded = new Map<string, GraphModule>()
  private locations = new Map<string, Map<string, ImportLocation>>()
  private limit = limitConcurrency(os.availableParallelism())

  constructor(
    private project: TestProject,
    private environment: DevEnvironment,
  ) {}

  get(id: string): GraphModule | undefined {
    return this.loaded.get(id)
  }

  load(id: string): Promise<GraphModule> {
    let promise = this.modules.get(id)
    if (!promise) {
      promise = this.createModule(id).then((module) => {
        this.loaded.set(id, module)
        return module
      })
      this.modules.set(id, promise)
    }
    return promise
  }

  async walk(roots: string[], replaced: Set<string>): Promise<void> {
    const visited = new Set<string>()
    const visit = async (id: string): Promise<void> => {
      if (visited.has(id)) {
        return
      }
      visited.add(id)
      const { imports } = await this.load(id)
      await Promise.all(
        imports.filter(({ id }) => !replaced.has(getMockKey(id))).map(({ id }) => visit(id)),
      )
    }
    await Promise.all(roots.map(visit))
  }

  /** Modules that are loaded by `roots`, including the roots. */
  reach(roots: string[], replaced: Set<string>, resolveImport?: ResolveImport): Set<string> {
    const reached = new Set(roots)
    // the set is extended while it's iterated
    for (const id of reached) {
      const module = this.loaded.get(id)
      module?.imports.forEach((imported) => {
        const targets = resolveImport ? resolveImport(module, imported) : [imported.id]
        targets.forEach((target) => {
          if (!replaced.has(getMockKey(target))) {
            reached.add(target)
          }
        })
      })
    }
    return reached
  }

  findChain(
    root: string,
    replaced: Set<string>,
    matches: (id: string) => boolean,
    includeDynamic = true,
  ): string[] | undefined {
    const importers = new Map<string, string | undefined>([[root, undefined]])
    for (const id of importers.keys()) {
      for (const imported of this.loaded.get(id)?.imports ?? []) {
        if (imported.dynamic && !includeDynamic) {
          continue
        }
        if (matches(imported.id)) {
          const chain = [imported.id]
          for (let current: string | undefined = id; current; current = importers.get(current)) {
            chain.unshift(current)
          }
          return chain
        }
        if (!importers.has(imported.id) && !replaced.has(getMockKey(imported.id))) {
          importers.set(imported.id, id)
        }
      }
    }
  }

  /** Finds the module that defines the export, following re-exports. */
  resolveExport(id: string, name: string, visited: Set<string> = new Set()): string | undefined {
    const module = this.loaded.get(id)
    if (!module || module.external || module.error || visited.has(id)) {
      return
    }
    visited.add(id)
    const exported = module.exports.get(name)
    if (exported) {
      if (exported.local) {
        return id
      }
      if (exported.name === null || this.loaded.get(exported.id)?.external) {
        return exported.id
      }
      return this.resolveExport(exported.id, exported.name, visited)
    }
    if (name === 'default') {
      return
    }
    for (const target of module.exportAll) {
      const resolved = this.resolveExport(target, name, visited)
      if (resolved) {
        return resolved
      }
    }
  }

  /** Finds the first import statement of every module imported by `id`. */
  getLocations(id: string): Map<string, ImportLocation> {
    let locations = this.locations.get(id)
    if (!locations) {
      locations = this.collectLocations(id)
      this.locations.set(id, locations)
    }
    return locations
  }

  async resolve(specifier: string, importer: string): Promise<string | undefined> {
    const resolved = await this.environment.pluginContainer
      .resolveId(specifier, importer)
      .catch(() => null)
    return resolved?.id
  }

  getExternalizeReason(id: string): Promise<ExternalizeReason> {
    return this.project._resolver.getExternalizeReason(id)
  }

  private collectLocations(id: string): Map<string, ImportLocation> {
    const locations = new Map<string, ImportLocation>()
    const module = this.loaded.get(id)
    const map = this.environment.moduleGraph.getModuleById(id)?.transformResult?.map
    if (!module?.code || !map || !('version' in map)) {
      return locations
    }
    const traceMap = new TraceMap(JSON.stringify(map))
    for (const { id, index } of module.positions) {
      const before = module.code.slice(0, index)
      const line = before.split('\n').length
      const column = index - (before.lastIndexOf('\n') + 1)
      const original = originalPositionFor(traceMap, { line, column })
      if (original.source == null) {
        continue
      }
      const source = traceMap.sourcesContent?.[traceMap.sources.indexOf(original.source)]
      const statement = source
        ?.split('\n')
        .slice(original.line - 1)
        .join('\n')
        .slice(original.column)
      // code added by plugins can be mapped to an unrelated position
      const specifier = statement?.match(IMPORT_STATEMENT_RE)?.[2]
      const previous = locations.get(id)
      if (specifier && (!previous || original.line < previous.line)) {
        locations.set(id, { specifier, line: original.line })
      }
    }
    return locations
  }

  private async createModule(id: string): Promise<GraphModule> {
    const module: GraphModule = {
      id,
      external: false,
      imports: [],
      positions: [],
      mocks: [],
      mocked: new Set(),
      replaced: new Set(),
      exports: new Map(),
      exportAll: [],
    }
    if (isBuiltin(id)) {
      module.external = true
      return module
    }
    try {
      const transformed = await this.limit(() =>
        this.project._transformService.transform(id, this.environment),
      )
      if (!transformed) {
        module.external = true
        return module
      }
      module.code = transformed.code
      await this.collectImports(module, transformed.code)
      await this.collectMocks(module, getStaticMocks(this.environment, id, transformed))
    } catch (error) {
      // bundler errors are serialized to plain objects
      module.error = isObject(error) ? String((error as Error).message) : String(error)
    }
    return module
  }

  private async collectImports(module: GraphModule, code: string): Promise<void> {
    const { statements, exports, exportAll } = parseTransformedCode(code)
    const ids = new Map<string, string>()
    await Promise.all(
      Array.from(new Set(statements.map(({ url }) => url)), async (url) => {
        if (getCachedVitestImport(url, this.environment.config.root)) {
          return
        }
        const node = await this.environment.moduleGraph.getModuleByUrl(unwrapId(url))
        ids.set(url, node?.id ?? unwrapId(url))
      }),
    )

    const imports = new Map<string, ModuleImport>()
    const variables = new Map<string, string>()
    for (const { url, variable, dynamic, names, index } of statements) {
      const id = ids.get(url)
      if (!id) {
        continue
      }
      module.positions.push({ id, index })
      if (variable) {
        variables.set(variable, id)
      }
      const previous = imports.get(id)
      if (previous) {
        previous.dynamic &&= dynamic
        previous.names =
          previous.names && names ? Array.from(new Set([...previous.names, ...names])) : null
      } else {
        imports.set(id, { id, dynamic, names })
      }
    }
    module.imports = Array.from(imports.values())

    for (const { name, variable, property } of exports) {
      const id = variable && variables.get(variable)
      module.exports.set(name, id ? { local: false, id, name: property } : { local: true })
    }
    module.exportAll = exportAll
      .map((variable) => variables.get(variable))
      .filter((id) => id != null)
  }

  private async collectMocks(
    module: GraphModule,
    mocks: StaticMockCall[] | null | undefined,
  ): Promise<void> {
    if (!mocks?.length) {
      return
    }
    module.mocks = mocks
    const { replaced, redirects, restored } = await resolveStaticMocks(
      this.environment,
      this.project.config,
      module.id,
      mocks,
    )
    module.replaced = new Set(Array.from(replaced, (id) => getMockKey(id)))
    for (const { method, specifier } of mocks) {
      if (method !== 'mock') {
        continue
      }
      const id = await this.resolve(specifier, module.id)
      const key = getMockKey(id ?? specifier)
      module.mocked.add(key)
      // a virtual module exists only as a mock
      if (!id) {
        module.replaced.add(key)
      }
    }
    for (const id of [...redirects, ...restored]) {
      if (!module.imports.some((imported) => imported.id === id)) {
        module.imports.push({ id, dynamic: true, names: null, implicit: true })
      }
    }
  }
}

interface ImportStatement {
  url: string
  index: number
  variable?: string
  dynamic: boolean
  names: string[] | null
}

interface ExportStatement {
  name: string
  variable?: string
  property: string | null
}

const IMPORT_RE =
  /(?:const (__vi(?:te_ssr)?_import_\d+__) = await )?(__vite_ssr_import__|__vite_ssr_dynamic_import__)\("([^"]+)"(?:, \{"importedNames":(\[[^\]]*\]))?/g
// Vite 7 can define exports as getters
const EXPORT_RE =
  /(?:__vite_ssr_exportName__\(|Object\.defineProperty\(__vite_ssr_exports__, )"([^"]+)"[^\n]*?return ([^\s;}]+)/g
const EXPORT_ALL_RE = /__vite_ssr_exportAll__\((__vi(?:te_ssr)?_import_\d+__)\)/g
const REEXPORT_RE = /^(__vi(?:te_ssr)?_import_\d+__)(?:\.([\w$]+))?$/

function parseTransformedCode(code: string): {
  statements: ImportStatement[]
  exports: ExportStatement[]
  exportAll: string[]
} {
  const statements = Array.from(
    code.matchAll(IMPORT_RE),
    ({ index, 0: text, 1: variable, 2: method, 3: url, 4: importedNames }): ImportStatement => {
      // static imports are hoisted as dynamic ones below `vi.mock`
      const hoisted = variable?.startsWith('__vi_import_')
      const names = importedNames
        ? JSON.parse(importedNames)
        : hoisted
          ? getUsedProperties(code, variable)
          : null
      return {
        url,
        index: index + text.indexOf(method),
        variable,
        dynamic: method === '__vite_ssr_dynamic_import__' && !hoisted,
        names,
      }
    },
  )
  const exports = Array.from(code.matchAll(EXPORT_RE), ([, name, value]): ExportStatement => {
    const [, variable, property = null] = value.match(REEXPORT_RE) ?? []
    return { name, variable, property }
  })
  const exportAll = Array.from(code.matchAll(EXPORT_ALL_RE), ([, variable]) => variable)
  return { statements, exports, exportAll }
}

function getUsedProperties(code: string, variable: string): string[] | null {
  const names = new Set<string>()
  for (const [, name] of code.matchAll(
    new RegExp(`${variable}(?! = await)(?:\\.([\\w$]+))?`, 'g'),
  )) {
    if (!name) {
      return null
    }
    names.add(name)
  }
  return names.size ? Array.from(names) : null
}
