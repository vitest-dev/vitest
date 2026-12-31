import type { Parents, Reference, StaticMockCall } from '@vitest/mocker/node'
import type { ESTree, TransformResult } from 'vite'
import type { LoaderExports, LoaderUses } from '../../../types/moduleLoader'
import type { TestCall, TestCallBindings } from '../../testCalls'
import type { PurityContext } from './purity'
import type { StatementUses } from './uses'
import { TraceMap } from '@jridgewell/trace-mapping'
import {
  createMockApiCheck,
  createMockCallCollector,
  esmWalker,
  findParent,
  getNodeTail,
  getTopLevelStatement,
  isFunctionNode,
  isInDestructuringAssignment,
  isNodeInPattern,
} from '@vitest/mocker/node'
import MagicString from 'magic-string'
import { join, normalize } from 'pathe'
import { distDir } from '../../../paths'
import {
  DYNAMIC_IMPORT,
  EXPORT_ALL,
  EXPORT_DEFAULT,
  EXPORTS,
  IMPORT,
  IMPORT_META,
  IMPORT_VARIABLE_PREFIX,
} from '../../../runtime/moduleRunner/moduleLoader/names'
import { getTestCall } from '../../testCalls'
import { generateCodeFrame } from './codeFrame'
import { parseModule } from './parse'
import { getPrimitiveConstants } from './primitives'
import { isPureModuleStatement } from './purity'
import { addOriginalLocations, createTransformMap } from './sourceMap'
import { findStatement, getModuleUses } from './uses'

interface ImportAnalysis {
  specifier: string
  // the names that the import must export, like the link step of ES modules checks them
  names?: string[]
  // the module also needs the import as a whole: a namespace import, `export *`
  // or an import without names
  namespace?: true
  // `import * as`
  namespaceImport?: true
  // `import defer`, the same specifier can also have an import that is not deferred
  defer?: true
}

export interface ModuleAnalysis {
  // the static imports, `__module_runner_import__(index)` imports one of them
  imports: ImportAnalysis[]
  exports: LoaderExports | null
  uses?: LoaderUses
  sideEffects: boolean
  topLevelAwait?: true
  // `vi.mock` or `vi.hoisted` run first, then the module waits for each of its imports
  hoistedMocks?: true
  // the module has no ES module syntax and reads a CommonJS variable
  commonjs?: true
  // the module has only import and export-from declarations, the module loader does not compile it
  reexportOnly?: true
  // the offset of the spaces after the export definitions, see `YIELD_SLOT`
  exportsEnd?: number
}

export interface ModuleLoaderTransformOptions {
  file?: string | null
  root?: string
  // a read of a property is a side effect, it can call a getter or throw
  propertyReadSideEffects?: boolean
  // a read of a global that is not known is a side effect, it can throw
  unknownGlobalSideEffects?: boolean
}

interface ModuleLoaderTransformResult {
  code: string
  map: TransformResult['map']
  deps: string[]
  dynamicDeps: string[]
  analysis: ModuleAnalysis
  // the calls that look like tests, `preParse` reads them instead of parsing the code again
  tests: TestCall[]
  staticMocks: StaticMockCall[]
}

type Node = ESTree.Node
type TopLevelStatement = ESTree.Program['body'][number]
type Identifier = Reference<Node>['id']

const HASHBANG_RE = /^#![^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/
// as long as `yield;`
const YIELD_SLOT = '      '
const DEFER_SUFFIX = '\0defer'

// the same value in every module
const MODULE_VARIABLES = ['__filename', '__dirname']
const COMMONJS_VARIABLES = ['module', 'exports', 'require', ...MODULE_VARIABLES]

