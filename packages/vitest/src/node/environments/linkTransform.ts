import type { ESTree, TransformResult } from 'vite'
import type { LinkedModuleExports } from '../../types/linker'
import type { TestCall, TestCallBindings } from '../testCalls'
import remapping from '@jridgewell/remapping'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import MagicString from 'magic-string'
import { basename } from 'pathe'
import { parseSync } from 'vite'
import { getTestCall } from '../testCalls'

export interface LinkAnalysis {
  // offsets of the `await` keywords of static imports in the transformed code
  importAwaits: number[]
  topLevelAwait: boolean
  imports: string[]
  // the names that the module reads from each import, null if it can read any name
  importedNames: Record<string, string[] | null>
  exports: LinkedModuleExports | null
  sideEffects: boolean
  // a lazy module runs later, so it must not read global variables that tests
  // can replace, like `Date` or `process`, while the module runs
  readsGlobals: boolean
}

interface LinkTransformResult {
  code: string
  map: TransformResult['map']
  deps: string[]
  dynamicDeps: string[]
  analysis: LinkAnalysis
  // the calls that look like tests, `preParse` reads them instead of parsing the code again
  tests: TestCall[]
}

type Node = ESTree.Node
type TopLevelStatement = ESTree.Program['body'][number]

const IMPORT = '__vite_ssr_import__'
const DYNAMIC_IMPORT = '__vite_ssr_dynamic_import__'
const IMPORT_META = '__vite_ssr_import_meta__'
const EXPORT_NAME = '__vite_ssr_exportName__'
const EXPORT_ALL = '__vite_ssr_exportAll__'
const EXPORT_DEFAULT = '__vite_ssr_export_default__'
const HASHBANG_RE = /^#![^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/
const PURE_ANNOTATION_RE = /\/\*\s*[#@]__PURE__\s*\*\/\s*$/
const PURE_CALLS = new Set(['Symbol', 'Symbol.for', 'Object.freeze', 'Object.create'])
const PURE_CONSTRUCTORS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Error', 'RegExp'])

// the same value in every module
const MODULE_VARIABLES = ['__filename', '__dirname']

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
 * `ssrTransform`, and analyzes it for the linker with the same parse.
 */
export function linkTransform(
  code: string,
  inMap: TransformResult['map'],
  url: string,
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
  let uid = 0
  const deps = new Set<string>()
  const dynamicDeps = new Set<string>()
  const idToImportMap = new Map<string, string>()
  const declaredConst = new Set<string>()
  const declared = new Set(MODULE_VARIABLES)
  const names: string[] = []
  const star: string[] = []
  const namesBySpecifier: Record<string, string[] | null> = Object.create(null)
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
  const importBindings = new Map<string, string>()
  const namespaces = new Set<string>()
  const tests: TestCall[] = []
  const bindings: TestCallBindings = {
    importedName: (local) => importBindings.get(local),
    isNamespace: (local) => namespaces.has(local),
  }

  function defineImport(
    node: ESTree.ImportDeclaration | ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
    source: string,
    importedNames?: string[],
  ): string {
    deps.add(source)
    const metadata = importedNames?.length ? `, ${JSON.stringify({ importedNames })}` : ''
    const importId = `__vite_ssr_import_${uid++}__`
    s.update(
      node.start,
      node.end,
      `const ${importId} = await ${IMPORT}(${JSON.stringify(source)}${metadata});\n`,
    )
    if (node.start === hoistIndex) {
      hoistIndex = node.end
    } else {
      s.move(node.start, node.end, hoistIndex)
    }
    return importId
  }

  function defineExport(name: string, local = name): void {
    names.push(name)
    s.appendLeft(
      fileStartIndex,
      `${EXPORT_NAME}(${JSON.stringify(name)}, () => { try { return ${local} } catch {} });\n`,
    )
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
    if (node.type === 'ExportNamedDeclaration') {
      if (node.source) {
        const importedNames = node.specifiers.map((spec) => getName(spec.local))
        recordNames(node.source.value, importedNames)
        reExportImportIds.set(node, defineImport(node, node.source.value, importedNames))
      }
      continue
    }
    if (node.type === 'ExportAllDeclaration') {
      recordNames(node.source.value, null)
      reExportImportIds.set(node, defineImport(node, node.source.value))
      continue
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
    const importId = defineImport(node, node.source.value, importedNames)
    for (const spec of node.specifiers) {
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
          )
        }
      } else {
        s.remove(node.start, node.end)
        for (const spec of node.specifiers) {
          const local = getName(spec.local)
          defineExport(getName(spec.exported), idToImportMap.get(local) || local)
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
      } else {
        // only the keywords, the expression can start with a parenthesis
        const keywordsEnd = code.indexOf('default', node.start) + 7
        s.update(node.start, keywordsEnd, `const ${EXPORT_DEFAULT} =`)
        defineExport('default', EXPORT_DEFAULT)
      }
    } else {
      const importId = reExportImportIds.get(node)
      if (node.exported) {
        defineExport(getName(node.exported), `${importId}`)
      } else {
        star.push(node.source.value)
        s.appendLeft(node.end, `${EXPORT_ALL}(${importId});\n`)
      }
    }
  }

  walkModule(program, {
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
    onTopLevelThis() {
      readsGlobals = true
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

  const transformed = s.toString()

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
    analysis: {
      importAwaits: findImportAwaits(transformed, uid),
      topLevelAwait,
      imports: [...deps],
      importedNames: namesBySpecifier,
      exports: knownExports ? { names, star } : null,
      sideEffects,
      readsGlobals,
    },
  }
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

// the import declarations are hoisted before the code of the module
function findImportAwaits(code: string, count: number): number[] {
  const offsets: number[] = []
  for (let i = 0; i < count; i++) {
    const declaration = `const __vite_ssr_import_${i}__ = `
    const index = code.indexOf(`${declaration}await `)
    if (index === -1) {
      throw new Error(`[vitest] Cannot find the import ${i} in the transformed code.`)
    }
    offsets.push(index + declaration.length)
  }
  return offsets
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
  onStatements: (statements: Node[]) => void
  onIdentifier: (id: ESTree.IdentifierReference, parent: Node, parents: Parents) => void
  onImportMeta: (node: ESTree.MetaProperty) => void
  onDynamicImport: (node: ESTree.ImportExpression) => void
  onTopLevelAwait: () => void
  onTopLevelThis: () => void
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
      if (node.type === 'ImportDeclaration') {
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
      } else if (
        node.type === 'ThisExpression' &&
        !findParent(
          parents,
          (parent) =>
            isFunction(parent) ||
            parent.type === 'ClassDeclaration' ||
            parent.type === 'ClassExpression',
        )
      ) {
        visitors.onTopLevelThis()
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
