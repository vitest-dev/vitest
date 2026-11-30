import type { StaticMockCall } from '@vitest/mocker/node'
import type { ESTree, TransformResult } from 'vite'
import type { LinkedDeclaration, LinkedModuleExports } from '../../types/linker'
import type { TestCall, TestCallBindings } from '../testCalls'
import remapping from '@jridgewell/remapping'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import MagicString from 'magic-string'
import { basename, normalize, relative } from 'pathe'
import { parseSync } from 'vite'
import { distDir } from '../../paths'
import {
  DYNAMIC_IMPORT,
  EXPORT_ALL,
  EXPORT_DEFAULT,
  EXPORTS,
  IMPORT,
  IMPORT_META,
  IMPORT_VARIABLE_PREFIX,
} from '../../runtime/moduleRunner/moduleLoader/names'
import { getTestCall } from '../testCalls'

export interface LinkAnalysis {
  topLevelAwait: boolean
  imports: string[]
  // the names that the module reads from each import, null if it can read any name
  importedNames: Record<string, string[] | null>
  // the import and export-from declarations in source order, `__module_runner_import__(index)` names one
  declarations: LinkedDeclaration[]
  exports: LinkedModuleExports | null
  sideEffects: boolean
  // a lazy module runs later, so it must not read global variables that tests
  // can replace, like `Date` or `process`, while the module runs
  readsGlobals: boolean
  // `vi.mock` or `vi.hoisted` run first, then the module waits for each of its imports
  hoisted: boolean
  // the offset of the spaces after the export definitions, see `YIELD_SLOT`
  exportsEnd?: number
  // the module has no ES module syntax and reads a CommonJS variable
  commonjs?: boolean
  // the module has only import and export-from declarations, the module loader does not compile it
  reexportOnly?: boolean
}

interface LinkTransformResult {
  code: string
  map: TransformResult['map']
  deps: string[]
  dynamicDeps: string[]
  analysis: LinkAnalysis
  // the calls that look like tests, `preParse` reads them instead of parsing the code again
  tests: TestCall[]
  staticMocks: StaticMockCall[]
}

type Node = ESTree.Node
type TopLevelStatement = ESTree.Program['body'][number]