// the methods of `hoistMocks` in `@vitest/mocker` and `vi.requireMock`
const MOCK_API_RE =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|unmock|hoisted|doMock|doUnmock|importActual|requireActual|requireMock)\s*\(/
const STATIC_PATH_METHODS = ['doUnmock', 'importActual', 'requireActual', 'requireMock']
const HOISTED_MODULES = ['vitest', 'vite-plus/test']
const normalizedDistDir = normalize(distDir)

// import analysis already replaced "vitest" with the file in its dist folder
// Vite makes the import relative to the root if the root has Vitest in its `node_modules`
function isMockApiModule(source: string, root: string | undefined): boolean {
  return (
    HOISTED_MODULES.includes(source) ||
    source.includes(normalizedDistDir) ||
    source.includes(distDir) ||
    (!!root && source[0] === '/' && join(root, source).startsWith(`${normalizedDistDir}/`))
  )
}

/**
 * Transforms an ES module into the format of the module runner, like Vite's
 * `ssrTransform`, and analyzes it for the module loader with the same parse.
 */
export function moduleLoaderTransform(
  code: string,
  inMap: TransformResult['map'],
  url: string,
  options: ModuleLoaderTransformOptions = {},
): ModuleLoaderTransformResult {
  const program = parseModule(url, code)

  const s = new MagicString(code)
  const fileStartIndex = HASHBANG_RE.exec(code)?.[0].length ?? 0
  let hoistIndex = fileStartIndex
  const deps = new Set<string>()
  const dynamicDeps = new Set<string>()
  const idToImportMap = new Map<string, string>()
  const declaredConst = new Set<string>()
  const declared = new Set<string>()
  const names: string[] = []
  const star: string[] = []
  // the import that a re-exported name comes from, `null` for the namespace of the import
  const from: Record<string, [specifier: string, name: string | null]> = Object.create(null)
  const importOrigins = new Map<string, [specifier: string, name: string | null]>()
  // the local binding of each export that the module declares
  const exportLocals = new Map<string, string>()
  const namesBySpecifier: Record<string, string[] | null> = Object.create(null)
  const requiredNames: Record<string, string[]> = Object.create(null)
  const namespaceImports = new Set<string>()
  let uid = 0
  // `__module_runner_import__(index)` imports `imports[index]`
  const specifierIndexes = new Map<string, number>()
  // `import defer` has its own index
  const addSpecifier = (specifier: string): number => {
    let index = specifierIndexes.get(specifier)
    if (index === undefined) {
      index = specifierIndexes.size
      specifierIndexes.set(specifier, index)
      deps.add(removeDeferSuffix(specifier))
    }
    return index
  }
  const recordNames = (specifier: string, importedNames: string[] | null) => {
    const current = namesBySpecifier[specifier]
    namesBySpecifier[specifier] =
      current === null || importedNames === null || !importedNames.length
        ? null
        : [...new Set([...(current ?? []), ...importedNames])]
  }
  let sideEffects = false
  let topLevelAwait = false
  let knownExports = true
  let anonymousDefault = false
  const importBindings = new Map<string, string>()
  const namespaces = new Set<string>()
  const tests: TestCall[] = []
  const bindings: TestCallBindings = {
    importedName: (local) => importBindings.get(local),
    isNamespace: (local) => namespaces.has(local),
  }

  // after `vi.mock`, an import can wait for an async factory
  let waitForImports = false

  // `importedNames` is `null` for `export *`
  function defineImport(
    node: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
    source: string,
    importedNames: string[] | null,
    atStart = false,
  ): string {
    const index = addSpecifier(source)
    if (importedNames?.length) {
      requiredNames[source] = [...new Set([...(requiredNames[source] ?? []), ...importedNames])]
    }
    const importId = `${IMPORT_VARIABLE_PREFIX}${uid++}__`
    // the module loader links the names of `export *` itself
    const call =
      importedNames === null
        ? `${waitForImports ? 'await ' : ''}${EXPORT_ALL}(${index}${waitForImports ? ', true' : ''});\n`
        : `const ${importId} = ${waitForImports ? 'await ' : ''}${IMPORT}(${index}${waitForImports ? ', true' : ''});\n`
    // before the hoisted mocks, which can already be at the start of the file
    if (atStart) {
      s.remove(node.start, node.end)
      s.appendLeft(fileStartIndex, call)
      return importId
    }
    s.update(node.start, node.end, call)
    if (node.start === hoistIndex) {
      hoistIndex = node.end
    } else {
      s.move(node.start, node.end, hoistIndex)
    }
    return importId
  }

  // like the keys of a module namespace, the exports are defined in sorted order
  const exportGetters: [name: string, value: string][] = []
  function defineExport(
    name: string,
    local = name,
    origin?: [specifier: string, name: string | null],
  ): void {
    names.push(name)
    if (origin) {
      // the module loader links a re-export to the binding in the module that declares it
      from[name] = origin
    } else {
      // like in ES modules, a read before the declaration throws
      exportGetters.push([name, local])
      exportLocals.set(name, local === EXPORT_DEFAULT ? 'default' : local)
    }
  }

  const imports: Array<
    ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration
  > = []
  const exports: Array<
    ESTree.ExportDefaultDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration
  > = []
  const reExportImportIds = new Map<Node, string>()

  // the bindings that each top-level statement reads when the module runs (`eager`)
  // and in the code that runs later, like the body of a function (`deferred`)
  const statementUses: StatementUses[] = []
  for (const node of program.body) {
    collectDeclaredNames(node, declared)
  }
  const purity: PurityContext = {
    code,
    declared: new Set(declared),
    constants: getPrimitiveConstants(program.body),
    propertyReadSideEffects: options.propertyReadSideEffects ?? true,
    unknownGlobalSideEffects: options.unknownGlobalSideEffects ?? true,
  }
  for (const node of program.body) {
    const pure = isPureModuleStatement(node, purity)
    if (!pure) {
      sideEffects = true
    }
    if (node.type !== 'ImportDeclaration') {
      const declares = new Set<string>()
      collectDeclaredNames(node, declares)
      if (node.type === 'ExportDefaultDeclaration' && !declares.size) {
        declares.add('default')
      }
      statementUses.push({
        start: node.start,
        end: node.end,
        pure,
        declares: [...declares],
        eager: new Set(),
        deferred: new Set(),
      })
    }
    if (node.type === 'ImportDeclaration') {
      imports.push(node)
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier') {
          importBindings.set(spec.local.name, getName(spec.imported))
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          namespaces.add(spec.local.name)
        }
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      exports.push(node)
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      imports.push(node)
      exports.push(node)
    }
  }
  // like Node, a module without ES module syntax that reads a CommonJS variable is a CommonJS module
  const commonJsVariables = new Set(COMMONJS_VARIABLES.filter((name) => !declared.has(name)))
  let readsCommonJsVariables = false
  let usesImportMeta = false
  for (const name of MODULE_VARIABLES) {
    declared.add(name)
  }

  const staticMocks: StaticMockCall[] = []
  // `import()` arguments of `vi.mock`, they become strings
  const skipped = new WeakSet<Node>()
  // `vi.mock`, `vi.unmock` and `vi.hoisted` run before the imports, the imports stay static
  const mockCalls = MOCK_API_RE.test(code)
    ? createMockCallCollector<Node>(code, options.file || url, {
        staticPathMethodNames: STATIC_PATH_METHODS,
        onStaticMock: (call) => staticMocks.push(call),
        onImportArgument(argument, source) {
          s.overwrite(argument.start, argument.end, code.slice(source.start, source.end))
          skipped.add(argument)
        },
        codeFrameGenerator: (node) => generateCodeFrame(code, node.start),
        root: options.root,
        getMap: () =>
          inMap && 'version' in inMap && inMap.mappings
            ? new TraceMap(JSON.stringify(inMap))
            : undefined,
      })
    : undefined

  // the walk only records these edits: the offset of a missing semicolon, `import.meta` and `import()`.
  // They change the code after the imports and the exports, in the order of the walk
  const walkEdits: (number | ESTree.MetaProperty | ESTree.ImportExpression)[] = []
  const references = esmWalker<Node>(program, {
    isSkipped: mockCalls && ((node) => skipped.has(node)),
    onStatements(statements) {
      for (let i = 0; i < statements.length - 1; i++) {
        const statement = statements[i]
        if (
          code[statement.end - 1] !== ';' &&
          statement.type !== 'FunctionDeclaration' &&
          statement.type !== 'ClassDeclaration' &&
          statement.type !== 'BlockStatement' &&
          statement.type !== 'ImportDeclaration'
        ) {
          walkEdits.push(statement.end)
        }
      }
    },
    onImportMeta(node) {
      usesImportMeta = true
      walkEdits.push(node)
    },
    onDynamicImport(node) {
      walkEdits.push(node)
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        dynamicDeps.add(node.source.value)
      }
    },
    onTopLevelAwait() {
      topLevelAwait = true
    },
    onCallExpression(node, parents) {
      const call = getTestCall(node, code, bindings)
      if (call) {
        tests.push(call)
      }
      mockCalls?.onCallExpression(node, parents)
    },
  })
  const hoistedMocks = mockCalls?.getHoistedMocks(program) ?? []

  function processImport(
    node: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
    atStart = false,
  ): void {
    if (node.type === 'ExportNamedDeclaration') {
      if (node.source) {
        const importedNames = node.specifiers.map((spec) => getName(spec.local))
        recordNames(node.source.value, importedNames)
        reExportImportIds.set(node, defineImport(node, node.source.value, importedNames))
      }
      return
    }
    if (node.type === 'ExportAllDeclaration') {
      recordNames(node.source.value, null)
      reExportImportIds.set(node, defineImport(node, node.source.value, node.exported ? [] : null))
      return
    }
    const source =
      node.phase === 'defer' ? `${node.source.value}${DEFER_SUFFIX}` : node.source.value
    const importedNames: string[] = []
    for (const spec of node.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        importedNames.push(getName(spec.imported))
      } else if (spec.type === 'ImportDefaultSpecifier') {
        importedNames.push('default')
      }
    }
    recordNames(
      source,
      node.specifiers.some((spec) => spec.type === 'ImportNamespaceSpecifier')
        ? null
        : importedNames,
    )
    const importId = defineImport(node, source, importedNames, atStart)
    for (const spec of node.specifiers) {
      importOrigins.set(spec.local.name, [
        source,
        spec.type === 'ImportSpecifier'
          ? getName(spec.imported)
          : spec.type === 'ImportDefaultSpecifier'
            ? 'default'
            : null,
      ])
      if (spec.type === 'ImportSpecifier') {
        idToImportMap.set(
          spec.local.name,
          spec.imported.type === 'Identifier'
            ? `${importId}.${spec.imported.name}`
            : `${importId}[${JSON.stringify(spec.imported.value)}]`,
        )
      } else if (spec.type === 'ImportDefaultSpecifier') {
        idToImportMap.set(spec.local.name, `${importId}.default`)
      } else {
        namespaceImports.add(source)
        idToImportMap.set(spec.local.name, importId)
      }
    }
  }

  function recordUse(id: Identifier, parent: Node, parents: Parents<Node>): void {
    const statement = findStatement(statementUses, id.start)
    if (!statement) {
      return
    }
    let use: string
    if (idToImportMap.has(id.name)) {
      const origin = importOrigins.get(id.name)
      const index = origin && specifierIndexes.get(origin[0])
      if (!origin || index === undefined) {
        return
      }
      if (origin[0].endsWith(DEFER_SUFFIX)) {
        // the read runs the module
        sideEffects ||= isTopLevelEvaluation(parents)
        return
      }
      if (origin[1] !== null) {
        use = `${index}:${origin[1]}`
      } else if (
        parent.type === 'MemberExpression' &&
        parent.object === id &&
        !parent.computed &&
        parent.property.type === 'Identifier'
      ) {
        // a static member of a namespace reads one name
        use = `${index}:${parent.property.name}`
      } else {
        use = `${index}*`
      }
    } else if (declared.has(id.name) && !MODULE_VARIABLES.includes(id.name)) {
      use = id.name
    } else {
      return
    }
    ;(isTopLevelEvaluation(parents) ? statement.eager : statement.deferred).add(use)
  }

  const processed = new Set<Node>()
  if (hoistedMocks.length) {
    for (const node of imports) {
      if (node.type === 'ImportDeclaration' && isMockApiModule(node.source.value, options.root)) {
        processImport(node, true)
        processed.add(node)
      }
    }
    if (!processed.size && mockCalls?.usedUtils.size) {
      const utils = [...mockCalls.usedUtils]
      const importedLocals = new Set(
        imports.flatMap((node) =>
          node.type === 'ImportDeclaration' ? node.specifiers.map((spec) => spec.local.name) : [],
        ),
      )
      // "vi" or "vitest" is imported from a module other than "vitest"
      if (utils.some((name) => importedLocals.has(name))) {
        s.appendLeft(fileStartIndex, createMockApiCheck(utils))
      } else {
        const index = addSpecifier('vitest')
        const importId = `${IMPORT_VARIABLE_PREFIX}${uid++}__`
        recordNames('vitest', utils)
        s.appendLeft(fileStartIndex, `const ${importId} = ${IMPORT}(${index});\n`)
        for (const name of utils) {
          idToImportMap.set(name, `${importId}.${name}`)
        }
      }
    }
    for (const { node } of hoistedMocks) {
      const end = getNodeTail(code, node)
      if (hoistIndex === end || hoistIndex === node.start) {
        hoistIndex = end
      } else {
        s.move(node.start, end, hoistIndex)
      }
    }
    waitForImports = imports.some((node) => !processed.has(node))
    if (waitForImports) {
      topLevelAwait = true
    }
  }
  for (const node of imports) {
    if (!processed.has(node)) {
      processImport(node)
    }
  }

  for (const node of exports) {
    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        const declaration = node.declaration
        if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
          if (declaration.id) {
            defineExport(declaration.id.name)
          }
        } else if (declaration.type === 'VariableDeclaration') {
          for (const declarator of declaration.declarations) {
            for (const name of extractNames(declarator.id)) {
              defineExport(name)
            }
          }
        }
        s.remove(node.start, declaration.start)
      } else if (node.source) {
        const importId = reExportImportIds.get(node)
        for (const spec of node.specifiers) {
          defineExport(
            getName(spec.exported),
            spec.local.type === 'Identifier'
              ? `${importId}.${spec.local.name}`
              : `${importId}[${JSON.stringify(spec.local.value)}]`,
            [node.source.value, getName(spec.local)],
          )
        }
      } else {
        s.remove(node.start, node.end)
        for (const spec of node.specifiers) {
          const local = getName(spec.local)
          defineExport(
            getName(spec.exported),
            idToImportMap.get(local) || local,
            importOrigins.get(local),
          )
        }
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      const declaration = node.declaration
      if (
        (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') &&
        declaration.id
      ) {
        s.remove(node.start, declaration.start)
        defineExport('default', declaration.id.name)
      } else if (declaration.type === 'FunctionDeclaration') {
        // like in ES modules, the function is hoisted
        s.remove(node.start, declaration.start)
        const paramsStart = code.lastIndexOf(
          '(',
          declaration.params.length ? declaration.params[0].start : declaration.body!.start,
        )
        s.appendLeft(
          paramsStart,
          /\s/.test(code[paramsStart - 1]) ? EXPORT_DEFAULT : ` ${EXPORT_DEFAULT}`,
        )
        defineExport('default', EXPORT_DEFAULT)
        anonymousDefault = true
      } else {
        // only the keywords, the expression can start with a parenthesis
        const keywordsEnd = code.indexOf('default', node.start) + 7
        if (isAnonymousFunctionDefinition(declaration)) {
          // like in ES modules, the function or class gets the name "default"
          s.update(node.start, keywordsEnd, `const ${EXPORT_DEFAULT} = { default:`)
          const end = code[node.end - 1] === ';' ? node.end - 1 : node.end
          s.appendLeft(end, ' }.default')
        } else {
          s.update(node.start, keywordsEnd, `const ${EXPORT_DEFAULT} =`)
        }
        defineExport('default', EXPORT_DEFAULT)
      }
    } else {
      const importId = reExportImportIds.get(node)
      if (node.exported) {
        defineExport(getName(node.exported), `${importId}`, [node.source.value, null])
      } else {
        star.push(node.source.value)
      }
    }
  }
  exportGetters.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const exportDefinitions = exportGetters.length
    ? `${EXPORTS}(\n${exportGetters
        .map(([name, value]) => `  ${JSON.stringify(name)}, () => ${value},\n`)
        .join('')});\n`
    : ''
  if (exportDefinitions) {
    // the module loader can put `yield;` here to create the scope of the module before it runs
    s.appendLeft(fileStartIndex, `${exportDefinitions}${YIELD_SLOT}`)
  }

  for (const edit of walkEdits) {
    if (typeof edit === 'number') {
      s.appendLeft(edit, ';')
    } else if (edit.type === 'MetaProperty') {
      s.update(edit.start, edit.end, IMPORT_META)
    } else {
      s.update(edit.start, edit.start + 6, DYNAMIC_IMPORT)
    }
  }
  for (const { id, parents } of references) {
    const parent = parents.node
    recordUse(id, parent, parents)
    const binding = idToImportMap.get(id.name)
    if (!binding) {
      if (commonJsVariables.has(id.name)) {
        readsCommonJsVariables = true
      }
      if (!declared.has(id.name)) {
        if (id.name === 'module' || id.name === 'exports') {
          knownExports = false
        }
      }
      continue
    }
    if (parent.type === 'Property' && !parent.computed && parent.shorthand) {
      if (!isNodeInPattern(parent) || isInDestructuringAssignment(parent, parents)) {
        s.appendLeft(id.end, `: ${binding}`)
      }
    } else if (parent.type === 'ClassDeclaration' && id === parent.superClass) {
      if (!declaredConst.has(id.name)) {
        declaredConst.add(id.name)
        const topNode = getTopLevelStatement(parents)
        s.prependRight(topNode.start, `const ${id.name} = ${binding};\n`)
      }
    } else if (parent.type === 'CallExpression') {
      if (id === parent.callee && !parent.optional) {
        const argsStart = parent.arguments.length ? parent.arguments[0].start : parent.end
        s.update(id.start, argsStart, `(0,${binding})${code.slice(id.end, argsStart)}`)
      } else {
        s.update(id.start, id.end, binding)
        s.prependRight(id.start, `(0,`)
        s.appendLeft(id.end, `)`)
      }
    } else if (!(parent.type === 'ClassExpression' && id === parent.id)) {
      s.update(id.start, id.end, binding)
    }
  }
  if (tests.length) {
    addOriginalLocations(tests, code, inMap)
  }
  // in-source `vi.mock` and `vi.hoisted` run only when their file is the test file
  let mockUtils: string | undefined
  for (const { node, condition } of hoistedMocks) {
    if (!condition) {
      continue
    }
    // the in-source block declares `vi`, but the hoisted code is not in that block
    mockUtils ??= Array.from(mockCalls?.usedUtils ?? [], (name) => {
      const binding = idToImportMap.get(name)
      return binding ? `const ${name} = ${binding}; ` : ''
    }).join('')
    // `var` keeps the declared names visible outside of the `if` block
    if (node.type === 'VariableDeclaration') {
      s.update(node.start, node.start + node.kind.length, 'var')
    }
    s.prependRight(node.start, `if (${s.slice(condition.start, condition.end)}) { ${mockUtils}`)
    s.appendLeft(node.end, ' }')
  }

  const reexportOnly =
    !exportGetters.length &&
    !hoistedMocks.length &&
    program.body.every(
      (node) =>
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        (node.type === 'ExportNamedDeclaration' && !node.declaration),
    )

  let moduleExports: LoaderExports | null = null
  if (knownExports) {
    // like the keys of a module namespace
    moduleExports = {
      names: names.sort(),
      star: star.map((specifier) => specifierIndexes.get(specifier)!),
    }
    for (const name in from) {
      const [specifier, imported] = from[name]
      ;(moduleExports.from ??= {})[name] = [specifierIndexes.get(specifier)!, imported]
    }
    if (anonymousDefault) {
      moduleExports.anonymousDefault = true
    }
  }

  const transformed = s.toString()
  const exportsEnd = exportDefinitions
    ? transformed.indexOf(exportDefinitions, fileStartIndex) + exportDefinitions.length
    : undefined

  const uses = getModuleUses(statementUses, exportLocals)
  for (const [specifier, index] of specifierIndexes) {
    // the module loader needs every export, but the import does not run the module
    if (specifier.endsWith(DEFER_SUFFIX)) {
      uses.always.push(`${index}*`)
    }
  }

  const analysis: ModuleAnalysis = {
    imports: Array.from(specifierIndexes.keys(), (specifier) => {
      const analysis: ImportAnalysis = { specifier: removeDeferSuffix(specifier) }
      if (specifier.endsWith(DEFER_SUFFIX)) {
        analysis.defer = true
      } else if (namespaceImports.has(specifier)) {
        analysis.namespaceImport = true
      }
      if (requiredNames[specifier]) {
        analysis.names = requiredNames[specifier]
      }
      if (namesBySpecifier[specifier] === null) {
        analysis.namespace = true
      }
      return analysis
    }),
    exports: moduleExports,
    uses,
    sideEffects,
  }
  if (topLevelAwait) {
    analysis.topLevelAwait = true
  }
  if (hoistedMocks.length) {
    analysis.hoistedMocks = true
  }
  if (
    readsCommonJsVariables &&
    !imports.length &&
    !exports.length &&
    !usesImportMeta &&
    !topLevelAwait
  ) {
    analysis.commonjs = true
  }
  if (reexportOnly) {
    analysis.reexportOnly = true
  }
  if (exportsEnd !== undefined) {
    analysis.exportsEnd = exportsEnd
  }

  return {
    code: transformed,
    map: createTransformMap(s, code, url, inMap),
    deps: [...deps],
    dynamicDeps: [...dynamicDeps],
    tests,
    staticMocks,
    analysis,
  }
}