const HASHBANG_RE = /^#![^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/
// as long as `yield;`
const YIELD_SLOT = '      '
const PURE_ANNOTATION_RE = /\/\*\s*[#@]__PURE__\s*\*\/\s*$/
const PURE_CALLS = new Set(['Symbol', 'Symbol.for', 'Object.freeze', 'Object.create'])
const PURE_CONSTRUCTORS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Error', 'RegExp'])

// the same value in every module
const MODULE_VARIABLES = ['__filename', '__dirname']
const COMMONJS_VARIABLES = ['module', 'exports', 'require', ...MODULE_VARIABLES]

// copied from `hoistMocks` in `@vitest/mocker`
const MOCK_API_RE =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|unmock|hoisted|doMock|doUnmock|importActual|requireActual)\s*\(/
const MOCK_UTILS = ['vi', 'vitest']
const HOISTED_MOCK_METHODS = ['mock', 'unmock']
const IMPORT_MOCK_METHODS = ['mock', 'unmock', 'doMock', 'doUnmock']
const ORIGINAL_LOADING_METHODS = ['doUnmock', 'importActual', 'requireActual']
const HOISTED_MODULES = ['vitest', 'vite-plus/test']
const normalizedDistDir = normalize(distDir)

// import analysis already replaced "vitest" with the file in its dist folder
function isMockApiModule(source: string): boolean {
  return (
    HOISTED_MODULES.includes(source) ||
    source.includes(normalizedDistDir) ||
    source.includes(distDir)
  )
}

const MOCK_API_NOT_FOUND_ERROR = `There are some problems in resolving the mocks API.
You may encounter this issue when importing the mocks API from another module other than 'vitest'.
To fix this issue you can either:
- import the mocks API directly from 'vitest'
- enable the 'globals' option`

function MOCK_API_NOT_FOUND_CHECK(names: string[]): string {
  return (
    `\nif (${names.map((name) => `typeof globalThis["${name}"] === "undefined"`).join(' && ')}) ` +
    `{ throw new Error(${JSON.stringify(MOCK_API_NOT_FOUND_ERROR)}) }\n`
  )
}

const INTRINSICS = new Set([
  'undefined',
  'NaN',
  'Infinity',
  'Object',
  'Function',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'JSON',
  'Reflect',
  'Proxy',
  'Promise',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'RegExp',
  'ArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
])

/**
 * Transforms an ES module into the format of the module runner, like Vite's
 * `ssrTransform`, and analyzes it for the module loader with the same parse.
 */
export function linkTransform(
  code: string,
  inMap: TransformResult['map'],
  url: string,
  options: { file?: string | null; root?: string } = {},
): LinkTransformResult {
  const parsed = parseSync(url, code, { lang: 'js', sourceType: 'module', preserveParens: false })
  const errors = parsed.errors.filter((error) => error.severity === 'Error')
  if (errors.length) {
    throw createParseError(code, url, errors)
  }
  const program = parsed.program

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
  const namesBySpecifier: Record<string, string[] | null> = Object.create(null)
  const declarations: LinkedDeclaration[] = []
  const declarationIndexes = new Map<Node, number>()
  const specifierIndexes = new Map<string, number>()
  const addSpecifier = (specifier: string): number => {
    let index = specifierIndexes.get(specifier)
    if (index === undefined) {
      index = specifierIndexes.size
      specifierIndexes.set(specifier, index)
      deps.add(specifier)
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
  let readsGlobals = false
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
    const index = declarationIndexes.get(node)!
    declarations[index] = [addSpecifier(source), importedNames]
    const importId = `${IMPORT_VARIABLE_PREFIX}${index}__`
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
    }
  }

  const imports: Array<
    ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration
  > = []
  const exports: Array<
    ESTree.ExportDefaultDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration
  > = []
  const reExportImportIds = new Map<Node, string>()

  for (const node of program.body) {
    collectDeclaredNames(node, declared)
    if (!sideEffects && !isPureModuleStatement(node, code)) {
      sideEffects = true
    }
    if (node.type === 'ImportDeclaration') {
      imports.push(node)
    } else if (node.type === 'ExportDefaultDeclaration') {
      exports.push(node)
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      imports.push(node)
      exports.push(node)
    }
  }
  for (const node of imports) {
    if (node.type !== 'ExportNamedDeclaration' || node.source) {
      declarationIndexes.set(node, declarationIndexes.size)
    }
  }
  // like Node, a module without ES module syntax that reads a CommonJS variable is a CommonJS module
  const commonJsVariables = new Set(COMMONJS_VARIABLES.filter((name) => !declared.has(name)))
  let readsCommonJsVariables = false
  let usesImportMeta = false
  for (const name of MODULE_VARIABLES) {
    declared.add(name)
  }

  // `vi.mock`, `vi.unmock` and `vi.hoisted` run before the imports, the imports stay static
  const mockCalls = MOCK_API_RE.test(code)
    ? collectMockCalls(program, code, s, inMap, options.file || url, options.root)
    : undefined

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
    const importedNames: string[] = []
    for (const spec of node.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        importedNames.push(getName(spec.imported))
      } else if (spec.type === 'ImportDefaultSpecifier') {
        importedNames.push('default')
      }
    }
    recordNames(
      node.source.value,
      node.specifiers.some((spec) => spec.type === 'ImportNamespaceSpecifier')
        ? null
        : importedNames,
    )
    const importId = defineImport(node, node.source.value, importedNames, atStart)
    for (const spec of node.specifiers) {
      importOrigins.set(spec.local.name, [
        node.source.value,
        spec.type === 'ImportSpecifier'
          ? getName(spec.imported)
          : spec.type === 'ImportDefaultSpecifier'
            ? 'default'
            : null,
      ])
      if (spec.type === 'ImportSpecifier') {
        importBindings.set(spec.local.name, getName(spec.imported))
      } else if (spec.type === 'ImportNamespaceSpecifier') {
        namespaces.add(spec.local.name)
      }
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
        idToImportMap.set(spec.local.name, importId)
      }
    }
  }

  const processed = new Set<Node>()
  if (mockCalls?.hoisted.length) {
    for (const node of imports) {
      if (node.type === 'ImportDeclaration' && isMockApiModule(node.source.value)) {
        processImport(node, true)
        processed.add(node)
      }
    }
    if (!processed.size && mockCalls.usedUtils.size) {
      const utils = [...mockCalls.usedUtils]
      const importedLocals = new Set(
        imports.flatMap((node) =>
          node.type === 'ImportDeclaration' ? node.specifiers.map((spec) => spec.local.name) : [],
        ),
      )
      // "vi" or "vitest" is imported from a module other than "vitest"
      if (utils.some((name) => importedLocals.has(name))) {
        s.appendLeft(fileStartIndex, MOCK_API_NOT_FOUND_CHECK(utils))
      } else {
        const index = declarationIndexes.size
        declarations[index] = [addSpecifier('vitest'), utils]
        const importId = `${IMPORT_VARIABLE_PREFIX}${index}__`
        recordNames('vitest', utils)
        s.appendLeft(fileStartIndex, `const ${importId} = ${IMPORT}(${index});\n`)
        for (const name of utils) {
          importBindings.set(name, name)
          idToImportMap.set(name, `${importId}.${name}`)
        }
      }
    }
    for (const { node } of mockCalls.hoisted) {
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

  walkModule(program, {
    isSkipped: (node) => !!mockCalls?.skipped.has(node),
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
          s.appendLeft(statement.end, ';')
        }
      }
    },
    onIdentifier(id, parent, parents) {
      const binding = idToImportMap.get(id.name)
      if (!binding) {
        if (commonJsVariables.has(id.name)) {
          readsCommonJsVariables = true
        }
        if (!declared.has(id.name)) {
          if (id.name === 'module' || id.name === 'exports') {
            knownExports = false
          }
          if (!readsGlobals && !INTRINSICS.has(id.name) && isTopLevelEvaluation(parents)) {
            readsGlobals = true
          }
        }
        return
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
    },
    onImportMeta(node) {
      usesImportMeta = true
      s.update(node.start, node.end, IMPORT_META)
    },
    onDynamicImport(node) {
      s.update(node.start, node.start + 6, DYNAMIC_IMPORT)
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        dynamicDeps.add(node.source.value)
      }
    },
    onTopLevelAwait() {
      topLevelAwait = true
    },
    onCallExpression(node) {
      const call = getTestCall(node, code, bindings)
      if (call) {
        tests.push(call)
      }
    },
  })
  if (tests.length) {
    addOriginalLocations(tests, code, inMap)
  }
  // in-source `vi.mock` and `vi.hoisted` run only when their file is the test file
  for (const { node, condition } of mockCalls?.hoisted ?? []) {
    if (!condition) {
      continue
    }
    // `var` keeps the declared names visible outside of the `if` block
    if (node.type === 'VariableDeclaration') {
      s.update(node.start, node.start + node.kind.length, 'var')
    }
    s.prependRight(node.start, `if (${s.slice(condition.start, condition.end)}) { `)
    s.appendLeft(node.end, ' }')
  }

  const reexportOnly =
    !exportGetters.length &&
    !mockCalls?.hoisted.length &&
    program.body.every(
      (node) =>
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        (node.type === 'ExportNamedDeclaration' && !node.declaration),
    )

  let linkedExports: LinkedModuleExports | null = null
  if (knownExports) {
    linkedExports = { names, star }
    if (Object.keys(from).length) {
      linkedExports.from = { ...from }
    }
    if (anonymousDefault) {
      linkedExports.anonymousDefault = true
    }
  }

  const transformed = s.toString()
  const exportsEnd = exportDefinitions
    ? transformed.indexOf(exportDefinitions, fileStartIndex) + exportDefinitions.length
    : undefined

  let map: TransformResult['map']
  if (inMap?.mappings === '') {
    map = inMap
  } else {
    const nextMap = s.generateMap({ hires: 'boundary' })
    nextMap.sources = [basename(url)]
    nextMap.sourcesContent = [code]
    if (inMap && 'sources' in inMap && inMap.sources.length && inMap.mappings) {
      const combined = remapping([nextMap.toString(), JSON.stringify(inMap)], () => null)
      map = createSourceMap(
        url,
        typeof combined.mappings === 'string' ? combined.mappings : '',
        combined.names,
        combined.sources,
        combined.sourcesContent,
      )
    } else {
      map = createSourceMap(
        url,
        nextMap.mappings,
        nextMap.names,
        nextMap.sources,
        nextMap.sourcesContent,
      )
    }
  }

  return {
    code: transformed,
    map,
    deps: [...deps],
    dynamicDeps: [...dynamicDeps],
    tests,
    staticMocks: mockCalls?.staticMocks ?? [],
    analysis: {
      topLevelAwait,
      imports: [...deps],
      importedNames: namesBySpecifier,
      declarations,
      exports: linkedExports,
      sideEffects,
      readsGlobals,
      hoisted: !!mockCalls?.hoisted.length,
      ...(exportsEnd !== undefined ? { exportsEnd } : {}),
      ...(reexportOnly ? { reexportOnly } : {}),
      ...(readsCommonJsVariables &&
      !imports.length &&
      !exports.length &&
      !usesImportMeta &&
      !topLevelAwait
        ? { commonjs: true }
        : {}),
    },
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

function addOriginalLocations(
  tests: TestCall[],
  code: string,
  inMap: TransformResult['map'],
): void {
  // without a source map from the plugins, the code is the original code
  if (inMap && !('version' in inMap)) {
    return
  }
  const map = inMap ? new TraceMap(JSON.stringify(inMap)) : undefined
  const lineStarts = [0]
  for (let index = code.indexOf('\n'); index !== -1; index = code.indexOf('\n', index + 1)) {
    lineStarts.push(index + 1)
  }
  for (const test of tests) {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (lineStarts[middle] <= test.start) {
        low = middle
      } else {
        high = middle - 1
      }
    }
    const line = low + 1
    const column = test.start - lineStarts[low]
    if (!map) {
      test.location = { line, column: column + 1 }
      continue
    }
    const original = originalPositionFor(map, { line, column })
    if (original.line != null && original.column != null) {
      test.location = { line: original.line, column: original.column + 1 }
    }
  }
}

type SourceMap = Exclude<TransformResult['map'], null | { mappings: '' }>

function createSourceMap(
  url: string,
  mappings: string,
  names: string[],
  sources: (string | null)[],
  sourcesContent: (string | null)[] | null | undefined,
): SourceMap {
  return {
    version: 3,
    file: basename(url),
    mappings,
    names,
    sources: sources.map((source) => source ?? ''),
    sourcesContent: (sourcesContent ?? []).map((content) => content ?? ''),
    toString() {
      return JSON.stringify(this)
    },
    toUrl() {
      return `data:application/json;charset=utf-8;base64,${Buffer.from(this.toString()).toString('base64')}`
    },
  }
}

function createParseError(
  code: string,
  url: string,
  errors: { message: string; labels: { start: number }[] }[],
): SyntaxError {
  const start = errors[0].labels[0]?.start
  const position = start == null ? undefined : getPosition(code, start)
  const error = new SyntaxError(errors.map((error) => error.message).join('\n'))
  // the fields of Rollup errors, Vitest prints the file, `loc` and the code frame
  Object.assign(error, {
    code: 'PARSE_ERROR',
    id: url,
    loc: position && { file: url, ...position },
    frame: start == null ? undefined : generateCodeFrame(code, start),
  })
  return error
}

const MAX_FRAME_LINE_LENGTH = 120