// like IsAnonymousFunctionDefinition of ECMA-262
function isAnonymousFunctionDefinition(node: Node): boolean {
  return (
    node.type === 'ArrowFunctionExpression' ||
    ((node.type === 'FunctionExpression' ||
      node.type === 'ClassExpression' ||
      node.type === 'ClassDeclaration') &&
      !node.id)
  )
}

function removeDeferSuffix(specifier: string): string {
  return specifier.endsWith(DEFER_SUFFIX) ? specifier.slice(0, -DEFER_SUFFIX.length) : specifier
}

function getName(node: ESTree.ModuleExportName): string {
  return node.type === 'Literal' ? node.value : node.name
}

function extractNames(pattern: Node, names: string[] = []): string[] {
  switch (pattern.type) {
    case 'Identifier':
      names.push(pattern.name)
      break
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        extractNames(property.type === 'RestElement' ? property.argument : property.value, names)
      }
      break
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element) {
          extractNames(element, names)
        }
      }
      break
    case 'RestElement':
      extractNames(pattern.argument, names)
      break
    case 'AssignmentPattern':
      extractNames(pattern.left, names)
      break
  }
  return names
}

function collectDeclaredNames(node: TopLevelStatement, declared: Set<string>): void {
  const declaration =
    node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration'
      ? node.declaration
      : node
  if (!declaration) {
    return
  }
  if (declaration.type === 'ImportDeclaration') {
    for (const spec of declaration.specifiers) {
      declared.add(spec.local.name)
    }
  } else if (
    (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') &&
    declaration.id
  ) {
    declared.add(declaration.id.name)
  } else if (declaration.type === 'VariableDeclaration') {
    for (const declarator of declaration.declarations) {
      extractNames(declarator.id).forEach((name) => declared.add(name))
    }
  }
}

// instance fields and functions do not run when the module runs
function isTopLevelEvaluation(parents: Parents<Node>): boolean {
  return !findParent(
    parents,
    (node) => isFunctionNode(node) || (node.type === 'PropertyDefinition' && !node.static),
  )
}

declare module 'vite' {
  export interface TransformResult {
    __vitestModuleAnalysis?: ModuleAnalysis
    __vitestTestCalls?: TestCall[]
  }
}