// the code frame of Vite for one position
function generateCodeFrame(code: string, offset: number): string {
  const lines = code.split(/\r?\n/)
  const position = getPosition(code, offset)
  const errorIndex = position.line - 1
  const width = Math.max(3, String(position.line).length + 1)
  const frame: string[] = []
  for (
    let index = Math.max(0, errorIndex - 2);
    index <= Math.min(lines.length - 1, errorIndex + 2);
    index++
  ) {
    let line = lines[index]
    let pad = position.column
    if (line.length > MAX_FRAME_LINE_LENGTH) {
      const start =
        index === errorIndex ? Math.max(0, pad - Math.floor(MAX_FRAME_LINE_LENGTH / 2)) : 0
      pad = pad - start + (start > 0 ? 3 : 0)
      const prefix = start > 0 ? '...' : ''
      const suffix = line.length - start > MAX_FRAME_LINE_LENGTH ? '...' : ''
      line =
        prefix +
        line.slice(start, start + MAX_FRAME_LINE_LENGTH - prefix.length - suffix.length) +
        suffix
    }
    frame.push(`${index + 1}${' '.repeat(width - String(index + 1).length)}|  ${line}`)
    if (index === errorIndex) {
      frame.push(`${' '.repeat(width)}|  ${' '.repeat(pad)}^`)
    }
  }
  return frame.join('\n')
}

function getPosition(code: string, offset: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (
    let index = code.indexOf('\n');
    index !== -1 && index < offset;
    index = code.indexOf('\n', index + 1)
  ) {
    line++
    lineStart = index + 1
  }
  return { line, column: offset - lineStart }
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
function isTopLevelEvaluation(parents: Parents): boolean {
  return !findParent(
    parents,
    (node) => isFunction(node) || (node.type === 'PropertyDefinition' && !node.static),
  )
}

// the parents of a node, the nearest first, a node keeps its chain without a copy
interface Parents {
  node: Node
  next: Parents | undefined
}

function findParent(
  parents: Parents | undefined,
  predicate: (node: Node) => boolean,
): Node | undefined {
  for (let current = parents; current; current = current.next) {
    if (predicate(current.node)) {
      return current.node
    }
  }
}

// the statement of the program that contains the node
function getTopLevelStatement(parents: Parents): Node {
  let current = parents
  while (current.next?.next) {
    current = current.next
  }
  return current.node
}

interface WalkVisitors {
  isSkipped: (node: Node) => boolean
  onStatements: (statements: Node[]) => void
  onIdentifier: (id: ESTree.IdentifierReference, parent: Node, parents: Parents) => void
  onImportMeta: (node: ESTree.MetaProperty) => void
  onDynamicImport: (node: ESTree.ImportExpression) => void
  onTopLevelAwait: () => void
  onCallExpression: (node: ESTree.CallExpression) => void
}

const isNodeInPatternSet = new WeakSet<Node>()

function isNodeInPattern(node: Node): boolean {
  return isNodeInPatternSet.has(node)
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  )
}

function isFunction(node: Node): node is ESTree.Function | ESTree.ArrowFunctionExpression {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

function isBlock(node: Node): boolean {
  return (
    node.type === 'BlockStatement' ||
    node.type === 'SwitchStatement' ||
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement'
  )
}

function isSkippedParent(node: Node, parent: Node): boolean {
  return (
    (parent.type === 'IfStatement' && node === parent.alternate) ||
    (parent.type === 'SwitchStatement' && node === parent.discriminant)
  )
}

function isInDestructuringAssignment(parent: Node, parents: Parents | undefined): boolean {
  if (parent.type === 'Property' || parent.type === 'ArrayPattern') {
    return !!findParent(parents, (node) => node.type === 'AssignmentExpression')
  }
  return false
}

function traverse(
  node: Node,
  parent: Node | null,
  enter: (node: Node, parent: Node | null) => boolean | void,
  leave: (node: Node, parent: Node | null) => void,
): void {
  if (enter(node, parent) === false) {
    return
  }
  for (const key in node) {
    if (key === 'parent') {
      continue
    }
    const value: unknown = Reflect.get(node, key)
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          traverse(item, node, enter, leave)
        }
      }
    } else if (isNode(value)) {
      traverse(value, node, enter, leave)
    }
  }
  leave(node, parent)
}

// the scope analysis of Vite's `ssrTransform`, it reports identifiers
// that are not declared in a function or a block
function walkModule(root: ESTree.Program, visitors: WalkVisitors): void {
  let parents: Parents | undefined
  const varKinds: string[] = []
  const scopeMap = new WeakMap<Node, Set<string>>()
  const identifiers: [ESTree.IdentifierReference, Parents][] = []

  const setScope = (node: Node, name: string) => {
    let scopeIds = scopeMap.get(node)
    if (!scopeIds) {
      scopeIds = new Set()
      scopeMap.set(node, scopeIds)
    }
    scopeIds.add(name)
  }

  const isInScope = (name: string, parents: Parents | undefined) =>
    !!findParent(parents, (node) => !!scopeMap.get(node)?.has(name))

  const findParentScope = (isVar = false) => findParent(parents, isVar ? isFunction : isBlock)

  function handlePattern(pattern: Node, parentScope: Node): void {
    if (pattern.type === 'Identifier') {
      setScope(parentScope, pattern.name)
    } else if (pattern.type === 'RestElement') {
      handlePattern(pattern.argument, parentScope)
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        handlePattern(
          property.type === 'RestElement' ? property.argument : property.value,
          parentScope,
        )
      }
    } else if (pattern.type === 'ArrayPattern') {
      for (const element of pattern.elements) {
        if (element) {
          handlePattern(element, parentScope)
        }
      }
    } else if (pattern.type === 'AssignmentPattern') {
      handlePattern(pattern.left, parentScope)
    }
  }

  traverse(
    root,
    null,
    (node, parent) => {
      if (node.type === 'ImportDeclaration' || visitors.isSkipped(node)) {
        return false
      }
      if (
        node.type === 'Program' ||
        node.type === 'BlockStatement' ||
        node.type === 'StaticBlock'
      ) {
        visitors.onStatements(node.body)
      } else if (node.type === 'SwitchCase') {
        visitors.onStatements(node.consequent)
      }
      if (parent && !isSkippedParent(node, parent)) {
        parents = { node: parent, next: parents }
      }
      if (node.type === 'VariableDeclaration') {
        varKinds.push(node.kind)
        if (node.kind === 'await using' && !findParent(parents, isFunction)) {
          visitors.onTopLevelAwait()
        }
      }
      if (node.type === 'CallExpression') {
        visitors.onCallExpression(node)
      }
      if (node.type === 'MetaProperty' && node.meta.name === 'import') {
        visitors.onImportMeta(node)
      } else if (node.type === 'ImportExpression') {
        visitors.onDynamicImport(node)
      } else if (
        (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) &&
        !findParent(parents, isFunction)
      ) {
        visitors.onTopLevelAwait()
      }

      if (node.type === 'Identifier') {
        if (
          parent &&
          parents &&
          !isInScope(node.name, parents) &&
          isRefIdentifier(node, parent, parents)
        ) {
          identifiers.push([node, parents])
        }
      } else if (isFunction(node)) {
        if (node.type === 'FunctionDeclaration' && node.id) {
          const parentScope = findParentScope()
          if (parentScope) {
            setScope(parentScope, node.id.name)
          }
        }
        if (node.type === 'FunctionExpression' && node.id) {
          setScope(node, node.id.name)
        }
        for (const param of node.params) {
          handlePattern(param, node)
        }
      } else if (node.type === 'ClassDeclaration' && node.id) {
        const parentScope = findParentScope()
        if (parentScope) {
          setScope(parentScope, node.id.name)
        }
      } else if (node.type === 'ClassExpression' && node.id) {
        setScope(node, node.id.name)
      } else if (node.type === 'Property' && parent?.type === 'ObjectPattern') {
        isNodeInPatternSet.add(node)
      } else if (node.type === 'VariableDeclarator') {
        const parentFunction = findParentScope(varKinds[varKinds.length - 1] === 'var')
        if (parentFunction) {
          handlePattern(node.id, parentFunction)
        }
      } else if (node.type === 'CatchClause' && node.param) {
        handlePattern(node.param, node)
      }
    },
    (node, parent) => {
      if (parent && !isSkippedParent(node, parent)) {
        parents = parents?.next
      }
      if (node.type === 'VariableDeclaration') {
        varKinds.pop()
      }
    },
  )

  for (const [node, nodeParents] of identifiers) {
    if (!isInScope(node.name, nodeParents)) {
      visitors.onIdentifier(node, nodeParents.node, nodeParents)
    }
  }
}

function isRefIdentifier(
  id: Node,
  parent: Node,
  parents: Parents,
): id is ESTree.IdentifierReference {
  if (
    parent.type === 'CatchClause' ||
    ((parent.type === 'VariableDeclarator' || parent.type === 'ClassDeclaration') &&
      parent.id === id)
  ) {
    return false
  }
  if (isFunction(parent)) {
    if (('id' in parent && parent.id === id) || parent.params.some((param) => param === id)) {
      return false
    }
  }
  if (parent.type === 'MethodDefinition' && !parent.computed) {
    return false
  }
  if (parent.type === 'PropertyDefinition' && !parent.computed) {
    return parent.value === id
  }
  if (parent.type === 'Property' && !parent.computed && parent.key === id) {
    return false
  }
  if (isNodeInPattern(parent) && parent.type === 'Property' && parent.value === id) {
    return false
  }
  if (parent.type === 'ArrayPattern' && !isInDestructuringAssignment(parent, parents)) {
    return false
  }
  if (parent.type === 'MemberExpression' && parent.property === id && !parent.computed) {
    return false
  }
  if (
    (parent.type === 'LabeledStatement' ||
      parent.type === 'BreakStatement' ||
      parent.type === 'ContinueStatement') &&
    parent.label === id
  ) {
    return false
  }
  if (
    parent.type === 'MetaProperty' ||
    parent.type === 'ExportSpecifier' ||
    parent.type === 'ExportAllDeclaration'
  ) {
    return false
  }
  return id.type === 'Identifier' && id.name !== 'arguments'
}

function isPureModuleStatement(node: TopLevelStatement, code: string): boolean {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
      return true
    case 'ExportNamedDeclaration':
      return !node.declaration || isPure(node.declaration, code)
    case 'ExportDefaultDeclaration':
      return node.declaration.type === 'FunctionDeclaration' || isPure(node.declaration, code)
    default:
      return isPure(node, code)
  }
}

function isPureKey(key: Node, code: string): boolean {
  return key.type === 'PrivateIdentifier' || isPure(key, code)
}

function isPureClass(node: ESTree.Class, code: string): boolean {
  if (node.decorators.length || (node.superClass && !isPure(node.superClass, code))) {
    return false
  }
  return node.body.body.every((element) => {
    if (element.type === 'StaticBlock') {
      return false
    }
    if (element.type === 'TSIndexSignature') {
      return true
    }
    if (element.decorators.length || (element.computed && !isPureKey(element.key, code))) {
      return false
    }
    if (
      (element.type === 'PropertyDefinition' || element.type === 'AccessorProperty') &&
      element.static
    ) {
      return isPure(element.value, code)
    }
    return true
  })
}

// statements and expressions without side effects when the module runs
function isPure(node: Node | null | undefined, code: string): boolean {
  if (!node) {
    return true
  }
  switch (node.type) {
    case 'EmptyStatement':
    case 'FunctionDeclaration':
    case 'Identifier':
    case 'Literal':
    case 'PrivateIdentifier':
    case 'ThisExpression':
    case 'Super':
    case 'MetaProperty':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true
    case 'ExpressionStatement':
      return node.directive != null
    case 'VariableDeclaration':
      return (
        node.kind !== 'using' &&
        node.kind !== 'await using' &&
        node.declarations.every(
          (declarator) => declarator.id.type === 'Identifier' && isPure(declarator.init, code),
        )
      )
    case 'ClassDeclaration':
    case 'ClassExpression':
      return isPureClass(node, code)
    case 'TemplateLiteral':
      return node.expressions.every((expression) => isPure(expression, code))
    case 'ArrayExpression':
      return node.elements.every(
        (element) => element == null || (element.type !== 'SpreadElement' && isPure(element, code)),
      )
    case 'ObjectExpression':
      return node.properties.every(
        (property) =>
          property.type === 'Property' &&
          (!property.computed || isPureKey(property.key, code)) &&
          isPure(property.value, code),
      )
    case 'UnaryExpression':
      return node.operator !== 'delete' && isPure(node.argument, code)
    case 'BinaryExpression':
    case 'LogicalExpression':
      return isPure(node.left, code) && isPure(node.right, code)
    case 'ConditionalExpression':
      return (
        isPure(node.test, code) && isPure(node.consequent, code) && isPure(node.alternate, code)
      )
    case 'SequenceExpression':
      return node.expressions.every((expression) => isPure(expression, code))
    case 'MemberExpression':
      return isPure(node.object, code) && (!node.computed || isPure(node.property, code))
    case 'ChainExpression':
      return isPure(node.expression, code)
    case 'CallExpression':
    case 'NewExpression': {
      const pureCallee =
        PURE_ANNOTATION_RE.test(code.slice(Math.max(0, node.start - 64), node.start)) ||
        (node.type === 'CallExpression'
          ? PURE_CALLS.has(getCalleeName(node.callee))
          : PURE_CONSTRUCTORS.has(getCalleeName(node.callee)))
      return (
        pureCallee &&
        node.arguments.every(
          (argument) => argument.type !== 'SpreadElement' && isPure(argument, code),
        )
      )
    }
    default:
      return false
  }
}

function getCalleeName(callee: Node): string {
  if (callee.type === 'Identifier') {
    return callee.name
  }
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    callee.property.type === 'Identifier'
  ) {
    return `${callee.object.name}.${callee.property.name}`
  }
  return ''
}

declare module 'vite' {
  export interface TransformResult {
    __vitestLinkAnalysis?: LinkAnalysis
    __vitestTestCalls?: TestCall[]
  }
}

interface HoistedMockNode {
  node: ESTree.CallExpression | ESTree.AwaitExpression | ESTree.VariableDeclaration
  // the test of the `if (import.meta.vitest)` block around it
  condition?: ESTree.Expression
}

interface MockCalls {
  hoisted: HoistedMockNode[]
  staticMocks: StaticMockCall[]
  // `import()` arguments of `vi.mock`, they become strings
  skipped: WeakSet<Node>
  usedUtils: Set<string>
}

function collectMockCalls(
  program: ESTree.Program,
  code: string,
  s: MagicString,
  inMap: TransformResult['map'],
  file: string,
  root = process.cwd(),
): MockCalls {
  const stack: Node[] = []
  const hoisted = new Map<Node, HoistedMockNode>()
  const inSourceBlocks = new Set<ESTree.BlockStatement>()
  const staticMocks: StaticMockCall[] = []
  const skipped = new WeakSet<Node>()
  const usedUtils = new Set<string>()
  let hasMockApiCall = false

  const createSyntaxError = (node: Node, message: string) => {
    const error = new SyntaxError(message)
    Error.captureStackTrace(error, createSyntaxError)
    return {
      name: 'SyntaxError',
      message: error.message,
      stack: error.stack,
      frame: generateCodeFrame(code, node.start),
    }
  }

  const isImportMetaVitestCheck = (node: Node): node is ESTree.IfStatement =>
    node.type === 'IfStatement' &&
    code.slice(node.test.start, node.test.end) === 'import.meta.vitest'

  const addHoisted = (node: HoistedMockNode['node'], ancestors: Node[]) => {
    const guard = ancestors.find(isImportMetaVitestCheck)
    hoisted.set(node, { node, condition: guard?.test })
    if (guard?.consequent.type === 'BlockStatement') {
      inSourceBlocks.add(guard.consequent)
    }
  }

  const assertNotDefaultExport = (node: Node, ancestors: Node[], message: string) => {
    const defaultExport = ancestors.findLast(
      (ancestor): ancestor is ESTree.ExportDefaultDeclaration =>
        ancestor.type === 'ExportDefaultDeclaration',
    )
    const declaration = defaultExport?.declaration
    if (
      declaration === node ||
      (declaration?.type === 'AwaitExpression' && declaration.argument === node)
    ) {
      throw createSyntaxError(defaultExport!, message)
    }
  }

  // `const variable = vi.hoisted(() => {})`
  const getVariableDeclaration = (node: Node, ancestors: Node[]) => {
    let index = ancestors.length - 1
    if (ancestors[index]?.type === 'AwaitExpression') {
      index--
    }
    const declarator = ancestors[index]
    const declaration = ancestors[index - 1]
    if (
      declarator?.type === 'VariableDeclarator' &&
      declaration?.type === 'VariableDeclaration' &&
      declaration.declarations[0] === declarator &&
      (declarator.init === node ||
        (declarator.init?.type === 'AwaitExpression' && declarator.init.argument === node))
    ) {
      const exported = ancestors[index - 2]
      return {
        declaration,
        exported: exported?.type === 'ExportNamedDeclaration' ? exported : undefined,
      }
    }
  }

  // vi.mock(import('./path')) -> vi.mock('./path')
  const rewriteImportArgument = (node: ESTree.CallExpression) => {
    const argument = node.arguments[0]
    let source: Node | undefined
    if (argument?.type === 'ImportExpression') {
      source = argument.source
    } else if (
      argument?.type === 'AwaitExpression' &&
      argument.argument.type === 'ImportExpression'
    ) {
      source = argument.argument.source
    }
    if (argument && source) {
      s.overwrite(argument.start, argument.end, code.slice(source.start, source.end))
      skipped.add(argument)
    }
  }

  traverse(
    program,
    null,
    (node) => {
      const ancestors = stack.slice()
      stack.push(node)
      if (
        node.type !== 'CallExpression' ||
        node.callee.type !== 'MemberExpression' ||
        node.callee.object.type !== 'Identifier' ||
        !MOCK_UTILS.includes(node.callee.object.name) ||
        node.callee.property.type !== 'Identifier'
      ) {
        return
      }
      const utils = node.callee.object.name
      const methodName = node.callee.property.name
      usedUtils.add(utils)

      if (HOISTED_MOCK_METHODS.includes(methodName)) {
        hasMockApiCall = true
        const method = `${utils}.${methodName}`
        const message = `Cannot export the result of "${method}". Remove export declaration because "${method}" doesn't return anything.`
        assertNotDefaultExport(node, ancestors, message)
        const variable = getVariableDeclaration(node, ancestors)
        if (variable?.exported) {
          throw createSyntaxError(variable.exported, message)
        }
        const specifier = getStaticSpecifier(node.arguments[0])
        if (specifier != null) {
          // anything but an inline function may still load the original
          const factory =
            node.arguments[1]?.type === 'ArrowFunctionExpression' ||
            node.arguments[1]?.type === 'FunctionExpression'
              ? node.arguments[1]
              : undefined
          staticMocks.push({
            method: methodName,
            specifier,
            hasFactory: factory != null,
            automock: node.arguments.length === 1,
            factoryLoadsOriginal:
              factory != null &&
              (factory.params.length > 0 ||
                /\b(?:importActual|requireActual)\b/.test(code.slice(factory.start, factory.end))),
          })
        }
        rewriteImportArgument(node)
        addHoisted(node, ancestors)
      } else if (IMPORT_MOCK_METHODS.includes(methodName)) {
        hasMockApiCall = true
        rewriteImportArgument(node)
      }

      if (ORIGINAL_LOADING_METHODS.includes(methodName)) {
        const specifier = getStaticSpecifier(node.arguments[0])
        if (specifier != null) {
          staticMocks.push({
            method: methodName,
            specifier,
            hasFactory: false,
            factoryLoadsOriginal: false,
          })
        }
      }

      if (methodName === 'hoisted') {
        hasMockApiCall = true
        const message =
          'Cannot export hoisted variable. You can control hoisting behavior by placing the import from this file first.'
        assertNotDefaultExport(node, ancestors, message)
        const variable = getVariableDeclaration(node, ancestors)
        if (variable) {
          if (variable.exported) {
            throw createSyntaxError(variable.exported, message)
          }
          addHoisted(variable.declaration, ancestors)
        } else {
          // hoist "await vi.hoisted(async () => {})" or "vi.hoisted(() => {})"
          const parent = ancestors[ancestors.length - 1]
          const awaited =
            parent?.type === 'AwaitExpression' && parent.argument === node ? parent : undefined
          addHoisted(awaited ?? node, ancestors)
        }
      }
    },
    () => {
      stack.pop()
    },
  )

  if (!hasMockApiCall) {
    return { hoisted: [], staticMocks, skipped, usedUtils }
  }

  const getNodeName = (node: Node) => {
    const call = getMockNodeCall(node)
    const callee = call.callee
    if (
      callee?.type === 'MemberExpression' &&
      callee.property.type === 'Identifier' &&
      callee.object.type === 'Identifier'
    ) {
      const argument = call.arguments[0]
      const text =
        argument && (argument.type === 'Literal' || argument.type === 'ImportExpression')
          ? code.slice(argument.start, argument.end)
          : ''
      return `${callee.object.name}.${callee.property.name}(${text})`
    }
    return '"hoisted method"'
  }

  // the hoisted calls are not inside each other
  const nodes = Array.from(hoisted.values())
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i].node
    for (let j = i + 1; j < nodes.length; j++) {
      const other = nodes[j].node
      const [outside, inside] =
        node.start >= other.start && node.end <= other.end
          ? [other, node]
          : other.start >= node.start && other.end <= node.end
            ? [node, other]
            : []
      if (outside && inside) {
        throw createSyntaxError(
          getMockNodeCall(inside),
          `Cannot call ${getNodeName(inside)} inside ${getNodeName(outside)}: both methods are hoisted to the top of the file and not actually called inside each other.`,
        )
      }
    }
  }

  // the hoisted calls are on the top level of the module or of an `if (import.meta.vitest)` block
  const outside = new Set(hoisted.keys())
  const topLevel: Node[] = [
    ...program.body,
    ...Array.from(inSourceBlocks).flatMap((block) => block.body),
  ]
  for (const node of topLevel) {
    outside.delete(node)
    if (node.type === 'ExpressionStatement') {
      outside.delete(node.expression)
    }
  }
  if (outside.size) {
    const map =
      inMap && 'version' in inMap && inMap.mappings
        ? new TraceMap(JSON.stringify(inMap))
        : undefined
    const plural = outside.size > 1
    const scope = inSourceBlocks.size
      ? 'the top level of the `if (import.meta.vitest)` block'
      : 'the top level'
    const name = relative(root, file)
    const message = [
      `${outside.size} call${plural ? 's' : ''} in "${name}" ${plural ? 'were' : 'was'} defined outside of the module's top level scope:`,
      '',
      ...Array.from(outside, (node) => {
        const position = getPosition(code, node.start)
        const original = map && originalPositionFor(map, position)
        const location =
          original?.column != null && original?.line != null
            ? ` at ${name}:${original.line}:${original.column + 1}`
            : ''
        return `- ${getNodeName(node)}${location}`
      }),
      '',
      `Although ${plural ? 'they appear nested, they' : 'it appears nested, it'} will be hoisted and executed before anything in this file. Move ${plural ? 'them' : 'it'} to ${scope} to reflect ${plural ? 'their' : 'its'} actual execution order.`,
      'See: https://vitest.dev/guide/mocking/modules#how-it-works',
    ].join('\n')
    throw new Error(message)
  }

  return { hoisted: nodes, staticMocks, skipped, usedUtils }
}

function getMockNodeCall(node: Node): ESTree.CallExpression {
  if (node.type === 'VariableDeclaration') {
    const init = node.declarations[0]?.init
    if (init) {
      return getMockNodeCall(init)
    }
  }
  if (node.type === 'AwaitExpression' && node.argument.type === 'CallExpression') {
    return node.argument
  }
  return node as ESTree.CallExpression
}

function getNodeTail(code: string, node: Node): number {
  let end = node.end
  if (code[node.end] === ';') {
    end += 1
  }
  if (code[node.end] === '\n') {
    return end + 1
  }
  if (code[node.end + 1] === '\n') {
    end += 1
  }
  return end
}

function getStaticSpecifier(node: Node | undefined): string | undefined {
  if (node?.type === 'AwaitExpression') {
    node = node.argument
  }
  if (node?.type === 'ImportExpression') {
    node = node.source
  }
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? undefined
  }
}
